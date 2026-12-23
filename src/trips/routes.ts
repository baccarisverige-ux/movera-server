import { markRiderSeen } from "../riders/presence.js";
import { dropUnusedSwitchHold, prepareSwitchHold, switchPaymentMethod } from "../payments/switchMethod.js";
import { dropUnusedExtraHold, prepareExtraHold } from "../payments/extraHold.js";
import { isPaidInApp } from "../payments/appMethods.js";
import { prepareLongRideHold } from "../payments/longRideHold.js";
import { answerLongRide } from "./longRide.js";
import { wantsLegacyGeometry } from "../maps/routes.js";
import { confirmUpgrade, upgradeQuote } from "./upgrade.js";
import { appClientOf } from "../config/appUpdate.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { tripEventsAfter } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { hasStoredAnswer, readIdempotencyKey, runIdempotent } from "../http/idempotency.js";
import { parseBody } from "../http/validate.js";
import { NearbyCache, nearbyVehicles, noNearbyVehicles } from "../riders/nearby.js";
import { sweepCell } from "../riders/nearbyRoads/limits.js";
import { NearbyRoads } from "../riders/nearbyRoads/engine.js";
import { riderIsNew } from "../riders/nearbyRoads/newAccount.js";
import { zoneAt } from "../config/zoneLookup.js";
import { PickupEtaCache, pickupEta, SessionMinuteLimit } from "../riders/pickupEta.js";
import { getRiderProfile, updateRiderProfile } from "../riders/service.js";
import { requestAccountDeletion } from "../accounts/deletion.js";
import { tripProjection } from "./projection.js";
import { answerRouteChange, quoteOutsideLock, quoteRouteChange, requestRouteChange } from "./routeChange.js";
import { tripPath } from "./path.js";
import { EstimateRouter, type Router } from "../maps/routing.js";
import { assertAdminTripScope, listMessages, sendMessage } from "./messages.js";
import { callTripPeer } from "./call.js";
import { disabledTelephony, type TelephonyProvider } from "../telephony/provider.js";
import { eventEnvelope } from "../realtime/events.js";
import { TERMINAL, type TripStatus } from "../rules/transitions.js";
import type { NotificationHub } from "../realtime/hub.js";
import { wantsEventStream } from "../realtime/sse.js";
import { streamTrip } from "../realtime/streams.js";
import { shareLiveLocation } from "./liveLocation.js";
import { readOwnTrip } from "./commands.js";
import { DriverCancelBody, driverCancel } from "./rideRoutes.js";
import { activeTrip, createTrip, dropUnusedBookingHold, prepareBookingHold, getTrip, movePickup, asksRaiseHold, prepareRaise, raisePrice, riderCancel, riderTrips, setCancelReason, riderOnTheWay, withDriverPosition, prepareMovedPickup } from "./service.js";

/** contract §3, §7: trips for the rider (with the deprecated /rides aliases), the rider profile, payment methods. */

const NearbyQuery = z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) });

