import type { FastifyInstance } from "fastify";
import { ApiError } from "../http/errors.js";
import { authenticate, type GuardDeps } from "./guard.js";
import { ROAD_ACCESS, type RoadAccess } from "./routeAccess.js";

/** HEAD follows its GET line, as Fastify makes it (routeAccess.ts assertRoadsStated). */
function accessOf(method: string, path: string): RoadAccess | undefined {
  const line = (m: string) => (Object.hasOwn(ROAD_ACCESS, `${m} ${path}`) ? ROAD_ACCESS[`${m} ${path}`] : undefined);
  return line(method) ?? (method === "HEAD" ? line("GET") : undefined);
}

/**
 * TEN OF TEN, point 5, step 2: the one check before every signed-in road, from the one list (routeAccess.ts). It asks
 * with the same function the roads use (guard.ts authenticate), so its answers are that function's own 401 and 403.
 * Every road still makes its own check after it; a road whose author forgets that is no longer open. What this check read
 * from the database is handed to that one (guard.ts justRead), so a call reads nothing twice, with one exception: a rider on
 * a road the list marks `evenEnded` (signing out and the like), where both checks read whether the rider is blocked.
 *
 * It looks at no token on an open, optional, signed or share-link road, nor on a road the list marks `ownCheckOnly`. A
 * path no road has goes on to the usual 404. A road without a line (the start refuses that) is open to nobody.
 *
 * The LAST preHandler of the app: an unreadable body (400), the write limit (429) and the look whether the caller is still
 * there (http/shed.ts) come before it, as they come before a road's own check. That last one may never come after it: this
 * check waits for the database, and a caller who hangs up in that wait must not lose the command (an SOS). Fastify gives a
 * hook registered after the roads to every road, those of a plugin too (test/auth/common_check.test.ts N11 counts them).
 */
export function registerCommonCheck(app: FastifyInstance, deps: GuardDeps): void {
  app.addHook("preHandler", async (request) => {
    const path = request.routeOptions.url;
    if (path === undefined) return;
    const access = accessOf(request.method, path) ?? { kind: "signedIn" as const, actors: [] };
    if (access.kind !== "signedIn" || access.ownCheckOnly !== undefined) return;
    const who = await authenticate(request, deps, access.actors, access.evenEnded === true ? { allowEndedSession: true } : { forOwnCheck: true });
    if (who.actor !== "admin" || access.permission === undefined || access.permissionLater !== undefined) return;
    // The same refusal as guard.ts authenticateAdmin.
    if (!(who.perms ?? []).includes(access.permission)) throw new ApiError("forbidden", "You do not have permission to do that.", { reason: "missing_permission" });
  });
}
