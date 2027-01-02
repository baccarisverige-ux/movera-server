import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_PERMISSIONS } from "../../src/admin/permissions.js";
import { enrolToken } from "../../src/admin/totp.js";
import { authenticateAdmin } from "../../src/auth/guard.js";
import { signAccessToken, type Actor } from "../../src/auth/jwt.js";
import { ROAD_ACCESS, type RoadAccess } from "../../src/auth/routeAccess.js";
import { bookAndAccept, PLACES, Sim } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5, step 2: src/auth/commonCheck.ts asks before every signed-in road what the list says. A road that
 * forgets its own check is refused by it; on every real road no answer changes (each call is sent with the common check
 * off and on, and compared).
 */

const ON = vi.hoisted(() => ({ on: true }));
const FORGOTTEN = {
  rider: "/api/v1/test-only/for-riders",
  admin: "/api/v1/test-only/for-admins",
  plugin: "/api/v1/test-only/in-a-plugin",
  twice: "/api/v1/test-only/asks-twice",
};

vi.mock("../../src/auth/routeAccess.js", async (original) => {
  const real = await original<{ ROAD_ACCESS: Record<string, unknown> }>();
  Object.assign(real.ROAD_ACCESS, {
    "GET /api/v1/test-only/for-riders": { kind: "signedIn", actors: ["rider"] },
    "GET /api/v1/test-only/for-admins": { kind: "signedIn", actors: ["admin"], permission: "finance.read" },
    "GET /api/v1/test-only/in-a-plugin": { kind: "signedIn", actors: ["driver"] },
    "GET /api/v1/test-only/asks-twice": { kind: "signedIn", actors: ["admin"] },
  });
  return real;
});
/** Three roads whose author forgot to ask who calls, and one that asks again after its own work. */
vi.mock("../../src/calls/routes.js", async (original) => {
  const real = await original<{ callRoutes: (app: FastifyInstance, deps: never) => Promise<void> }>();
  return {
    ...real,
    callRoutes: async (app: FastifyInstance, deps: never) => {
      await real.callRoutes(app, deps);
      app.get("/api/v1/test-only/for-riders", async () => ({ secret: 1 }));
      app.get("/api/v1/test-only/for-admins", async () => ({ secret: 1 }));
      app.get("/api/v1/test-only/asks-twice", async (request) => {
        const { db, jwtSecret, clock } = deps as { db: Sim["db"]; jwtSecret: string; clock: () => Date };
        const who = await authenticateAdmin(request, { db, jwtSecret, clock });
        await db.updateTable("auth_sessions").set({ revoked_at: clock() }).where("session_id", "=", who.sessionId).execute();
        await authenticateAdmin(request, { db, jwtSecret, clock });
        return { secret: 1 };
      });
      await app.register(async (scope) => void scope.get("/api/v1/test-only/in-a-plugin", async () => ({ secret: 1 })));
    },
  };
});
/** The real common check, with a switch to compare the answers without it. */
vi.mock("../../src/auth/commonCheck.js", async (original) => {
  const real = await original<{ registerCommonCheck: (app: FastifyInstance, deps: never) => void }>();
  return {
    registerCommonCheck: (app: FastifyInstance, deps: never) => {
      let check: (request: FastifyRequest) => Promise<void>;
      real.registerCommonCheck({ addHook: (name: string, hook: typeof check) => void (expect(name).toBe("preHandler"), (check = hook)) } as unknown as FastifyInstance, deps);
      app.addHook("preHandler", async (request) => {
        note(request, "common check");
        if (ON.on) await check(request);
      });
    },
  };
});
/** The app's other preHandlers, each noted when it runs. */
const noted = vi.hoisted(() => ({ hooks: [] as string[] }));
function note(request: FastifyRequest, hook: string): void {
  if (request.headers["x-note-hooks"] === "1") noted.hooks.push(hook);
}
function noting(app: FastifyInstance, hook: string): FastifyInstance {
  const addHook = (name: string, run: (this: unknown, request: FastifyRequest, reply: unknown) => Promise<unknown>) => {
    if (name !== "preHandler") return app.addHook(name as "onRequest", run as never);
    return app.addHook("preHandler", async function (this: unknown, request, reply) {
      note(request, hook);
      await run.call(this, request, reply);
    });
  };
  return Object.create(app, { addHook: { value: addHook } }) as FastifyInstance;
}
vi.mock("../../src/http/shed.js", async (original) => {
  const real = await original<{ registerLoadShedding: (app: FastifyInstance, options: never) => () => void }>();
  return { ...real, registerLoadShedding: (app: FastifyInstance, options: never) => real.registerLoadShedding(noting(app, "shedding"), options) };
});
vi.mock("../../src/http/rateLimit.js", async (original) => {
  const real = await original<{ registerWriteLimit: (app: FastifyInstance, limits: never, deps: never) => unknown }>();
  return { ...real, registerWriteLimit: (app: FastifyInstance, limits: never, deps: never) => real.registerWriteLimit(noting(app, "write limit"), limits, deps) };
});

