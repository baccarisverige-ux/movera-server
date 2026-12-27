import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { checkDocument, type Zone } from "../../src/config/service.js";

/** contract.json#ownTurns.setting: a dispatch document is saved or published only with ownTurns missing or { on: true | false }. */
const sample = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")) as Record<string, unknown>;
const zone: Zone = { zoneId: String(sample["zoneId"]), name: "Z", country: String(sample["country"]), currency: "SEK", timeZone: String(sample["timeZone"]), kind: "city", open: true, center: { lat: 59.33, lng: 18.06 } };

describe("the zone switch of the own turns on save and publish", () => {
  it("missing, on or off is saved", () => {
    for (const extra of [{}, { ownTurns: { on: true } }, { ownTurns: { on: false } }]) expect(() => checkDocument("dispatch", zone, { ...sample, ...extra })).not.toThrow();
  });
  it.each([[true], [{}], [{ on: "yes" }], [{ on: true, url: "http://x" }], [null]])("ownTurns %j is refused", (value) => {
    expect(() => checkDocument("dispatch", zone, { ...sample, ownTurns: value })).toThrow(/ownTurns/);
  });
});
