import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { parse } from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ADMIN_PERMISSIONS } from "../../src/admin/permissions.js";
import { API_PREFIX } from "../../src/app.js";
import type { RoadAccess } from "../../src/auth/routeAccess.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { readEnv } from "../../src/env.js";
import { bookAndAccept, PLACES, Sim, type Json } from "../e2e/harness.js";
import { freshDatabase } from "../support/db.js";

/**
 * TEN OF TEN, point 5, step 1: src/auth/routeAccess.ts says who may call each road; buildApp stops when a road is not on
 * that list or an entry has no road. Every entry is driven here against the real server, so the list cannot say
 * something else than the road does.
 */

/** Loaded inside the tests, so the two start tests also run (and are red) on a server without the list. */
const table = async (): Promise<Readonly<Record<string, RoadAccess>>> => (await import("../../src/auth/routeAccess.js")).ROAD_ACCESS;

const FORGOTTEN = `${API_PREFIX}/test-only/forgotten`;

describe("the start", () => {
  let database: Awaited<ReturnType<typeof freshDatabase>>;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database?.drop();
  });
  afterEach(() => {
    vi.doUnmock("../../src/calls/routes.js");
    vi.resetModules();
  });

  /** The real buildApp, with the call roads' file replaced by `calls` (given the real one). */
  async function build(calls?: (real: (app: FastifyInstance, deps: never) => Promise<void>) => (app: FastifyInstance, deps: never) => Promise<void>, withDb = true, settings: Record<string, string> = { MOVERA_ENV: "development" }): Promise<FastifyInstance> {
    vi.resetModules();
    if (calls) {
      vi.doMock("../../src/calls/routes.js", async (original) => {
        const real = await original<{ callRoutes: (app: FastifyInstance, deps: never) => Promise<void> }>();
        return { ...real, callRoutes: calls(real.callRoutes) };
      });
    }
    const { buildApp } = await import("../../src/app.js");
    return buildApp({ env: readEnv(settings), logger: false, ...(withDb ? { db: database.db } : {}) });
  }
  /** The start's refusal; when the app does start, what it answers on the forgotten road. */
  async function startError(calls: Parameters<typeof build>[0]): Promise<string> {
    let app: FastifyInstance;
    try {
      app = await build(calls);
    } catch (error) {
      return (error as Error).message;
    }
    const res = await app.inject({ method: "GET", url: FORGOTTEN });
    await app.close();
    return `the app started; GET ${FORGOTTEN} without a token answers ${res.statusCode}`;
  }

  it("N1: a road without an entry stops the start, named by method and path", async () => {
    const message = await startError((real) => async (app, deps) => {
      await real(app, deps);
      app.get(FORGOTTEN, async () => ({ ok: true }));
    });
    expect(message).toContain("The server does not start.");
    expect(message).toContain(`GET ${FORGOTTEN}`);
    expect(message).not.toContain("an entry has no road");
  });

  it("N2: an entry whose road is gone stops the start", async () => {
    const message = await startError(() => async () => undefined);
    expect(message).toContain("The server does not start.");
    expect(message).toContain("an entry has no road");
    expect(message).toContain(`POST ${API_PREFIX}/calls/:callId/answer`);
    expect(message).not.toContain("no entry says who may call");
  });

  it("a road with HEAD alone, or a second method on a known path, needs its own entry", async () => {
    const message = await startError((real) => async (app, deps) => {
      await real(app, deps);
      app.route({ method: "HEAD", url: FORGOTTEN, handler: async () => "" });
      app.route({ method: ["GET", "DELETE"], url: "/api/v1/calls/:callId/answer", handler: async () => "" });
    });
    for (const road of [`HEAD ${FORGOTTEN}`, "GET /api/v1/calls/:callId/answer", "DELETE /api/v1/calls/:callId/answer"]) expect(message).toContain(road);
  });

  it("the real app starts, with and without a database", async () => {
    for (const withDb of [true, false]) {
      const app = await build(undefined, withDb);
      expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
      await app.close();
    }
  });

  it("N9: the app starts with production's settings, where the list of test numbers does not exist", async () => {
    const production = {
      MOVERA_ENV: "production",
      DATABASE_URL: "postgres://nobody@localhost/none?sslmode=require",
      JWT_SECRET: "a-test-only-secret-of-more-than-32-characters",
      DOCUMENT_FILES_KEY: Buffer.alloc(32, 1).toString("base64"),
    };
    const app = await build(undefined, true, production);
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `${API_PREFIX}/auth/test-accounts` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `${API_PREFIX}/admin/trips` })).statusCode).toBe(401);
    await app.close();
  });
});

/**
 * Every road that answers without a sign-in, with what it says to a caller who sends nothing useful. A new one is added
 * here by hand, on purpose.
 */
