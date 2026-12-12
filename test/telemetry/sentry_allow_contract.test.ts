import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { ALLOWED_MESSAGES } from "../../src/telemetry/sentryAllow.js";

/**
 * contract.json#sentry.allow.messages is the one list of fixed messages that may reach Sentry; src/telemetry/sentryAllow.ts
 * ALLOWED_MESSAGES is the server relay's copy of it. A text the contract adds (e.g. v0.18.221 sentryTest.netErrors.held)
 * but the copy lacks shows in the admin's Sentry relay as "[message removed]". The two lists must stay equal, in order.
 */
describe("sentry allow list = the contract's", () => {
  it("ALLOWED_MESSAGES equals contract.json#sentry.allow.messages (same texts, same order, no extra)", () => {
    const doc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/contract.json`, "utf8")) as { sentry: { allow: { messages: string[] } } };
    expect([...ALLOWED_MESSAGES]).toEqual(doc.sentry.allow.messages);
  });
});
