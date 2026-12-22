import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanBinding } from "../../src/identity/appProof.js";

/**
 * Job 33: the ONE shared example of what a phone signs, for the server and the driver app. The expected values were computed
 * once with python and openssl, not with this code. Never change them to make a test green: the app has the same ones.
 */
const EXAMPLE = {
  sessionId: "idv_01KD2N6J00ABCDEFGHJKMNPQRS00112233445566778899aabbccddeeff",
  pictures: ["ffd8ffe000ffd9", "ffd8ffe0aabbccffd9"],
  hex: "993825314c909e4852ba79f9291603fdf938ca784894f562dfd265fa2beac991",
  base64: "mTglMUyQnkhSunn5KRYD/fk4ynhIlPVi39Jl+ivqyZE=",
  base64url: "mTglMUyQnkhSunn5KRYD_fk4ynhIlPVi39Jl-ivqyZE",
};

describe("the shared example of the signed 32 bytes", () => {
  it("the server computes the same 32 bytes, also in both base64 forms", () => {
    expect(EXAMPLE.sessionId).toHaveLength(62);
    const bytes = scanBinding(EXAMPLE.sessionId, EXAMPLE.pictures.map((hex, i) => ({ step: i === 0 ? "front" : "left", bytes: Buffer.from(hex, "hex") })));
    expect(bytes).toHaveLength(32);
    expect(bytes.toString("hex")).toBe(EXAMPLE.hex);
    expect(bytes.toString("base64")).toBe(EXAMPLE.base64);
    expect(bytes.toString("base64url")).toBe(EXAMPLE.base64url);
  });

  it("the page for the app builder shows the same values", () => {
    const page = readFileSync(new URL("../../docs/contract-notes/identity-check.md", import.meta.url), "utf8");
    for (const value of [EXAMPLE.sessionId, ...EXAMPLE.pictures, EXAMPLE.hex, EXAMPLE.base64, EXAMPLE.base64url]) expect(page).toContain(`\`${value}\``);
  });
});
