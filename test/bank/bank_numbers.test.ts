import { describe, expect, it } from "vitest";
import { ibanAccount, swedishAccount } from "../../src/drivers/bankNumbers.js";

/** contract.json#driverBankDetails.checks: the same rules as the driver app's bank_account.dart. Made-up and textbook numbers. */
const reason = (run: () => unknown): string => {
  try {
    run();
    return "accepted";
  } catch (error) {
    return (error as { options: { reason: string } }).options.reason;
  }
};

describe("Swedish clearing and account", () => {
  it.each([["5491", "1234567", "SEB"], ["8327-9", "123 456 789-0", "Swedbank"], ["6789", "123456789", "Handelsbanken"], ["3300", "123456", "Nordea"], [" 5491 ", "1234567", "SEB"]])("%s %s = %s", (clearing, account, bank) => {
    const got = swedishAccount(clearing, account);
    expect(got).toEqual({ clearingNumber: clearing.replace(/\D/g, ""), accountNumber: account.replace(/\D/g, ""), bankName: bank, last4: account.replace(/\D/g, "").slice(-4) });
  });
  it.each(["12", "8327", "54911", "abc5491", "+5491", "54/91", "5491-", "1000", "9999", ""])("clearing %s: invalid_clearing", (clearing) => expect(reason(() => swedishAccount(clearing, "1234567"))).toBe("invalid_clearing"));
  it.each(["12345", "12345678901", "abc123456", "123.456", "123--456", "-123456", ""])("account %s: invalid_account", (account) => expect(reason(() => swedishAccount("5491", account))).toBe("invalid_account"));
});

describe("IBAN and BIC", () => {
  it("Swedish: the bank by its code; spaces and small letters are fine", () => {
    expect(ibanAccount("se45 5000 0000 0583 9825 7466", "ESSE SESS")).toEqual({ iban: "SE4550000000058398257466", bic: "ESSESESS", country: "SE", bankName: "SEB", last4: "7466" });
  });
  it("French: no bank name", () => {
    expect(ibanAccount("FR14 2004 1010 0505 0001 3M02 606", undefined)).toEqual({ iban: "FR1420041010050500013M02606", country: "FR", last4: "2606" });
  });
  it.each([["a wrong check digit", "SE46 5000 0000 0583 9825 7466"], ["too short", "SE45 5000 0000 0583 9825"], ["a French one of a wrong length", "FR14 2004 1010 0505 0001 3M02 60"], ["no IBAN", "hello"], ["empty", ""]])("%s: invalid_iban", (_what, iban) => expect(reason(() => ibanAccount(iban, undefined))).toBe("invalid_iban"));
  it("another country: iban_country_not_supported", () => expect(reason(() => ibanAccount("DE89 3704 0044 0532 0130 00", undefined))).toBe("iban_country_not_supported"));
  it.each(["ESSE", "ESSESESSXX", "1SSESESS"])("BIC %s: invalid_bic", (bic) => expect(reason(() => ibanAccount("SE4550000000058398257466", bic))).toBe("invalid_bic"));
});