type Answer = { status: number; body: string; reason: unknown };
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

let sim: Sim;
let tripId: string;
let key = 0;
const tokens = {} as Record<"rider" | "driver" | "admin" | "expiredRider" | "expiredDriver" | "expiredAdmin" | "endedRider" | "endedDriver" | "blockedRider" | "previewRider" | "previewDriver" | "setup" | "broken", string>;
let adminWithout: (permission: string) => string;

beforeAll(async () => {
  // The write limit far away, not off (N11): thousands of calls in one minute must all be answered by the road.
  sim = await Sim.start({ env: { LOAD_COUNTERS: "true", RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "100000", RATE_LIMIT_WRITES_PER_ADDRESS_PER_MINUTE: "100000" } });
  const secret = sim.env.JWT_SECRET!;
  const rider = await sim.rider(0);
  const driver = await sim.driver(0, PLACES.nearSergels);
  const owner = await sim.owner();
  ({ tripId } = await bookAndAccept(sim, rider, driver));
  const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; sid: string; actor: Actor; zones: string[]; role?: string; perms?: string[] };
  const again = (token: string, secondsAgo: number) => {
    const { sub, sid, actor, zones, role, perms } = claims(token);
    return signAccessToken({ sub, sid, actor, zones, ...(role ? { role } : {}), ...(perms ? { perms } : {}) }, secret, 900, new Date(sim.clock.now.getTime() - secondsAgo * 1000));
  };
  const endedRider = await sim.rider(1);
  const endedDriver = await sim.driver(1, null);
  const blocked = await sim.rider(2);
  for (const token of [endedRider.token, endedDriver.token]) await sim.db.updateTable("auth_sessions").set({ revoked_at: sim.clock.now, revoked_reason: "signed_in_elsewhere" }).where("session_id", "=", claims(token).sid).execute();
  await sim.db.updateTable("riders").set({ status: "suspended", moderation_level: "banned" }).where("rider_id", "=", blocked.id).execute();
  const preview = (actor: "rider" | "driver") => signAccessToken({ sub: `preview:${actor}:Z001`, actor, sid: "prv_commoncheck", zones: ["Z001"], pv: true }, secret, 900, sim.clock.now);
  Object.assign(tokens, {
    rider: rider.token, driver: driver.token, admin: owner.token,
    expiredRider: again(rider.token, 3600), expiredDriver: again(driver.token, 3600), expiredAdmin: again(owner.token, 3600),
    endedRider: endedRider.token, endedDriver: endedDriver.token, blockedRider: blocked.token,
    previewRider: preview("rider"), previewDriver: preview("driver"),
    setup: enrolToken(secret, claims(owner.token).sub, sim.clock.now), broken: "not.a.token",
  });
  const me = claims(owner.token);
  adminWithout = (permission) => signAccessToken({ sub: me.sub, actor: "admin", sid: me.sid, zones: me.zones, role: me.role!, perms: ADMIN_PERMISSIONS.filter((p) => p !== permission) }, secret, 900, sim.clock.now);
  // The blocked and the ended sign-ins are read from the database, not from this copy's memory.
  const { sessionCache } = await import("../../src/auth/sessionCache.js");
  sessionCache.clear();
});
afterAll(async () => {
  await sim?.stop();
});

