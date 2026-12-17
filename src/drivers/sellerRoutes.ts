import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { coversFleet, loadFleet } from "./fleets.js";
import { saveFleetSellerDetails, sellerHistory } from "./sellerDetails.js";

/** v0.18.226 P1b (contract.json#sellerDetails): the fleet's company details, written by an admin only (step 2G). */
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

  app.put(`${API_PREFIX}/admin/fleets/:fleetId/seller-details`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.activate");
    const fleetId = fleetIdOf(request);
    coversFleet(who, await loadFleet(deps.db, fleetId));
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveFleetSellerDetails(trx, fleetId, request.body ?? {}, who, now()) }))).body;
  });
  app.get(`${API_PREFIX}/admin/fleets/:fleetId/seller-details/history`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.viewSensitive");
    const fleetId = fleetIdOf(request);
    coversFleet(who, await loadFleet(deps.db, fleetId));
    return sellerHistory(deps.db, fleetId);
  });
}