const WITHOUT_SIGN_IN: Record<string, number> = {
  "GET /api/v1/legal/:country": 200,
  "GET /api/v1/promotions/cards/:cardId/:file": 400,
  "GET /api/v1/push/config": 400,
  "GET /api/v1/share/:token": 404,
  "GET /api/v1/telemetry/sentry-switch": 200,
  "GET /healthz": 200,
  "GET /healthz/jobs": 503,
  "GET /internal/load": 200,
  "GET /readyz": 200,
  "GET /s/:token": 404,
  "POST /api/v1/admin/auth/refresh": 400,
  "POST /api/v1/admin/auth/setup-password": 400,
  "POST /api/v1/admin/auth/setup-password/check": 400,
  "POST /api/v1/admin/auth/sign-in": 400,
  "POST /api/v1/auth/biometric/refresh": 400,
  "POST /api/v1/auth/otp/request": 400,
  "POST /api/v1/auth/otp/verify": 400,
  "POST /api/v1/auth/provider": 400,
  "POST /api/v1/auth/refresh": 400,
  "POST /api/v1/auth/waitlist": 400,
  "POST /api/v1/telemetry/analytics": 400,
  "POST /api/v1/telemetry/crashes": 400,
  "POST /api/v1/telemetry/logs": 400,
  "POST /api/v1/telemetry/traces": 400,
  "POST /api/v1/webhooks/stripe": 503,
  "POST /api/v1/webhooks/stripe-connect": 503,
};

/** Where the list and the contract's x-actor / x-permission / security say something else, and why the list is right. */
const NOT_AS_THE_CONTRACT: Record<string, string> = {
  "GET /healthz": "for the host; not in the contract",
  "GET /readyz": "for the host; not in the contract",
  "GET /healthz/jobs": "for the monitor; not in the contract",
  "GET /internal/load": "for the stress test; not in the contract",
  "POST /api/v1/admin/trips/:tripId/reveal-contact": "the contract names the rider's side only; the road asks trips.read, then the right of the side",
  "GET /api/v1/admin/riders/:riderId/fee-payments": "the contract names finance.read in words, without x-permission",
  "POST /api/v1/admin/riders/:riderId/fees/:tripId/stripe-refund": "the contract names finance.edit in words, without x-permission",
  "PUT /api/v1/admin/config/:doc": "the permission depends on the document (dispatch has its own)",
  "POST /api/v1/admin/config/:doc/publish": "the permission depends on the document (dispatch has its own)",
  "POST /api/v1/admin/config/:doc/use-standard": "the permission depends on the document (dispatch has its own)",
  "POST /api/v1/admin/config/:doc/restore": "the permission depends on the document (dispatch has its own)",
  "POST /api/v1/admin/approvals/:approvalId/approve": "the permission is the request's own",
  "POST /api/v1/admin/approvals/:approvalId/reject": "the permission is the request's own",
  "GET /api/v1/admin/deleted-accounts": "riders.read for ?kind=rider",
  "GET /api/v1/admin/deleted-accounts.csv": "riders.read for ?kind=rider",
};

/** Roads that read the body before they ask the permission. */
const BODY: Record<string, Json> = { "POST /api/v1/trips/:tripId/messages": { text: "hello" } };

