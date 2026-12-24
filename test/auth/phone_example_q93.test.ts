import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q93 (leading, 2026-12-23): the invalid_phone message gives +46701740674 as its example; the rest of the words stay.
const NEW = "Send the phone number in international form, e.g. +46701740674.";
const PLACES: Record<string, number> = { "src/auth/accountChange.ts": 1, "src/auth/service.ts": 3, "src/auth/waitlist.ts": 1, "src/drivers/invitations.ts": 1 };

describe("Q93: the example number in the invalid_phone messages", () => {
  it.each(Object.entries(PLACES))("%s gives the new example in each invalid_phone message", (file, count) => {
    const text = readFileSync(file, "utf8");
    expect(text.split(NEW).length - 1).toBe(count);
    expect(text).not.toContain("e.g. +46701234567");
  });
});
