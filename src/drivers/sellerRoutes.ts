import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { coversFleet, loadFleet, ownedFleet } from "./fleets.js";
import { saveFleetSellerDetails, sellerHistory } from "./sellerDetails.js";
import { loadDriver } from "./service.js";

/** v0.18.226 P1b (contract.json#sellerDetails): the fleet's company details, by its owner and by an admin. */
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function sellerRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor as "driver" | "admin", subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const fleetIdOf = (request: FastifyRequest) => parseBody(z.object({ fleetId: ID }), request.params).fleetId;

  app.put(`${API_PREFIX}/driver/fleet/seller-details`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    const driver = await loadDriver(deps.db, who.subjectId);
    // The fleet he is in (a member then gets not_fleet_owner), else the one he owns, else 403 not_fleet_owner.
    const fleetId = driver.fleet_id ?? (await ownedFleet(deps.db, who.subjectId)).fleet_id;
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveFleetSellerDetails(trx, fleetId, request.body ?? {}, { by: "driver", driverId: who.subjectId }, now()) }))).body;
  });
  app.put(`${API_PREFIX}/admin/fleets/:fleetId/seller-details`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.activate");
    const fleetId = fleetIdOf(request);
    coversFleet(who, await loadFleet(deps.db, fleetId));
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveFleetSellerDetails(trx, fleetId, request.body ?? {}, { by: "admin", admin: who }, now()) }))).body;
  });
  app.get(`${API_PREFIX}/admin/fleets/:fleetId/seller-details/history`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.viewSensitive");
    const fleetId = fleetIdOf(request);
    coversFleet(who, await loadFleet(deps.db, fleetId));
    return sellerHistory(deps.db, fleetId);
  });
}
