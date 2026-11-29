import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticateAdmin, type GuardDeps } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { audit } from "../admin/audit.js";
import { parseQuery } from "../admin/zoneFilter.js";
import { CSV_COLUMNS, csvLine, deletedAccounts, type HistoryQuery } from "./deletionFollowUp.js";

/**
 * v0.18.188 (contract.json#deletionFollowUp.history / .csv): Admin › People › Deleted accounts. Drivers need
 * drivers.read, riders riders.read; own zones are not applied (accounts are country-wide, as /admin/deletion-requests).
 */
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Filters = {
  kind: z.enum(["driver", "rider"]),
  from: DAY.optional(),
  to: DAY.optional(),
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  zoneId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
};
const PageQuery = { ...Filters, cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) };
const CSV_BATCH = 200;

export function registerDeletedAccounts(app: FastifyInstance, db: Db, guard: GuardDeps, now: () => Date): void {
  const who = async (request: FastifyRequest, kind: "driver" | "rider") => authenticateAdmin(request, guard, kind === "driver" ? "drivers.read" : "riders.read");
  const kindOf = (request: FastifyRequest) => ((request.query as { kind?: string } | undefined)?.kind === "rider" ? "rider" : "driver");

  app.get(`${API_PREFIX}/admin/deleted-accounts`, async (request) => {
    const admin = await who(request, kindOf(request));
    const q = parseQuery(PageQuery, request.query) as HistoryQuery;
    const page = await deletedAccounts(db, admin, q, now());
    await audit(db, { adminId: admin.subjectId, action: "people.deleted_accounts.read", targetType: "deleted_accounts", targetId: q.kind, detail: { ...q, rows: page.items.length }, at: now() });
    return page;
  });

  app.get(`${API_PREFIX}/admin/deleted-accounts.csv`, async (request, reply) => {
    const admin = await who(request, kindOf(request));
    const filters = parseQuery(Filters, request.query);
    const first = await deletedAccounts(db, admin, { ...filters, limit: CSV_BATCH }, now());
    await audit(db, { adminId: admin.subjectId, action: "people.deleted_accounts.csv", targetType: "deleted_accounts", targetId: filters.kind, detail: filters, at: now() });
    const at = now();
    async function* lines() {
      yield `\uFEFF${CSV_COLUMNS.join(",")}\r\n`;
      let page = first;
      for (;;) {
        if (page.items.length) yield page.items.map((i) => `${csvLine(i)}\r\n`).join("");
        if (!page.nextCursor) return;
        page = await deletedAccounts(db, admin, { ...filters, limit: CSV_BATCH, cursor: page.nextCursor }, at);
      }
    }
    const name = `movera-deleted-${filters.kind}s-${at.toISOString().slice(0, 10)}.csv`;
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).header("cache-control", "no-store").send(Readable.from(lines()));
  });
}
