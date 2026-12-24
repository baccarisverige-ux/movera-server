import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// L-TEST-PHONES-SHARED (Q91 b, with contracts 0.18.264): a Swedish 070 mobile or 08 Stockholm number written out in full in
// the server's code or tests is one of the reserved test ranges (+46701740605..0699, +46846500400..0449), so no test or
// example ever names a number a person could own. Kept on purpose: format and limit cases that are not a real number, and
// one sentence people read that waits for its own word (below).
const MOBILE = /(?:\+|00)4670\d{7}(?!\d)/g;
const STOCKHOLM = /(?:\+|00)468\d{7,8}(?!\d)/g;
const digits = (n: string) => n.replace(/^00/, "+");
const reserved = (n: string) => {
  const e = digits(n);
  if (/^\+4670174(06(0[5-9]|[1-9]\d))$/.test(e)) return true;
  return /^\+468465004[0-4]\d$/.test(e);
};
const KEEP: Record<string, string> = {
  "+46700000017": "prefix case 070 next to 072/073/076/079 (sms_sign_in), not one number",
  "+46700000000": "the lower limit of a range the parser refuses (extra_test_phones)",
  "+46709999999": "the upper limit of that range",
  "+46701234567": "the old example the Q93 test proves gone, and the swish message in src/riders/wallet.ts (words, its own question)",
};

// This file is left out: its second test names numbers outside the ranges on purpose, to prove the check refuses them.
const SELF = "test/phones/reserved_test_numbers.test.ts";
const files = execFileSync("git", ["ls-files", "src", "test"], { encoding: "utf8" }).split("\n").filter((f) => /\.(ts|js|json|sql)$/.test(f) && f !== SELF);

describe("L-TEST-PHONES-SHARED: written-out Swedish numbers are reserved test numbers", () => {
  it("no 070 or 08 number outside the reserved ranges in src and test, except the kept cases", () => {
    const found: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of [...text.matchAll(MOBILE), ...text.matchAll(STOCKHOLM)]) {
        if (!reserved(m[0]) && !(digits(m[0]) in KEEP)) found.push(`${file}: ${m[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("the check reads this file's own name, so it is really left out and nothing else", () => {
    expect(files).not.toContain(SELF);
    expect(files.length).toBeGreaterThan(100);
  });

  it("the reserved ranges are read right", () => {
    expect(["+46701740605", "+46701740699", "+46846500400", "+46846500449", "0046701740674"].every(reserved)).toBe(true);
    expect(["+46701740604", "+46701740600", "+46846500450", "+46812345678", "+46701112233"].every((n) => !reserved(n))).toBe(true);
  });
});
