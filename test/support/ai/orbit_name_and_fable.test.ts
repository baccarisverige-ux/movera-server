import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { bodyOf, costOf, mostItCosts, MODELS } from "../../../src/support/ai/client.js";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { AI_NAME } from "../../../src/support/ai/words.js";
import { fakeOsrm, Sim, type Admin } from "../../e2e/harness.js";

/**
 * Orbit repair 2026-12-29 (Rules plan/reports/ORBIT-FABLE-CHECK-2026-12-29.md A1 and A2; plan/AI-OWNER-CHOICES-2026-12-26.md):
 * a. the AI's name is Orbit (owner 2026-12-29), the same as the contract copy says; the AI is told this name.
 * h. Orbit runs on the Fable model (owner 2026-12-29): a Super admin can choose it. Its id and price were read on the
 *    provider's own page on the day of the build (platform.claude.com/docs/en/about-claude/pricing and
 *    .../models/overview, read 2026-12-29): claude-fable-5-2, $8 per million input tokens, $40 per million output
 *    tokens = 8 and 40 millionths of a dollar per token. Every call is booked at its highest price first, so the price
 *    sets the day and month limits.
 */
const contract = JSON.parse(readFileSync(new URL("../../../contracts/contract.json", import.meta.url), "utf8")) as { supportDesk: { aiFirst: { words: { name: string } } } };
const REQUEST = { person: "rider" as const, language: "en" as const, topic: "help", facts: [], lines: [{ from: "person" as const, text: "Hello" }] };

describe("a. the name is Orbit", () => {
  it("the server writes Orbit, as the contract copy says", () => {
    expect(AI_NAME).toBe("Orbit");
    expect(contract.supportDesk.aiFirst.words.name).toBe(AI_NAME);
  });
  it("the AI is told that it is Orbit, and never the old name", () => {
    const rules = bodyOf(REQUEST, "claude-fable-5-2").system[0]!.text;
    expect(rules.startsWith('You are "Orbit".')).toBe(true);
    expect(rules).not.toContain("Movera AI assistant");
  });
});

describe("h. the Fable model can be chosen, with its price of 2026-12-29", () => {
  it("is in the list with 8 and 40 millionths of a dollar per token", () => {
    expect(MODELS["claude-fable-5-2"]).toEqual({ input: 8, output: 40 });
    expect(costOf("claude-fable-5-2", { input: 1_000_000, output: 1_000_000 })).toBe(48_000_000);
    // The most one call can cost, booked before it is made: 40,000 input and 3,000 output tokens.
    expect(mostItCosts("claude-fable-5-2")).toBe(40_000 * 8 + 3_000 * 40);
  });
  it("the three models that were there stay (whether they stay is the owner's choice, not this job's)", () => {
    expect(Object.keys(MODELS)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2"]);
  });

  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let owner: Admin;
  beforeAll(async () => {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url });
    owner = await sim.owner();
  });
  afterAll(async () => {
    setSupportAi(null);
    await sim.stop();
    await osrm.close();
  });
  it("a Super admin saves it (before: 400 Unknown model); the admin page lists it; nothing is switched on", async () => {
    const now = (await owner.get("/admin/support/ai")).body;
    expect(now["models"]).toContain("claude-fable-5-2");
    const res = await owner.put("/admin/support/ai", { expectedRev: now["rev"], countries: now["countries"], model: "claude-fable-5-2", limits: now["limits"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ model: "claude-fable-5-2", countries: { SE: false, FR: false, TN: false } });
  });
});
