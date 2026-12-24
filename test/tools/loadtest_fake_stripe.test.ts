import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The card round's fake Stripe (tools/loadtest/fakeStripe.mjs): it must never run next to a real key, and it must keep
 * the Stripe rules the end checks rely on (one capture per intent, never above the hold, the same key = the same answer).
 * Each case runs in a child node with the fake loaded the way the load server loads it (--import).
 */
const FAKE = resolve("tools/loadtest/fakeStripe.mjs");
const run = (code: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["--import", FAKE, "--input-type=module", "-e", code], { env: { PATH: process.env["PATH"] ?? "", ...env }, encoding: "utf8", timeout: 20_000 });
const POST = `const post = (p, form, key) => fetch("https://api.stripe.com/v1/" + p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(key ? { "idempotency-key": key } : {}) }, body: new URLSearchParams(form).toString() }).then(async (r) => ({ status: r.status, body: await r.json() }));`;

describe("load test fake Stripe", () => {
  it("refuses to start when any Stripe value is already set", () => {
    for (const k of ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET"]) {
      const r = run("console.log('started')", { [k]: "anything" });
      expect(r.status, k).not.toBe(0);
      expect(r.stdout).not.toContain("started");
      expect(r.stderr).toContain(`${k} is already set`);
    }
  });

  it("sets only dummy test-mode values", () => {
    const r = run("console.log(JSON.stringify([process.env.STRIPE_SECRET_KEY, process.env.STRIPE_PUBLISHABLE_KEY]))");
    expect(r.status, r.stderr).toBe(0);
    const [sk = "", pk = ""] = JSON.parse(r.stdout) as string[];
    expect(sk.startsWith(["sk", "test", "loadtestfake"].join("_"))).toBe(true);
    expect(pk.startsWith(["pk", "test", "loadtestfake"].join("_"))).toBe(true);
  });

  it("captures a hold once, never above it, never after a cancel; a repeated key gets the first answer", () => {
    const r = run(`${POST}
      const hold = (await post("payment_intents", { amount: "10000", currency: "sek", capture_method: "manual", "metadata[tripId]": "t1" })).body;
      const above = await post("payment_intents/" + hold.id + "/capture", { amount_to_capture: "10001" });
      const first = await post("payment_intents/" + hold.id + "/capture", { amount_to_capture: "9000" }, "cap-1");
      const replay = await post("payment_intents/" + hold.id + "/capture", { amount_to_capture: "9000" }, "cap-1");
      const second = await post("payment_intents/" + hold.id + "/capture", { amount_to_capture: "9000" }, "cap-2");
      const cancelAfter = await post("payment_intents/" + hold.id + "/cancel", {});
      const other = (await post("payment_intents", { amount: "5000", currency: "sek", capture_method: "manual" })).body;
      await post("payment_intents/" + other.id + "/cancel", {});
      const afterCancel = await post("payment_intents/" + other.id + "/capture", {});
      console.log(JSON.stringify({ hold: hold.status, above: above.status, first: [first.status, first.body.amount_received], replay: [replay.status, replay.body.amount_received], second: second.status, cancelAfter: cancelAfter.status, afterCancel: afterCancel.status }));`);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hold: "requires_capture", above: 400, first: [200, 9000], replay: [200, 9000], second: 400, cancelAfter: 400, afterCancel: 400 });
  });

  it("answers only api.stripe.com; a call it does not know is an error, not a success", () => {
    const r = run(`${POST} const x = await post("issuing/cards", {}); console.log(x.status);`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("400");
  });
});
