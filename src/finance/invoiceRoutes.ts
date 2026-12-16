import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import { schemaProblem } from "../contract/schemas.js";
import type { Db } from "../db/db.js";
import { audit } from "../admin/audit.js";
import { ApiError, badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { driverMayReadInvoice, knownInvoiceCountry, readInvoiceSettings, rideInvoiceView, saveInvoiceSettings, type InvoiceSettings } from "./invoices.js";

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
  app.get(`${API_PREFIX}/driver/trips/:tripId/invoice`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    const trip = await tripOf(tripIdOf(request));
    await driverMayReadInvoice(deps.db, trip, who.subjectId);
    return deps.db.transaction().execute((trx) => rideInvoiceView(trx, trip, { actor: "driver", id: who.subjectId }, now()));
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
