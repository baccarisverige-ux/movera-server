import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { adminPaymentDefaults, paymentDefaults, PROFILES, setPaymentDefault } from "./paymentDefaults.js";

/**
 * Payment screens D-1 (P2b): the rider's default payment method per profile, and the admin's read for the rider page.
 * Registered by riderPaymentScreenRoutes (businessReceiptEmailRoutes.ts).
 */
export type PaymentDefaultsDeps = { db: Db; jwtSecret: string; defaultZoneId: string; paymentMethods: readonly string[]; clock?: () => Date };

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** A card names its saved card; every other method takes none. */
const PutBody = z
  .object({ profile: z.enum(PROFILES), method: z.string().min(1).max(40), paymentMethodId: z.string().min(1).max(255).optional() })
  .strict()
  .refine((b) => (b.method === "card") === (b.paymentMethodId !== undefined), { message: "A card needs its paymentMethodId; other methods take none." });
/** The zone whose offer is checked: the asked one (as GET /rider/config), else the default zone. */
const ZoneQuery = z.object({ zoneId: Id.optional() });

export async function paymentDefaultsRoutes(app: FastifyInstance, deps: PaymentDefaultsDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();

  app.get(`${API_PREFIX}/rider/payment-defaults`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return paymentDefaults(deps.db, who.subjectId);
  });
  app.put(`${API_PREFIX}/rider/payment-defaults`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const body = parseBody(PutBody, request.body);
    const { zoneId } = parseBody(ZoneQuery, request.query);
    return setPaymentDefault(deps.db, who.subjectId, body, zoneId ?? deps.defaultZoneId, deps.paymentMethods, now());
  });
  app.get(`${API_PREFIX}/admin/riders/:riderId/payment-defaults`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { riderId } = parseBody(z.object({ riderId: Id }), request.params);
    return adminPaymentDefaults(deps.db, who, riderId);
  });
}
