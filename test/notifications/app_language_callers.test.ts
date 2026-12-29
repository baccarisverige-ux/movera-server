import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * One language rule for every text to a rider or a driver (contract.json#noticeLanguage): who reads the account's
 * language out of the database for a text of its own misses the language the app shows. These files may, and why:
 */
const OWN_RULE: Record<string, string> = {
  "admin/routes.ts": "the admin's own language",
  "areas/routes.ts": "area names on the driver's screen",
  "auth/accountChange.ts": "the message to the old number or e-mail",
  "dispatch/tools.ts": "events on the driver's screen",
  "drivers/bankDetails.ts": "the message to the old number or e-mail when a bank save is refused (the owner's open question on old contacts)",
  "drivers/presence.ts": "zone names on the driver's screen",
  "drivers/service.ts": "zone and area names on the driver's screen",
  "finance/invoiceRoutes.ts": "the invoice: the language asked for",
  "maps/routes.ts": "addresses: the phone's language",
  "promotions/active.ts": "promotions on the rider's screen",
  "support/context/persons.ts": "the person's account language shown to staff beside a support ticket (ticketContext, v0.18.306); no text is sent to the person",
};
const SRC = join(import.meta.dirname, "../../src");
/** The column alone, in a query or in SQL. */
const READS = /\.(select|returning)\([^)]*"(\w+\.)?language"|\b(SELECT|RETURNING)\b.*(?<!app_language, )\bd\.language\b/;
/** The rule asked with a row's language. */
const ASKS = /(pickNoticeLanguage|ownLanguage)\(\w+\??\.language\b|language: \w+\??\.language\b.*\}, |noticeLanguage\(.*language: \w+\??\.language\b/;
const code = (file: string) => readFileSync(join(SRC, file), "utf8").split("\n").filter((line) => !/^\s*(\*|\/\/)/.test(line));

it("every other file takes the language from the one rule", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).sort();
  expect(files.length).toBeGreaterThan(300);
  expect(files.filter((f) => code(f).some((line) => READS.test(line)))).toEqual(Object.keys(OWN_RULE).sort());
  const asking = files.filter((f) => code(f).some((line) => ASKS.test(line)));
  expect(asking.length).toBeGreaterThan(8);
  expect(asking.filter((f) => !code(f).some((line) => line.includes("TEXT_LANGUAGE") || line.includes("coalesce(d.app_language, d.language)")))).toEqual([]);
});