const SwitchMethodBody = z.object({ expectedVersion: z.number().int().min(1), paymentMethod: z.string().max(40), paymentMethodId: z.string().max(200).optional(), walletAgreement: z.object({ version: z.number().int().min(1), accepted: z.boolean() }).optional(), cardHoldShown: z.object({ amountMinor: z.number().int().min(0), currency: z.string().length(3) }).optional() });
// Fable security M3: paymentIntentId = the extra hold whose bank check the app finished (402 payment_action_required).
const RouteChangeBody = z.object({ expectedVersion: z.number().int().min(1), routeQuoteId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9_]{1,120}$/).optional() });
const RouteChangeAnswer = z.object({ expectedVersion: z.number().int().min(1), changeId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

export type TripDeps = { db: Db; router?: Router; traffic?: Router; jwtSecret: string; paymentMethods: readonly string[]; currency: string; hub?: NotificationHub; clock?: () => Date; telephony?: TelephonyProvider; nearbyCacheMs?: number; nearbyRoads?: NearbyRoads };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const LongRideAnswerBody = z.object({ askId: ID, answer: z.enum(["accept", "continue"]) });
const CancelBody = z.object({ expectedVersion: z.number().int().min(1), reasonCode: z.string().min(1), note: z.string().max(1000).optional() });
const ReasonBody = z.object({ reasonCode: z.string().min(1), note: z.string().max(1000).optional() });
const ListQuery = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: z.union([z.string(), z.array(z.string())]).optional(),
  kind: z.enum(["live", "scheduled"]).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
const EventsQuery = z.object({ live: z.enum(["true", "false"]).optional(), after: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) });
const LiveLocationBody = z.object({ sharing: z.boolean(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(), accuracyM: z.number().min(0).max(5000).optional() }).strict();
const MessagesQuery = z.object({ cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
const DefaultMethodBody = z.object({ method: z.string(), paymentMethodId: z.string().optional() });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

/** The chat's caller: an admin brings their zones and permissions (support.reply, contract v0.13.0 §22). */
const chatWho = (who: Principal) => ({ actor: who.actor as "rider" | "driver" | "admin", subjectId: who.subjectId, zones: who.zones, ...(who.perms ? { perms: who.perms } : {}) });

export async function tripRoutes(app: FastifyInstance, deps: TripDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: { actor: "rider" | "driver" | "admin"; subjectId: string }, method = request.method) => ({
    actor: who.actor,
    subjectId: who.subjectId,
    key: keyOf(request),
    method,
    // The alias and the real path are one route: a retry on either replays the same answer.
    route: request.url.split("?")[0]!.replace(`${API_PREFIX}/rides/`, `${API_PREFIX}/trips/`),
    body: request.body ?? null,
  });

  app.post(`${API_PREFIX}/trips`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    // Fable final review (M10): a card booking's hold is placed here, before the transaction (no row lock while Stripe
    // answers); the transaction records it; a hold no trip took is cancelled at once.
    const placedHold = await prepareBookingHold(deps.db, who.subjectId, request.body ?? {}, deps.paymentMethods, now(), request.headers["x-contract-version"]);
    try {
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => {
        let status = 201;
        const trip = await createTrip(trx, who.subjectId, request.body ?? {}, { paymentMethods: deps.paymentMethods, now: now(), onAlreadyBooked: () => (status = 200), app: appClientOf(request), contractVersion: request.headers["x-contract-version"], pool: deps.db, ...(placedHold !== undefined ? { placedHold } : {}) });
        // 200 = the later ride booked a moment ago (sameBooked.ts); 201 = a new ride.
        return { status, body: tripProjection(trip, "rider") };
      });
      return reply.status(result.status).send(result.body);
    } finally {
      await dropUnusedBookingHold(deps.db, placedHold);
    }
  });

  for (const base of ["trips", "rides"] as const) {
    const param = base === "trips" ? "tripId" : "rideId";
    app.get(`${API_PREFIX}/${base}/:${param}`, async (request) => {
      const who = await authenticate(request, guard, base === "rides" ? ["rider"] : ["rider", "driver", "admin"]);
      const id = parseBody(z.object({ [param]: ID }), request.params)[param] as string;
      return getTrip(deps.db, id, chatWho(who), now());
    });

    app.post(`${API_PREFIX}/${base}/:${param}/cancel`, async (request) => {
      const who = await authenticate(request, guard, base === "rides" ? ["rider"] : ["rider", "driver"]);
      const id = parseBody(z.object({ [param]: ID }), request.params)[param] as string;
      if (who.actor === "driver") {
        const body = parseBody(DriverCancelBody, request.body);
        return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await driverCancel(trx, who.subjectId, id, body, now()), "driver") }))).body;
      }
      const body = parseBody(CancelBody, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await riderCancel(trx, who.subjectId, id, body, now()), "rider") }));
      return result.body;
    });
  }

  // contract v0.17.0 §25: the route of an ended trip, for its rider or driver (read-only).
  const roads = deps.router ?? new EstimateRouter();
  app.get(`${API_PREFIX}/trips/:tripId/path`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const path = await tripPath(deps.db, roads, tripId, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId });
    // Review round 2: an older app build gets the old planned line instead of an empty one (it may index points[0]).
    if (path.points.length === 0 && wantsLegacyGeometry(request.headers["x-contract-version"])) return { ...path, source: "planned" as const, points: [path.pickup, ...path.stops, path.dropoff] };
    return path;
  });

  // v0.18.7 (contract.json#pickupWaiting.pickupMove): the rider moves the pickup, at most booking.maxPickupMoveMeters.
  app.patch(`${API_PREFIX}/trips/:tripId`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const id = parseBody(z.object({ tripId: ID }), request.params).tripId;
    const raw = (request.body ?? {}) as Record<string, unknown>;
    // Owner 2026-12-14 (final): after booking a ride paid by card / Apple Pay / Google Pay never switches to pay in car
    // (cash), not even a part of it (payExtraInCar): refused, never ignored. A ride paid from the Movera wallet may.
    // Switches TO a non-cash method need the new method's hold first (switchMethod.ts). Checked after the ownership
    // check (another rider gets 404).
    if (raw["payExtraInCar"] !== undefined || typeof raw["paymentMethod"] === "string") {
      const row = await readOwnTrip(deps.db, id, { actor: "rider", subjectId: who.subjectId });
      const wanted = raw["payExtraInCar"] !== undefined ? "cash" : String(raw["paymentMethod"]);
      // F 2026-12-23: Klarna, Revolut Pay and Link (paid in the app) are locked like card.
      if (isPaidInApp(row.payment_method) && wanted === "cash") {
        throw badRequest("A ride paid by card, Apple Pay or Google Pay is always paid that way.", "payment_method_locked");
      }
    }
    // v0.18.9 (contract.json#onTrip.routeChange): with routeQuoteId the rider confirms a route change.
    // Owner 2026-12-14 (contract.json#cardPayments.switchMethod): { expectedVersion, paymentMethod, paymentMethodId? }
    // alone switches the ride's payment method (a hold on the new non-cash method first).
    // Fable review 2026-12-14 (NO-GO 2): a paymentMethod sent WITH routeQuoteId or pickup was dropped and the ride kept its
    // old method while the answer was 200. The contract wants the switch sent alone: anything else is refused, never ignored.
    const switching = typeof raw["paymentMethod"] === "string";
    if (switching && (raw["routeQuoteId"] !== undefined || raw["pickup"] !== undefined)) {
      throw badRequest("Change the payment method on its own, without a route change or a pickup move.");
    }
    const routeChanging = !switching && typeof raw["routeQuoteId"] === "string" && raw["pickup"] === undefined;
    const switchBody = switching ? parseBody(SwitchMethodBody, raw) : null;
    const routeBody = routeChanging ? parseBody(RouteChangeBody, raw) : null;
    // Fable 2 M10: the Stripe hold of a switch / a route change is placed HERE, with no transaction open and no row
    // lock; the transaction below locks the trip and only records it. Not recorded (an error, a changed trip) =
    // cancelled at once (and by the orphan sweep).
    const placed = switchBody ? await prepareSwitchHold(deps.db, who.subjectId, id, switchBody, deps.paymentMethods, now()) : null;
    const extra = routeBody ? await prepareExtraHold(deps.db, who.subjectId, id, routeBody.routeQuoteId, now(), routeBody.paymentIntentId) : null;
    // The road line of a moved pickup is asked here too: no row lock while Google answers.
    const line = switchBody || routeBody ? null : await prepareMovedPickup(deps.db, who.subjectId, id, raw, now(), deps.traffic);
    const run = (trx: Parameters<typeof movePickup>[0]) =>
      switchBody
        ? switchPaymentMethod(trx, who.subjectId, id, switchBody, deps.paymentMethods, now(), placed)
        : routeBody
        ? requestRouteChange(trx, who.subjectId, id, routeBody, now(), extra)
        : movePickup(trx, who.subjectId, id, raw, now(), line);
    try {
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await run(trx), "rider", { now: now() }) }));
      return result.body;
    } finally {
      await dropUnusedSwitchHold(deps.db, id, placed);
      await dropUnusedExtraHold(deps.db, extra);
    }
  });

  // v0.18.9 (contract.json#onTrip.routeChange): the price of a new route, then the driver's answer (or the rider's withdraw).
  app.post(`${API_PREFIX}/trips/:tripId/route-quote`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const id = parseBody(z.object({ tripId: ID }), request.params).tripId;
    // S7 0.17: the road is asked first, with no lock and no transaction; the transaction only prices and stores.
    const body = request.body ?? {};
    const asked = idem(request, who);
    // Q120 follow-up SF-2: a missing or bad key is refused before any road call (the same 400 runIdempotent gives), and
    // a key that already has a stored answer (a replay, or a reused key) is answered by runIdempotent with no road call.
    readIdempotencyKey(asked.key);
    const routeFirstTry = !(await hasStoredAnswer(deps.db, asked));
    const result = await quoteOutsideLock(
      deps.db,
      roads,
      who.subjectId,
      id,
      body,
      (routed) => runIdempotent(deps.db, asked, async (trx) => ({ status: 201, body: await quoteRouteChange(trx, routed, who.subjectId, id, body, now()) })),
      { routeFirstTry, ...(deps.traffic ? { traffic: deps.traffic } : {}) },
    );
    return reply.status(result.status).send(result.body);
  });
  for (const [verb, actor] of [["accept", "driver"], ["refuse", "driver"], ["withdraw", "rider"]] as const) {
    app.post(`${API_PREFIX}/trips/:tripId/route-change/${verb}`, async (request) => {
      const who = await authenticate(request, guard, [actor]);
      const id = parseBody(z.object({ tripId: ID }), request.params).tripId;
      const body = parseBody(RouteChangeAnswer, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await answerRouteChange(trx, { actor, subjectId: who.subjectId }, id, verb, body, now()), actor, { now: now() }) }));
      return result.body;
    });
  }

  // v0.18.236 (contract.json#longRide.answer): the rider accepts a price up to X or continues at the agreed price.
  app.post(`${API_PREFIX}/trips/:tripId/long-ride/answer`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    // Another rider's ride answers 404 before the body is read (route matrix: never a 400 that tells it exists).
    await readOwnTrip(deps.db, tripId, { actor: "rider", subjectId: who.subjectId });
    const body = parseBody(LongRideAnswerBody, request.body);
    const asked = idem(request, who);
    readIdempotencyKey(asked.key);
    // A stored answer is replayed with no card call.
    const held = (await hasStoredAnswer(deps.db, asked)) ? null : await prepareLongRideHold(deps.db, who.subjectId, tripId, body, now());
    try {
      return (await runIdempotent(deps.db, asked, async (trx) => ({ status: 200, body: tripProjection(await answerLongRide(trx, who.subjectId, tripId, body, held, now()), "rider", { now: now() }) }))).body;
    } finally {
      await dropUnusedExtraHold(deps.db, held);
    }
  });

  app.post(`${API_PREFIX}/trips/:tripId/cancel-reason`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const body = parseBody(ReasonBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await setCancelReason(trx, who.subjectId, tripId, body), "rider") }));
    return result.body;
  });

  app.post(`${API_PREFIX}/trips/:tripId/raise-price`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const body = (request.body ?? {}) as never;
    // Payment audit 2b: the extra card hold first, with no transaction open; not recorded with the raise = cancelled at once.
    const asked = asksRaiseHold(request.headers["x-contract-version"]);
    const placed = asked ? await prepareRaise(deps.db, who.subjectId, tripId, body, now()) : null;
    try {
      return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await raisePrice(trx, who.subjectId, tripId, body, now(), { asked, placed }), "rider") }))).body;
    } finally {
      await dropUnusedExtraHold(deps.db, placed);
    }
  });

  // v0.18.186 (contract.json#upgradeWhileSearching): a short-lived price to switch category while searching, and the switch.
  app.post(`${API_PREFIX}/trips/:tripId/upgrade-quote`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    // v0.18.191 (owner 2026-11-30 "Also can show at any Time when try to cancel"): optional context cancel_sheet.
    const { context } = parseBody(z.object({ context: z.enum(["cancel_sheet"]).optional() }).passthrough(), request.body ?? {});
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await upgradeQuote(trx, who.subjectId, tripId, now(), context) }))).body;
  });

  app.post(`${API_PREFIX}/trips/:tripId/upgrade`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await confirmUpgrade(trx, who.subjectId, tripId, (request.body ?? {}) as never, now()), "rider") }))).body;
  });

  app.post(`${API_PREFIX}/trips/:tripId/on-the-way`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: tripProjection(await riderOnTheWay(trx, who.subjectId, tripId, now()), "rider") }));
    return result.body;
  });

  app.get(`${API_PREFIX}/trips/:tripId/events`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider", "driver", "admin"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const query = parseBody(EventsQuery, request.query);
    const lastEventId = request.headers["last-event-id"];
    const after = query.after ?? (typeof lastEventId === "string" && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0);
    const viewer = who.actor as "rider" | "driver" | "admin";
    const seen = await getTrip(deps.db, tripId, chatWho(who));
    // v0.18.5 (G9, chat.appStorage.afterTrip): after the trip the apps get no chat text.
    const hideMessage = viewer !== "admin" && TERMINAL.has(seen["status"] as TripStatus);
    if (wantsEventStream(request)) {
      if (deps.hub === undefined) throw new ApiError("unavailable", "Live updates are not available; poll the trip instead.", { reason: "realtime_unavailable", retryAfterSeconds: 5 });
      await streamTrip(request, reply, { db: deps.db, hub: deps.hub, ...(deps.clock ? { clock: deps.clock } : {}) }, tripId, who, after, query.live === "true");
      return reply;
    }
    const rows = await tripEventsAfter(deps.db, tripId, after, query.limit + 1);
    const serverTime = now();
    const items = rows.slice(0, query.limit).map((row) => eventEnvelope(row, viewer, serverTime, { hideMessage }));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > query.limit && last ? String(last["sequence"]) : null };
  });

  // The trip chat (contract Message): both sides of the trip and admins (as support). Not a trip change: no
  // expectedVersion, no version bump; the message goes out as a `message` event on the trip's stream.
  // v0.18.144 (contract.json#liveLocation): one side's live point, relayed to the other side's open stream, never stored.
  app.put(`${API_PREFIX}/trips/:tripId/live-location`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const side = { actor: who.actor as "rider" | "driver", subjectId: who.subjectId };
    // Someone else's trip is 404 before the body is read (owner-scoped route, e2e route matrix).
    const trip = await readOwnTrip(deps.db, tripId, side);
    const body = parseBody(LiveLocationBody, request.body);
    return shareLiveLocation(deps.db, side, tripId, body, now(), trip);
  });

  app.get(`${API_PREFIX}/trips/:tripId/messages`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver", "admin"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const query = parseBody(MessagesQuery, request.query);
    return listMessages(deps.db, chatWho(who), tripId, { limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) });
  });

  app.post(`${API_PREFIX}/trips/:tripId/messages`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider", "driver", "admin"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 201, body: await sendMessage(trx, chatWho(who), tripId, request.body ?? {}, now()) }));
    return reply.status(result.status).send(result.body);
  });

  // v0.18.38 §62: an in-app call (default) or, with mode phone and a provider, a masked number (contract v0.13.0 §22).
  app.post(`${API_PREFIX}/trips/:tripId/call`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const { tripId } = parseBody(z.object({ tripId: ID }), request.params);
    const telephony = deps.telephony ?? disabledTelephony;
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await callTripPeer(trx, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, tripId, telephony, now()) }));
    return result.body;
  });

  app.get(`${API_PREFIX}/rider/trips/active`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const trip = await activeTrip(deps.db, who.subjectId, who.limited === true);
    return trip === undefined ? reply.status(204).send() : withDriverPosition(deps.db, trip, tripProjection(trip, "rider", { routeLine: true, leg: true }));
  });

  app.get(`${API_PREFIX}/rider/trips`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const query = parseBody(ListQuery, request.query);
    const statuses = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
    return riderTrips(deps.db, who.subjectId, { bookedOnly: who.limited === true, limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}), ...(statuses ? { statuses } : {}), ...(query.kind ? { kind: query.kind } : {}), ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) });
  });

  app.get(`${API_PREFIX}/rider/profile`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return getRiderProfile(deps.db, who.subjectId, deps.currency);
  });

  // contract v0.5.2 §13: the free cars around the rider's map, with nothing that tells who drives.
  // v0.18.145 (contract.json#loadCut.nearbyCache): kept per grid cell for NEARBY_CACHE_MS on this copy.
  const nearbyCache = new NearbyCache(deps.nearbyCacheMs ?? 0);
  // Map cars on roads (owner 2026-12-10; docs/contract-notes/map-cars-roads.md): the cars sit on a road, and the
  // route has read limits, a sweep budget, a zone check and no-store answers. Nothing here is written to the database.
  const nearbyRoads = deps.nearbyRoads ?? new NearbyRoads();
  app.get(`${API_PREFIX}/rider/nearby-vehicles`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const point = parseBody(NearbyQuery, request.query);
    const at = now();
    reply.header("cache-control", "private, no-store");
    const zone = await zoneAt(deps.db, point);
    const country = zone === null ? null : await nearbyRoads.settings.country(deps.db, zone.zoneId);
    const settings = await nearbyRoads.settings.for(deps.db, country, at);
    // Before any write or driver read: 429 over the session's or the address's minute budget.
    nearbyRoads.limits.takeCall(who.sessionId, request.ip, settings, at);
    // v0.18.4 (G3-R4): the open map makes the rider "online" in its zone for the admin's Dashboard.
    await markRiderSeen(deps.db, who.subjectId, point, at);
    // Outside every open zone: an empty list; no car is read and no engine runs.
    if (zone === null || !zone.open || country === null) return noNearbyVehicles();
    // The sweep budget: an account that asks about too many distinct map cells gets an empty list, and is flagged.
    const allowed = await nearbyRoads.limits.allowCell(who.subjectId, sweepCell(point), settings, at, () => riderIsNew(deps.db, who.subjectId, settings.newAccountHours, at));
    if (!allowed) {
      request.log.warn({ event: "nearby_sweep_budget", riderId: who.subjectId }, "nearby cars: sweep budget reached, empty answer");
      return noNearbyVehicles();
    }
    return nearbyVehicles(deps.db, point, deps.jwtSecret, at, nearbyCache, { roads: nearbyRoads, settings, country });
  });

  // v0.18.204 (contract.json#livePickupEta): the live pickup ETA per category for Choose your ride; the zone's free drivers
  // kept 10 s per copy, the ETA from the exact pickup; its own per-session limit (GET, this route only).
  const pickupEtaCache = new PickupEtaCache();
  const pickupEtaLimit = new SessionMinuteLimit();
  app.get(`${API_PREFIX}/rider/pickup-eta`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    pickupEtaLimit.take(who.sessionId, now());
    const point = parseBody(NearbyQuery, request.query);
    return pickupEta(deps.db, point, now(), pickupEtaCache);
  });

  app.patch(`${API_PREFIX}/rider/profile`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await updateRiderProfile(trx, who.subjectId, request.body ?? {}, deps.currency, now()) }));
    return result.body;
  });

  // Payment methods (test week: cash only, owner decision). Cash is always there and is the default.
  const methodsPage = () => ({ items: deps.paymentMethods.filter((m) => m === "cash").map((m) => ({ paymentMethodId: m, method: m, isDefault: true })), nextCursor: null });
  app.get(`${API_PREFIX}/payment-methods`, async (request) => {
    await authenticate(request, guard, ["rider"]);
    return methodsPage();
  });
  app.post(`${API_PREFIX}/payment-methods`, async (request) => {
    await authenticate(request, guard, ["rider"]);
    throw badRequest("Only cash is available for now.", "payment_method_not_available");
  });
  // Openapi lists card methods, payment intents and wallet top-up; the test week takes cash only, so these answer the
  // same typed 400 as POST /payment-methods instead of a plain 404 (audit B9). No money is moved.
  const cashOnly = async (request: FastifyRequest): Promise<never> => {
    await authenticate(request, guard, ["rider"]);
    throw badRequest("Only cash is available for now.", "payment_method_not_available");
  };
  app.delete(`${API_PREFIX}/payment-methods/:paymentMethodId`, cashOnly);
  app.post(`${API_PREFIX}/payments`, cashOnly);
  app.post(`${API_PREFIX}/payments/:paymentId/confirm`, cashOnly);
  app.post(`${API_PREFIX}/wallet/topup`, cashOnly);
  // v0.18.61 §83 (contract.json#paymentRead): GET /payments/{paymentId} for the rider and the admin. A trip's one
  // payment is pay_<tripId> (as GET /admin/payments). A rider sees only his own (anyone else's → 404 not_found); an
  // admin needs finance.read and the trip's zone (the §77 helper). Those checks come first; while cash-only no
  // payment intent exists, so it then answers the typed 400 of the card routes.
  app.get(`${API_PREFIX}/payments/:paymentId`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "admin"]);
    const { paymentId } = parseBody(z.object({ paymentId: z.string().min(1).max(200) }), request.params);
    // An admin without finance.read is refused before any lookup, so the answer never tells which payments exist.
    if (who.actor === "admin" && !(who.perms ?? []).includes("finance.read")) throw new ApiError("forbidden", "You do not have permission to do that.", { reason: "missing_permission" });
    const tripId = paymentId.startsWith("pay_") ? paymentId.slice(4) : null;
    const trip = tripId ? await deps.db.selectFrom("trips").select(["trip_id", "rider_id", "zone_id"]).where("trip_id", "=", tripId).executeTakeFirst() : undefined;
    const mine = trip !== undefined && (who.actor === "admin" || trip.rider_id === who.subjectId);
    if (!mine) throw new ApiError("not_found", "No such payment.", { reason: "not_found" });
    assertAdminTripScope(chatWho(who), trip, "finance.read");
    throw badRequest("Only cash is available for now.", "payment_method_not_available");
  });
  app.post(`${API_PREFIX}/payment-methods/default`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const body = parseBody(DefaultMethodBody, request.body);
    if (!deps.paymentMethods.includes(body.method)) throw badRequest("Only cash is available for now.", "payment_method_not_available");
    const result = await runIdempotent(deps.db, idem(request, who), async () => ({ status: 200, body: methodsPage() }));
    return result.body;
  });

  app.post(`${API_PREFIX}/account/deletion`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    // v0.18.134 (contract.json#accountDeletion): closes the account at once, keeps a debt as a record; 409 deletion_open_trip.
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 202, body: await requestAccountDeletion(trx, "rider", who.subjectId, now()) }));
    return reply.status(result.status).send(result.body);
  });
}
