import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { NearbyLimits } from "../../src/riders/nearbyRoads/limits.js";
import { MAP_CARS_DEFAULTS } from "../../src/riders/nearbyRoads/settings.js";
import { httpTransport } from "../../tools/loadtest/transport.mjs";

/**
 * Why the load run of 2026-12-25 got 429 on GET /rider/nearby-vehicles: every phone came from 127.0.0.1, so all riders
 * shared the limit of ONE address. Each phone now has its own, and the verdict accepts no 429 at all.
 */
describe("every load phone has its own address", () => {
  const at = new Date("2026-12-25T15:00:00Z");
  const refused = (calls: number, session: (i: number) => string, address: (i: number) => string) => {
    const limits = new NearbyLimits();
    let n = 0;
    for (let i = 0; i < calls; i++) {
      try {
        limits.takeCall(session(i), address(i), MAP_CARS_DEFAULTS, at);
      } catch {
        n++;
      }
    }
    return n;
  };
  it("the server reads the phone's own address behind one trusted proxy, as in production", async () => {
    // the rule of src/app.ts trustProxy with TRUST_PROXY_HOPS=1
    const app = Fastify({ trustProxy: (_address: string, hop: number) => hop < 1 });
    app.get("/api/v1/ip", async (request) => ({ ip: request.ip }));
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const port = (app.server.address() as { port: number }).port;
      const ask = async (address?: string) => (await httpTransport(port, {}, address ? { address } : {}).request("GET", "/ip", undefined, null)).json;
      expect(await ask("10.0.0.7")).toEqual({ ip: "10.0.0.7" });
      expect(await ask("10.0.0.8")).toEqual({ ip: "10.0.0.8" });
      expect(await ask()).toEqual({ ip: "127.0.0.1" });
    } finally {
      await app.close();
    }
  });
  it("one address for all riders is refused although no rider is near the limit of one session; own addresses are not", () => {
    // 70 riders on Choose ride, 12 calls a minute each (every 5 s): 840 calls, over 600 for one address, under 30 a session.
    const rider = (i: number) => `r${i % 70}`;
    expect(refused(840, rider, () => "127.0.0.1")).toBe(840 - MAP_CARS_DEFAULTS.perAddressPerMinute);
    expect(refused(840, rider, rider)).toBe(0);
  });
  it("a phone over its own limit is still refused, so a real fault stays visible", () => {
    expect(refused(31, () => "r1", () => "10.0.0.1")).toBe(1);
  });
});
