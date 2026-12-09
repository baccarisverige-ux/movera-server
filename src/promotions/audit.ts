import type { Executor } from "../db/db.js";
import { audit } from "../admin/audit.js";
import { newId } from "../ids.js";

/** v0.18.213 draft (P14): every promotion / voucher save, start, pause, end and budget change is one admin audit line. */
export async function auditPromotion(ex: Executor, adminId: string, action: string, targetType: "promotion" | "voucher", targetId: string, detail: unknown): Promise<void> {
  await audit(ex, { adminId, action, targetType, targetId, detail });
}

/** Ids of the promotion tables (prm_, pds_, vch_, vrd_, phd_): the shared newId body under the promotions' own prefix. */
export function promoId(prefix: "prm" | "pds" | "vch" | "vrd" | "phd"): string {
  return `${prefix}_${newId("evt").slice(4)}`;
}