const fill = (path: string) => path.replace(/:(\w+)/g, (_, name: string) => (({ tripId, rideId: tripId, paymentId: `pay_${tripId}`, doc: "pricing", country: "SE" }) as Record<string, string>)[name] ?? "none");

async function send(on: boolean, method: string, url: string, token: string | undefined, payload?: string): Promise<Answer> {
  ON.on = on;
  try {
    const res = await sim.app.inject({ method: method as Method, url, headers: { "idempotency-key": `common-check-test-${(key += 1)}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(payload !== undefined ? { payload } : {}) });
    let reason: unknown;
    try {
      reason = (res.json() as Record<string, unknown>)["reason"];
    } catch {
      // No JSON.
    }
    return { status: res.statusCode, body: res.body.replaceAll(String(res.headers["x-request-id"]), "<id>"), reason };
  } finally {
    ON.on = true;
  }
}
/** The same call without and with the common check; the difference in words, or nothing. */
async function compare(what: string, method: string, url: string, token: string | undefined, payload?: string): Promise<{ with: Answer; difference: string[] }> {
  const off = await send(false, method, url, token, payload);
  const on = await send(true, method, url, token, payload);
  const same = off.status === on.status && off.body === on.body;
  return { with: on, difference: same ? [] : [`${what}: ${off.status} ${off.body.slice(0, 200)} → ${on.status} ${on.body.slice(0, 200)}`] };
}
const real = (): [string, string, RoadAccess][] =>
  Object.entries(ROAD_ACCESS)
    .filter(([road]) => !road.includes("/test-only/"))
    .map(([road, a]) => [road.split(" ")[0]!, road.split(" ")[1]!, a]);

describe("a road that forgets to ask who calls", () => {
  it("N1: for riders: no token 401, another app 403, the rider is served", async () => {
    expect(await send(true, "GET", FORGOTTEN.rider, undefined)).toMatchObject({ status: 401, reason: "token_missing" });
    expect(await send(true, "GET", FORGOTTEN.rider, tokens.driver)).toMatchObject({ status: 403, reason: "wrong_actor" });
    expect(await send(true, "GET", FORGOTTEN.rider, tokens.endedRider)).toMatchObject({ status: 401 });
    expect(await send(true, "HEAD", FORGOTTEN.rider, undefined)).toMatchObject({ status: 401 });
    expect(await send(true, "GET", FORGOTTEN.rider, tokens.rider)).toMatchObject({ status: 200 });
    expect(await send(true, "HEAD", FORGOTTEN.rider, tokens.rider)).toMatchObject({ status: 200 });
  });
  it("N2: for admins with a permission: without it 403, with it served", async () => {
    expect(await send(true, "GET", FORGOTTEN.admin, undefined)).toMatchObject({ status: 401, reason: "token_missing" });
    expect(await send(true, "GET", FORGOTTEN.admin, adminWithout("finance.read"))).toMatchObject({ status: 403, reason: "missing_permission" });
    expect(await send(true, "GET", FORGOTTEN.admin, tokens.admin)).toMatchObject({ status: 200 });
  });
  it("N1: also when the road is made inside a plugin", async () => {
    expect(await send(true, "GET", FORGOTTEN.plugin, undefined)).toMatchObject({ status: 401, reason: "token_missing" });
    expect(await send(true, "GET", FORGOTTEN.plugin, tokens.rider)).toMatchObject({ status: 403, reason: "wrong_actor" });
  });
});

describe("where the common check stands", () => {
  it("N11: once on every road, a road inside a plugin and every HEAD road too, after the write limit and the look whether the caller is still there", async () => {
    const roads = [...real().map(([method, path]) => [method, path] as const), ["GET", FORGOTTEN.plugin] as const];
    const seen = new Map<string, string[]>();
    const all = [...roads, ...roads.filter(([method]) => method === "GET").map(([, path]) => ["HEAD", path] as const)];
    for (const [method, path] of all) {
      noted.hooks.length = 0;
      const body = method === "GET" || method === "HEAD" ? {} : { payload: "{}", headers: { "content-type": "application/json" } };
      await sim.app.inject({ method: method as Method, url: fill(path), ...body, headers: { ...body.headers, "x-note-hooks": "1" } });
      const order = noted.hooks.join(", ");
      seen.set(order, [...(seen.get(order) ?? []), `${method} ${path}`]);
    }
    expect([...seen].map(([hooks, at]) => [hooks, at.length])).toEqual([["write limit, shedding, common check", all.length]]);
    expect(all.length).toBeGreaterThan(800);
  });
});

describe("no answer of a real road changes", () => {
  it("N3: the roads without a sign-in are not asked for one, whatever token is sent", async () => {
    const seen: string[] = [];
    for (const [method, path, a] of real()) {
      if (a.kind === "signedIn" || path.endsWith("/telemetry/sentry-switch")) continue;
      for (const token of [undefined, tokens.broken, tokens.expiredRider, tokens.admin]) {
        const { status, reason } = await send(true, method, fill(path), token, method === "GET" ? undefined : "{}");
        if (status === 401 || status === 403) seen.push(`${method} ${path} ${status} ${String(reason)}`);
      }
    }
    expect(seen).toEqual([]);
  });

  it("N4: the roads that refuse a bad address or body first still do, and the list says why", async () => {
    const noRide = "00000000-0000-4000-8000-000000000000";
    const noRead = adminWithout("trips.read");
    const noReply = adminWithout("support.reply");
    const A = "/api/v1/admin";
    const cases: [string, string, string | undefined, string | undefined, number][] = [
      ["PUT", `${A}/config/nonsense`, undefined, "{}", 400],
      ["POST", `${A}/config/nonsense/publish`, undefined, "{}", 400],
      ["POST", `${A}/config/nonsense/use-standard`, undefined, "{}", 400],
      ["POST", `${A}/config/nonsense/restore`, tokens.rider, "{}", 400],
      ["GET", `${A}/trips/${tripId}/invoice.pdf?lang=xx`, undefined, undefined, 400],
      ["GET", `${A}/trips/${tripId}/invoice.pdf?lang=xx`, noRead, undefined, 400],
      ["GET", `${A}/trips/${tripId}/credit-notes/none.pdf?lang=xx`, undefined, undefined, 400],
      ["GET", `/api/v1/trips/${noRide}`, noRead, undefined, 404],
      ["GET", `/api/v1/trips/${noRide}/events`, noRead, undefined, 404],
      ["GET", `/api/v1/trips/${noRide}/messages`, noReply, undefined, 404],
      ["POST", `/api/v1/trips/${noRide}/messages`, noReply, '{"text":"hello"}', 404],
      ["POST", `/api/v1/trips/${tripId}/messages`, noReply, "{}", 400],
      ["GET", `/api/v1/trips/${tripId}`, noRead, undefined, 403],
      ["POST", `/api/v1/trips/${tripId}/messages`, noReply, '{"text":"hello"}', 403],
    ];
    const got: unknown[] = [];
    for (const [method, url, token, payload, status] of cases) {
      const { with: answer, difference } = await compare(`${method} ${url}`, method, url, token, payload);
      expect(difference).toEqual([]);
      got.push([method, url, answer.status, status]);
    }
    expect(got).toEqual(cases.map(([method, url, , , status]) => [method, url, status, status]));
    const marked = (mark: "ownCheckOnly" | "permissionLater") => real().filter(([, , a]) => a.kind === "signedIn" && a[mark] !== undefined).map(([method, path]) => `${method} ${path.replace("/api/v1", "")}`).sort();
    expect(marked("ownCheckOnly")).toEqual([
      "GET /admin/trips/:tripId/credit-notes/:creditNoteId.pdf", "GET /admin/trips/:tripId/invoice.pdf",
      "POST /admin/auth/totp/enrol", "POST /admin/auth/totp/enrol/confirm",
      "POST /admin/config/:doc/publish", "POST /admin/config/:doc/restore", "POST /admin/config/:doc/use-standard", "PUT /admin/config/:doc",
    ]);
    expect(marked("permissionLater")).toEqual(["GET /trips/:tripId", "GET /trips/:tripId/events", "GET /trips/:tripId/messages", "POST /trips/:tripId/messages"]);
  });

  it("N5: paths no road has stay 404, with and without a token", async () => {
    for (const path of ["/admin/long-rides", "/admin/identity/settings", "/admin/identity/reviews", "/admin/settings/some-switch", "/rides/none/nearby"])
      for (const token of [undefined, tokens.broken, tokens.admin]) expect(await send(true, "GET", `/api/v1${path}`, token), path).toMatchObject({ status: 404, reason: "operation_not_enabled" });
    expect(await send(true, "PUT", "/api/v1/admin/categories/comfort/badge", tokens.admin, "{}")).toMatchObject({ status: 404, reason: "operation_not_enabled" });
  });

  it("N8: the live streams open and stay open", async () => {
    const { port } = sim.app.server.address() as AddressInfo;
    const open = (path: string, token: string) =>
      new Promise<{ status: number; type: string; stillOpen: boolean }>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }, (res) => {
          let ended = false;
          res.on("end", () => (ended = true));
          res.resume();
          setTimeout(() => {
            resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), stillOpen: !ended });
            req.destroy();
          }, 1_000);
        });
        req.on("error", reject);
      });
    const streams: [string, string][] = [["/api/v1/rider/config/stream?zoneId=Z001", tokens.rider], ["/api/v1/driver/config/stream?zoneId=Z001", tokens.driver], ["/api/v1/driver/stream", tokens.driver], ["/api/v1/admin/incidents/stream?after=0", tokens.admin]];
    for (const [path, token] of streams) expect(await open(path, token), path).toEqual({ status: 200, type: expect.stringContaining("text/event-stream"), stillOpen: true });
  });

  it("N10: no call reads more from the database than without the common check", async () => {
    const { sessionCache } = await import("../../src/auth/sessionCache.js");
    /** Only what the call itself asks the database: the server's own timers also read, at any moment. */
    const call = new AsyncLocalStorage<{ reads: number }>();
    const asked = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const query = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: unknown, ...args: unknown[]) {
      const own = call.getStore();
      if (own !== undefined) own.reads += 1;
      return asked.apply(this, args);
    } as never);
    try {
      const reads = async (on: boolean, path: string, token: string) => {
        // Each call as the first one of its sign-in: the memory of a rider's or driver's session empty.
        sessionCache.clear();
        const own = { reads: 0 };
        expect((await call.run(own, () => send(on, "GET", path, token))).status, path).toBe(200);
        return own.reads;
      };
      const without: [string, number][] = [];
      const withIt: [string, number][] = [];
      for (const [path, token] of [
        ["/admin/auth/me", tokens.admin], ["/admin/trips", tokens.admin], [`/trips/${tripId}`, tokens.admin],
        ["/rider/profile", tokens.rider], ["/rider/trips/active", tokens.rider], [`/trips/${tripId}`, tokens.rider],
        ["/driver/profile", tokens.driver], ["/driver/offers", tokens.driver], [`/trips/${tripId}`, tokens.driver],
      ] as const) {
        without.push([path, await reads(false, `/api/v1${path}`, token)]);
        withIt.push([path, await reads(true, `/api/v1${path}`, token)]);
      }
      expect(withIt).toEqual(without);
      for (const [path, count] of without) expect(count, path).toBeGreaterThan(0);
    } finally {
      query.mockRestore();
    }
  });

  it("N10: what one call read counts for that call only: a sign-in ended, or an admin's role changed, between two calls is refused on the next", async () => {
    const { sub, sid, role } = JSON.parse(Buffer.from(tokens.admin.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; sid: string; role: string };
    const session = (revoked_at: Date | null) => sim.db.updateTable("auth_sessions").set({ revoked_at, revoked_reason: null }).where("session_id", "=", sid).execute();
    const roleIs = (is: string) => sim.db.updateTable("admins").set({ role: is }).where("admin_id", "=", sub).execute();
    const call = (path = "/api/v1/admin/auth/me") => send(true, "GET", path, tokens.admin);
    expect((await call()).status).toBe(200);
    await session(sim.clock.now);
    expect(await call()).toMatchObject({ status: 401 });
    await session(null);
    expect((await call()).status).toBe(200);
    await roleIs("support");
    expect(await call()).toMatchObject({ status: 401, reason: "session_ended" });
    await roleIs(role);
    await session(null);
    expect((await call()).status).toBe(200);
    // Two checks inside one call: the second reads again.
    expect(await call(FORGOTTEN.twice)).toMatchObject({ status: 401 });
    await session(null);
    expect((await call()).status).toBe(200);
  });

  it("N3: every road: refused callers hear the same, word for word", async () => {
    const differences: string[] = [];
    let calls = 0;
    // Signing out ends the sign-in this test goes on with: last.
    const ends = (path: string) => /\/(auth\/sign-out|account\/deletion)$/.test(path);
    const roads = real().filter(([, , a]) => a.kind === "signedIn").sort(([, a], [, b]) => Number(ends(a)) - Number(ends(b)));
    expect(roads).toHaveLength(557);
    for (const [method, path, a] of roads) {
      if (a.kind !== "signedIn") continue;
      const url = fill(path);
      const payload = method === "GET" ? undefined : "{}";
      const callers: [string, string | undefined][] = [["no token", undefined], ["a broken token", tokens.broken], ["an expired token", a.actors.includes("rider") ? tokens.expiredRider : a.actors.includes("driver") ? tokens.expiredDriver : tokens.expiredAdmin]];
      for (const actor of ["rider", "driver", "admin"] as const) if (!a.actors.includes(actor)) callers.push([`the ${actor}`, tokens[actor]]);
      if (a.permission !== undefined) callers.push([`an admin without ${a.permission}`, adminWithout(a.permission)]);
      if (a.actors.includes("rider")) callers.push(["an ended rider", tokens.endedRider], ["a blocked rider", tokens.blockedRider]);
      if (a.actors.includes("driver")) callers.push(["an ended driver", tokens.endedDriver]);
      if (method !== "GET") callers.push(["a rider's preview", tokens.previewRider], ["a driver's preview", tokens.previewDriver]);
      if (a.ownCheckOnly === undefined) callers.push(["the two-step set-up token", tokens.setup]);
      for (const [who, token] of callers) {
        const { with: answer, difference } = await compare(`${method} ${path} as ${who}`, method, url, token, payload);
        differences.push(...difference);
        // 429 or 5xx on both sides would compare nothing.
        if (answer.status === 429 || answer.status >= 500) differences.push(`${method} ${path} as ${who} answers ${answer.status}`);
        // The sign-ins of this test must be alive, or every caller would hear the same 401.
        if (who.startsWith("an admin without") && a.permissionLater === undefined && answer.reason !== "missing_permission") differences.push(`${method} ${path} as ${who} answers ${answer.status} ${String(answer.reason)}`);
        if (who.startsWith("the ") && who !== "the two-step set-up token" && answer.reason !== "wrong_actor") differences.push(`${method} ${path} as ${who} answers ${answer.status} ${String(answer.reason)}`);
        calls += 1;
      }
      if (method !== "GET") differences.push(...(await compare(`${method} ${path}, a body that is not JSON`, method, url, undefined, "{")).difference);
    }
    expect(differences).toEqual([]);
    expect(calls).toBeGreaterThan(3500);
  }, 180_000);

  it("N6: a crash report with a dead token is taken; signing out with an ended or expired sign-in works; the set-up token opens its road", async () => {
    const crash = JSON.stringify({ error: "StateError: bad", app: "rider", platform: "ios", kind: "error" });
    for (const token of [undefined, tokens.broken, tokens.expiredRider, tokens.endedRider]) expect((await send(true, "POST", "/api/v1/telemetry/crashes", token, crash)).status).toBe(202);
    for (const token of [tokens.endedDriver, tokens.expiredRider]) {
      expect((await send(true, "POST", "/api/v1/push/devices/unregister", token, '{"token":"a-push-token-of-this-phone"}')).status).toBeLessThan(300);
      expect((await send(true, "POST", "/api/v1/auth/sign-out", token, "{}")).status).toBeLessThan(300);
    }
    const enrol = await send(true, "POST", "/api/v1/admin/auth/totp/enrol", tokens.setup, "{}");
    expect(enrol.status, enrol.body).toBe(200);
  });
});