describe("every entry against the real server", () => {
  let sim: Sim;
  let roads: string[];
  let tripId: string;
  const tokens: Record<"rider" | "driver" | "admin", string> = { rider: "", driver: "", admin: "" };

  beforeAll(async () => {
    // LOAD_COUNTERS: the one road that is registered only with a setting.
    sim = await Sim.start({ env: { LOAD_COUNTERS: "true" } });
    const rider = await sim.rider(0);
    const driver = await sim.driver(0, PLACES.nearSergels);
    const owner = await sim.owner();
    ({ tripId } = await bookAndAccept(sim, rider, driver));
    Object.assign(tokens, { rider: rider.token, driver: driver.token, admin: owner.token });
    roads = [];
    const stack: string[] = [];
    for (const line of sim.app.printRoutes({ commonPrefix: false }).split("\n")) {
      const m = /^([│ ]*)[├└]── (\S+)(?: \(([^)]*)\))?/.exec(line);
      if (!m) continue;
      stack.length = m[1]!.length / 4;
      stack.push(m[2]!);
      for (const method of (m[3] ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "HEAD")) roads.push(`${method} ${stack.join("")}`);
    }
  });
  afterAll(async () => {
    await sim?.stop();
  });

  let calls = 0;
  const fill = (path: string) => path.replace(/:(\w+)/g, (_, name: string) => (({ tripId, rideId: tripId, paymentId: `pay_${tripId}`, doc: "pricing", country: "SE" }) as Record<string, string>)[name] ?? "none");
  async function call(road: string, token?: string): Promise<{ status: number; reason: unknown }> {
    const [method, path] = road.split(" ") as ["GET" | "POST", string];
    const res = await sim.app.inject({ method, url: fill(path), headers: { "idempotency-key": `road-access-test-${(calls += 1)}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(method === "GET" ? {} : { payload: BODY[road] ?? {} }) });
    let body: Json = {};
    try {
      body = res.json() as Json;
    } catch {
      // A page or a picture.
    }
    return { status: res.statusCode, reason: body["reason"] };
  }

  it("N3: the list and the registered roads are the same set", async () => {
    const list = Object.keys(await table()).sort();
    expect([...roads].sort()).toEqual(list);
    expect(list).toHaveLength(583);
  });

  it("N3: every road without a sign-in has its reason and is named in this test", async () => {
    const without = Object.entries(await table()).filter(([, a]) => a.kind !== "signedIn");
    for (const [road, a] of without) expect((a as { why: string }).why.length, road).toBeGreaterThan(20);
    expect(without.map(([road]) => road).sort()).toEqual(Object.keys(WITHOUT_SIGN_IN).sort());
  });

  it("N3: an admin road names a permission of the contract, or says what it checks inside", async () => {
    const wrong = Object.entries(await table()).filter(([, a]) => a.kind === "signedIn" && a.actors.includes("admin") && (a.permission === undefined ? !a.inside : !ADMIN_PERMISSIONS.includes(a.permission)));
    expect(wrong).toEqual([]);
  });

  it("N4: without a token 401, another app 403, an admin with every permission but this one 403", async () => {
    const claims = JSON.parse(Buffer.from(tokens.admin.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; sid: string; zones: string[]; role: string };
    const adminWithout = (permission: string) =>
      signAccessToken({ sub: claims.sub, actor: "admin", sid: claims.sid, zones: claims.zones, role: claims.role, perms: ADMIN_PERMISSIONS.filter((p) => p !== permission) }, sim.env.JWT_SECRET!, 900, sim.clock.now);
    const failures: string[] = [];
    let permissions = 0;
    for (const [road, a] of Object.entries(await table())) {
      if (a.kind !== "signedIn") continue;
      const none = await call(road);
      if (none.status !== 401 || none.reason !== "token_missing") failures.push(`${road} no token → ${none.status} ${String(none.reason)}`);
      for (const actor of ["rider", "driver", "admin"] as const) {
        if (a.actors.includes(actor)) continue;
        const res = await call(road, tokens[actor]);
        if (res.status !== 403 || res.reason !== "wrong_actor") failures.push(`${road} as ${actor} → ${res.status} ${String(res.reason)}`);
      }
      if (a.permission === undefined) continue;
      permissions += 1;
      const res = await call(road, adminWithout(a.permission));
      if (res.status !== 403 || res.reason !== "missing_permission") failures.push(`${road} without ${a.permission} → ${res.status} ${String(res.reason)}`);
    }
    expect(failures).toEqual([]);
    expect(permissions).toBeGreaterThan(250);
  }, 60_000);

  it("N5: the roads without a sign-in answer without a token, as before", async () => {
    const got: Record<string, number> = {};
    for (const road of Object.keys(WITHOUT_SIGN_IN)) {
      const res = await call(road);
      got[road] = res.status;
      expect(res.reason, road).not.toBe("token_missing");
    }
    expect(got).toEqual(WITHOUT_SIGN_IN);
  });

  it("N6: the list says what the contract says, but for the named differences", async () => {
    const doc = parse(readFileSync(new URL("../../contracts/openapi.yaml", import.meta.url), "utf8")) as Json;
    const differences: string[] = [];
    for (const [road, a] of Object.entries(await table())) {
      const [method, path] = road.split(" ") as [string, string];
      const op = (doc["paths"] as Json)[path.replace(API_PREFIX, "").replace(/:(\w+)/g, "{$1}")]?.[method.toLowerCase()] as Json | undefined;
      const security = op?.["security"] as Json[] | undefined;
      const contractSays = op === undefined ? "nothing" : security === undefined ? `${[...(op["x-actor"] as string[])].sort().join("+")} ${String(op["x-permission"] ?? "-")}` : security.length === 0 ? "open" : "optional";
      const listSays = a.kind === "signedIn" ? `${[...a.actors].sort().join("+")} ${a.permission ?? "-"}` : a.kind === "optional" ? "optional" : "open";
      if (contractSays !== listSays) differences.push(road);
    }
    expect(differences.sort()).toEqual(Object.keys(NOT_AS_THE_CONTRACT).sort());
  });
});
