import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import type { EmailSender } from "../email/resend.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { adminWorkEmail, startWorkEmail, verifyWorkEmail, workEmailState, WORK_EMAIL } from "./businessReceiptEmail.js";
import { paymentDefaultsRoutes } from "./paymentDefaultsRoutes.js";

/**
 * Payment screens D-5 (pictures 9a–9g): the rider's work e-mail for Business receipts, under the rider prefix like the
 * card routes (/rider/...), and the admin's read-only view. Registered by riderPaymentScreenRoutes (one line in app.ts).
 * No DELETE route (owner pictures: "Change" only).
 */
export type BusinessReceiptEmailDeps = { db: Db; jwtSecret: string; email?: EmailSender; clock?: () => Date };

const RiderId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export async function businessReceiptEmailRoutes(app: FastifyInstance, deps: BusinessReceiptEmailDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();

  app.get(`${API_PREFIX}/rider/business-receipt-email`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return workEmailState(deps.db, who.subjectId, now());
  });
  app.post(`${API_PREFIX}/rider/business-receipt-email/start`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const body = parseBody(z.object({ email: z.string().max(WORK_EMAIL.maxLength + 50) }), request.body);
    const answer = await startWorkEmail(deps.db, who.subjectId, body.email, now(), deps.email);
    return reply.code(202).send(answer);
  });
  app.post(`${API_PREFIX}/rider/business-receipt-email/verify`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const body = parseBody(z.object({ challengeId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), code: z.string().max(12) }), request.body);
    return verifyWorkEmail(deps.db, who.subjectId, body, now());
  });
  app.get(`${API_PREFIX}/admin/riders/:riderId/business-receipt-email`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { riderId } = parseBody(z.object({ riderId: RiderId }), request.params);
    return adminWorkEmail(deps.db, who, riderId);
  });
}

/** The payment-screen routes of builder P2b, registered with ONE line in app.ts (D-5 work e-mail, D-1 defaults). */
export async function riderPaymentScreenRoutes(app: FastifyInstance, deps: BusinessReceiptEmailDeps & { defaultZoneId: string; paymentMethods: readonly string[] }): Promise<void> {
  await businessReceiptEmailRoutes(app, deps);
  await paymentDefaultsRoutes(app, deps);
}
