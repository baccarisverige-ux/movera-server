import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import { schemaProblem } from "../contract/schemas.js";
import type { Db, Trx } from "../db/db.js";
import { audit } from "../admin/audit.js";
import { ApiError, badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { invoiceStatus, knownInvoiceCountry, readInvoiceSettings, rideInvoiceView, saveInvoiceSettings, type InvoiceSettings } from "./invoices.js";
import { pdfLang, renderInvoicePdf, type CreditDoc, type InvoiceDoc } from "./invoicePdf.js";

/** v0.18.226 P1b step 2B (contract.json#sellerDetails.invoice): the invoice reads and the invoice settings. */
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function invoiceRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const tripIdOf = (request: FastifyRequest) => parseBody(z.object({ tripId: ID }), request.params).tripId;
  const notFound = () => new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  const tripOf = async (tripId: string) => {
    const trip = await deps.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst();
    if (!trip) throw notFound();
    return trip;
  };

  app.get(`${API_PREFIX}/trips/:tripId/invoice`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const trip = await tripOf(tripIdOf(request));
    if (trip.rider_id !== who.subjectId) throw notFound();
    return deps.db.transaction().execute((trx) => rideInvoiceView(trx, trip, { actor: "rider", id: who.subjectId }, now()));
  });
  app.get(`${API_PREFIX}/admin/trips/:tripId/invoice`, async (request) => {
    const who = await authenticateAdmin(request, guard, "trips.read");
    const trip = await tripOf(tripIdOf(request));
    if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
    return deps.db.transaction().execute(async (trx) => {
      const view = await rideInvoiceView(trx, trip, { actor: "admin", id: who.subjectId }, now());
      // Every admin read is audited (contract.json#sellerDetails.invoice.routes).
      await audit(trx, { adminId: who.subjectId, action: "invoice.download", targetType: "trip", targetId: trip.trip_id, zoneId: trip.zone_id, detail: { number: (view.invoice as { number: string }).number }, at: now() });
      return view;
    });
  });

  // v0.18.226 P1b step 2C (contract.json#sellerDetails.invoice.pdf): the PDF siblings. Made from the stored invoice at
  // each request, never stored; errors are the JSON route's errors.
  const langOf = (request: FastifyRequest) => parseBody(z.object({ lang: z.enum(["sv", "fr", "en"]).optional() }).passthrough(), request.query ?? {}).lang;
  const timeZoneOf = async (trx: Trx, trip: { trip_id: string; zone_id: string }) => {
    const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", trip.zone_id).executeTakeFirst();
    if (!zone?.time_zone) {
      // Fable 2C note a: still a 500 (no silent default time zone on a legal document), logged so it can be found.
      console.error(JSON.stringify({ level: "error", msg: "invoice pdf: zone has no time zone", tripId: trip.trip_id, zoneId: trip.zone_id }));
      throw new Error(`zone ${trip.zone_id} has no time zone`);
    }
    return zone.time_zone;
  };
  const sendPdf = (reply: FastifyReply, number: string, bytes: Uint8Array) =>
    reply.header("content-type", "application/pdf").header("content-disposition", `attachment; filename="${number.replace(/[^A-Za-z0-9_-]/g, "_")}.pdf"`).header("cache-control", "private, no-store").send(Buffer.from(bytes));

  app.get(`${API_PREFIX}/trips/:tripId/invoice.pdf`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const asked = langOf(request);
    const trip = await tripOf(tripIdOf(request));
    if (trip.rider_id !== who.subjectId) throw notFound();
    const { invoice, lang, timeZone } = await deps.db.transaction().execute(async (trx) => {
      const view = await rideInvoiceView(trx, trip, { actor: "rider", id: who.subjectId }, now());
      const rider = await trx.selectFrom("riders").select("language").where("rider_id", "=", trip.rider_id).executeTakeFirst();
      const doc = view.invoice as unknown as InvoiceDoc;
      return { invoice: doc, lang: pdfLang({ lang: asked }, rider?.language, doc.country), timeZone: await timeZoneOf(trx, trip) };
    });
    return sendPdf(reply, invoice.number, await renderInvoicePdf({ kind: "invoice", invoice }, lang, timeZone));
  });
  // Job 4 (owner 2026-12-22, design B): the rider downloads the credit notes of his own ride.
  app.get(`${API_PREFIX}/trips/:tripId/credit-notes/:creditNoteId.pdf`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const asked = langOf(request);
    const creditNoteId = parseBody(z.object({ creditNoteId: ID }).passthrough(), request.params).creditNoteId;
    const trip = await tripOf(tripIdOf(request));
    if (trip.rider_id !== who.subjectId) throw notFound();
    const { invoice, credit, lang, timeZone } = await deps.db.transaction().execute(async (trx) => {
      const view = await rideInvoiceView(trx, trip, { actor: "rider", id: who.subjectId }, now());
      const credit = (view.creditNotes as unknown as Array<CreditDoc & { creditNoteId: string }>).find((c) => c.creditNoteId === creditNoteId);
      // Thrown inside the transaction: an unknown id never leaves a new invoice behind.
      if (!credit) throw new ApiError("not_found", "No such credit note.", { reason: "credit_note_not_found" });
      const rider = await trx.selectFrom("riders").select("language").where("rider_id", "=", trip.rider_id).executeTakeFirst();
      const doc = view.invoice as unknown as InvoiceDoc;
      return { invoice: doc, credit, lang: pdfLang({ lang: asked }, rider?.language, doc.country), timeZone: await timeZoneOf(trx, trip) };
    });
    return sendPdf(reply, credit.number, await renderInvoicePdf({ kind: "credit_note", invoice, credit }, lang, timeZone));
  });
  const adminTrip = async (request: FastifyRequest) => {
    const who = await authenticateAdmin(request, guard, "trips.read");
    const trip = await tripOf(tripIdOf(request));
    if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
    return { who, trip };
  };
  app.get(`${API_PREFIX}/admin/trips/:tripId/invoice.pdf`, async (request, reply) => {
    const asked = langOf(request);
    const { who, trip } = await adminTrip(request);
    const { invoice, timeZone } = await deps.db.transaction().execute(async (trx) => {
      const view = await rideInvoiceView(trx, trip, { actor: "admin", id: who.subjectId }, now());
      const doc = view.invoice as unknown as InvoiceDoc;
      await audit(trx, { adminId: who.subjectId, action: "invoice.download", targetType: "trip", targetId: trip.trip_id, zoneId: trip.zone_id, detail: { number: doc.number, format: "pdf" }, at: now() });
      return { invoice: doc, timeZone: await timeZoneOf(trx, trip) };
    });
    return sendPdf(reply, invoice.number, await renderInvoicePdf({ kind: "invoice", invoice }, pdfLang({ lang: asked }, null, invoice.country), timeZone));
  });
  app.get(`${API_PREFIX}/admin/trips/:tripId/credit-notes/:creditNoteId.pdf`, async (request, reply) => {
    const asked = langOf(request);
    const creditNoteId = parseBody(z.object({ creditNoteId: ID }).passthrough(), request.params).creditNoteId;
    const { who, trip } = await adminTrip(request);
    const { invoice, credit, timeZone } = await deps.db.transaction().execute(async (trx) => {
      const view = await rideInvoiceView(trx, trip, { actor: "admin", id: who.subjectId }, now());
      const credit = (view.creditNotes as unknown as Array<CreditDoc & { creditNoteId: string }>).find((c) => c.creditNoteId === creditNoteId);
      if (!credit) throw new ApiError("not_found", "No such credit note.", { reason: "credit_note_not_found" });
      await audit(trx, { adminId: who.subjectId, action: "creditnote.download", targetType: "trip", targetId: trip.trip_id, zoneId: trip.zone_id, detail: { number: credit.number, invoiceNumber: credit.invoiceNumber }, at: now() });
      return { invoice: view.invoice as unknown as InvoiceDoc, credit, timeZone: await timeZoneOf(trx, trip) };
    });
    return sendPdf(reply, credit.number, await renderInvoicePdf({ kind: "credit_note", invoice, credit }, pdfLang({ lang: asked }, null, invoice.country), timeZone));
  });

  // Fable admin plan C: whether the trip has an invoice, or would get one — read-only, not audited, uses no number.
  app.get(`${API_PREFIX}/admin/trips/:tripId/invoice/status`, async (request) => {
    const { trip } = await adminTrip(request);
    return invoiceStatus(deps.db, trip);
  });

  const countryOf = (request: FastifyRequest) => knownInvoiceCountry(parseBody(z.object({ country: z.string().regex(/^[A-Z]{2}$/) }), request.params).country);
  app.get(`${API_PREFIX}/admin/invoice-settings/:country`, async (request) => {
    await authenticateAdmin(request, guard, "settings.read");
    return readInvoiceSettings(deps.db, countryOf(request));
  });
  app.put(`${API_PREFIX}/admin/invoice-settings/:country`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const country = countryOf(request);
    const problem = schemaProblem("InvoiceSettingsCommand", request.body);
    if (problem !== null) throw badRequest(`The invoice settings are not valid: ${problem}.`, "invalid_body");
    const body = request.body as Omit<InvoiceSettings, "country" | "version" | "updatedAt"> & { expectedVersion: number; reason: string };
    const idem = { actor: "admin" as const, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null };
    return (await runIdempotent(deps.db, idem, async (trx) => ({ status: 200, body: await saveInvoiceSettings(trx, who.subjectId, country, body, now()) }))).body;
  });
}

export type { Principal };
