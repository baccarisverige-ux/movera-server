import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { withSecondFactorFailures } from "../admin/secondFactor.js";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { readIdempotencyKey, runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { sendBankNotices } from "../payments/bankChange.js";
import { adminBankDetails, driverBankDetails, refuseWithoutKeys, revealBank, saveDriverBank, tellRefusedSave } from "./bankDetails.js";
import { bankKeys } from "./bankDetailsStore.js";

/** contract.json#driverBankDetails (v0.18.281): the driver's typed bank and the admin's masked read and reveal. */
export async function bankDetailsRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const driverIdOf = (request: FastifyRequest) => parseBody(z.object({ driverId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }), request.params).driverId;

  app.get(`${API_PREFIX}/driver/bank-details`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    return driverBankDetails(deps.db, who.subjectId, now());
  });

  app.put(`${API_PREFIX}/driver/bank-details`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    const key = readIdempotencyKey(request.headers["idempotency-key"]);
    const at = now();
    const done = await tellRefusedSave(deps.db, who.subjectId, at, async () => {
      await refuseWithoutKeys(deps.db, who.subjectId, who.sessionId, at);
      return runIdempotent(deps.db, { actor: "driver", subjectId: who.subjectId, key, method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null, hashKey: bankKeys()!.hash }, async (trx) => ({ status: 200, body: await saveDriverBank(trx, who.subjectId, who.sessionId, request.body, at) }));
    });
    // After commit; one that fails stays for the card job.
    if (!done.replayed) await sendBankNotices(deps.db, at, who.subjectId).catch(() => 0);
    return done.body;
  });

  app.get(`${API_PREFIX}/admin/drivers/:driverId/bank-details`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    return adminBankDetails(deps.db, who, driverIdOf(request), now());
  });

  // The idempotency layer would store the answer, so it is not used (as admin/revealRoutes.ts): a code works once anyway.
  app.post(`${API_PREFIX}/admin/drivers/:driverId/bank-details/reveal`, async (request, reply) => {
    void reply.header("Cache-Control", "no-store");
    const who = await authenticateAdmin(request, guard, "finance.edit");
    readIdempotencyKey(request.headers["idempotency-key"]);
    const driverId = driverIdOf(request);
    const body = parseBody(z.object({ reason: z.unknown().optional(), totpCode: z.string().max(20).optional(), recoveryCode: z.string().max(40).optional() }), request.body);
    const at = now();
    return withSecondFactorFailures(deps.db, who.subjectId, request.ip, at, () => deps.db.transaction().execute((trx) => revealBank(trx, who, driverId, body, at)));
  });
}
