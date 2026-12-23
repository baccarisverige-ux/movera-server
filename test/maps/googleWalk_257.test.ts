import { describe, expect, it } from "vitest";
import { GOOGLE_ROUTES_URL } from "../../src/maps/googleRoutes.js";
import { GOOGLE_WALK_FIELD_MASK, GoogleWalkRouter, makeWalkRouter } from "../../src/maps/googleWalk.js";

/**
 * Contract v0.18.257 (owner decision 180): the pickup walk is Google Routes computeRoutes with travelMode WALK (no
 * routing preference: Google takes one only for DRIVE / TWO_WHEELER). The key goes only in the X-Goog-Api-Key header.
 * Any failure, the daily budget used up or no key = null (the route answers 503 walk_route_unavailable), never a guess.
 * L condition: the walk has its own daily count (google_walk_calls_daily), never the road-line share of googleBudget.ts.
 */
const KEY = ["AIza", "FAKE", "walk", "0123456789abcdefghij"].join("_");
const FROM = { lat: 59.3327, lng: 18.06 };
const TO = { lat: 59.33, lng: 18.06 };

type Seen = { url: string; init: RequestInit };
function fakeFetch(respond: () => Response | Promise<Response>, seen: Seen[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
}
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("GoogleWalkRouter (v0.18.257)", () => {
  it("asks computeRoutes with travelMode WALK, the key in the header and the walk field mask; reads polyline, metres, seconds", async () => {
    const seen: Seen[] = [];
    const router = new GoogleWalkRouter(KEY, { fetch: fakeFetch(() => ok({ routes: [{ duration: "262s", distanceMeters: 341, polyline: { encodedPolyline: "abc" } }] }), seen) });
    expect(await router.walk(FROM, TO)).toEqual({ polyline: "abc", distanceMeters: 341, durationSeconds: 262 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GOOGLE_ROUTES_URL);
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(KEY);
    expect(headers["x-goog-fieldmask"]).toBe(GOOGLE_WALK_FIELD_MASK);
    const body = JSON.parse(String(seen[0]!.init.body));
    expect(body.travelMode).toBe("WALK");
    expect(body.routingPreference).toBeUndefined();
    expect(body.origin.location.latLng).toEqual({ latitude: FROM.lat, longitude: FROM.lng });
    expect(body.destination.location.latLng).toEqual({ latitude: TO.lat, longitude: TO.lng });
  });

  it("no polyline, no route, an error status, a bad body or a network error = null; the key is never in a log", async () => {
    const lines: string[] = [];
    const log = { warn: (data: Record<string, unknown>, message: string) => void lines.push(JSON.stringify(data) + message), info: () => undefined };
    const answers: Array<() => Response | Promise<Response>> = [
      () => ok({ routes: [{ duration: "10s", distanceMeters: 5 }] }),
      () => ok({ routes: [] }),
      () => ok({}),
      () => new Response("nope", { status: 500 }),
      () => new Response("RESOURCE_EXHAUSTED", { status: 429 }),
      () => new Response("not json", { status: 200 }),
      () => Promise.reject(new TypeError("fetch failed")),
    ];
    for (const respond of answers) {
      const router = new GoogleWalkRouter(KEY, { fetch: fakeFetch(respond), log });
      expect(await router.walk(FROM, TO)).toBeNull();
    }
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("a 0 m route (proto3 leaves the 0 out) is 0 metres", async () => {
    const router = new GoogleWalkRouter(KEY, { fetch: fakeFetch(() => ok({ routes: [{ duration: "0s", polyline: { encodedPolyline: "a" } }] })) });
    expect(await router.walk(FROM, TO)).toEqual({ polyline: "a", distanceMeters: 0, durationSeconds: 0 });
  });

  it("the daily count: refused = null and Google is not called; never asked as a road line (the walk has its own count)", async () => {
    const budgets: unknown[] = [];
    const seen: Seen[] = [];
    let allow = false;
    const daily = { take: async (ask?: unknown) => (budgets.push(ask), allow) };
    const router = new GoogleWalkRouter(KEY, { daily, fetch: fakeFetch(() => ok({ routes: [{ duration: "5s", distanceMeters: 4, polyline: { encodedPolyline: "a" } }] }), seen) });
    expect(await router.walk(FROM, TO)).toBeNull();
    expect(seen).toHaveLength(0);
    allow = true;
    expect(await router.walk(FROM, TO)).not.toBeNull();
    expect(budgets).toHaveLength(2);
    expect(budgets.some((b) => (b as { kind?: string } | undefined)?.kind === "road_line")).toBe(false);
  });

  it("no key: no walk router", () => {
    expect(makeWalkRouter(undefined)).toBeNull();
    expect(makeWalkRouter("")).toBeNull();
    expect(makeWalkRouter(KEY)).toBeInstanceOf(GoogleWalkRouter);
  });
});
