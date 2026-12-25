import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dailyCardOf } from "../../src/payments/cardDebtRetry.js";
import { writeOffReason } from "../../src/payments/cardDebtWriteOff.js";

/** The pure rules, case by case: the same cases as the shared contract v0.18.316 (see the fixture's note). */
type Case = { id: string } & Record<string, unknown>;
const fx = JSON.parse(readFileSync(new URL("../fixtures/card_debt_new_card.json", import.meta.url), "utf8")) as { newCard: Case[]; erasedWriteOff: Case[] };
const d = (v: unknown) => (typeof v === "string" ? new Date(v) : null);

describe("the card of the one daily try", () => {
  for (const x of fx.newCard) it(x.id, () => expect(dailyCardOf(x as never)).toBe(x["expect"]));
});
describe("an erased rider's debt of an Apple Pay / Google Pay ride", () => {
  for (const x of fx.erasedWriteOff) it(x.id, () => expect(writeOffReason({ ...x, erasedAt: d(x["erasedAt"]), lastTryAt: d(x["lastTryAt"]), createdAt: d(x["createdAt"]), now: d(x["now"]) } as never)).toBe((x["expect"] as { reason: string | null }).reason));
});
