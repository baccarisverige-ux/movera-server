import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { NOTICE_GROUPS, type NoticeGroup } from "./groups.js";
import { listNotifications, markNotificationRead, NOTIFICATION_PAGE, unreadCounts, type Audience } from "./service.js";

/** contract: GET /notifications, POST /notifications/{notificationId}/read (rider and driver). */

export type NotificationDeps = { db: Db; jwtSecret: string; clock?: () => Date };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Query = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(NOTIFICATION_PAGE),
  unreadOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  // v0.18.202: repeated query keys (group=trips&group=money); Fastify gives a string or an array.
  group: z.union([z.enum(NOTICE_GROUPS as [NoticeGroup, ...NoticeGroup[]]), z.array(z.enum(NOTICE_GROUPS as [NoticeGroup, ...NoticeGroup[]])).max(4)]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v])),
  excludeGroup: z.union([z.enum(NOTICE_GROUPS as [NoticeGroup, ...NoticeGroup[]]), z.array(z.enum(NOTICE_GROUPS as [NoticeGroup, ...NoticeGroup[]])).max(4)]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v])),
});

export async function notificationRoutes(app: FastifyInstance, deps: NotificationDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();

  app.get(`${API_PREFIX}/notifications`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const query = parseBody(Query, request.query);
    return listNotifications(deps.db, { audience: who.actor as Audience, subjectId: who.subjectId }, { cursor: query.cursor, limit: query.limit, unreadOnly: query.unreadOnly, group: query.group, excludeGroup: query.excludeGroup });
  });

  // v0.18.202 (contract.json#driverNoticeGroups.unreadCounts): the bell and tab badges.
  app.get(`${API_PREFIX}/notifications/unread-counts`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    return unreadCounts(deps.db, { audience: who.actor as Audience, subjectId: who.subjectId });
  });

  app.post(`${API_PREFIX}/notifications/:notificationId/read`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const { notificationId } = parseBody(z.object({ notificationId: ID }), request.params);
    return markNotificationRead(deps.db, { audience: who.actor as Audience, subjectId: who.subjectId }, notificationId, now());
  });
}
