import { badRequest } from "../http/errors.js";

/**
 * contract.json#driverBankDetails.checks (v0.18.281): the checks of a typed bank before anything is stored, by the same
 * rules and the same tables as the driver app (movera-driver-app lib/core/money/bank_account.dart). A refusal names the
 * reason, never the value.
 */
const CLEARING: ReadonlyArray<readonly [from: number, to: number, bank: string]> = [
  [1100, 1199, "Nordea"], [1200, 1399, "Danske Bank"], [1400, 2099, "Nordea"], [2300, 2399, "Ålandsbanken"], [2400, 2499, "Danske Bank"],
  [3000, 3399, "Nordea"], [3400, 3409, "Länsförsäkringar Bank"], [3410, 4999, "Nordea"], [5000, 5999, "SEB"], [6000, 6999, "Handelsbanken"],
  [7000, 8999, "Swedbank"], [9020, 9029, "Länsförsäkringar Bank"], [9060, 9069, "Länsförsäkringar Bank"], [9120, 9124, "SEB"], [9130, 9149, "SEB"],
  [9150, 9169, "Skandiabanken"], [9180, 9189, "Danske Bank"], [9190, 9199, "DNB"], [9250, 9259, "SBAB"], [9270, 9279, "ICA Banken"],
  [9280, 9289, "Resurs Bank"], [9400, 9449, "Forex Bank"], [9500, 9549, "Nordea"], [9550, 9569, "Avanza Bank"], [9570, 9579, "Sparbanken Syd"],
  [9660, 9669, "Svea Bank"], [9670, 9679, "JAK Medlemsbank"], [9960, 9969, "Nordea"],
];
/** The 3-digit bank code inside a Swedish IBAN. */
const IBAN_BANKS: Readonly<Record<string, string>> = { "120": "Danske Bank", "300": "Nordea", "500": "SEB", "600": "Handelsbanken", "800": "Swedbank", "902": "Länsförsäkringar Bank", "915": "Skandiabanken", "927": "ICA Banken", "950": "Nordea", "955": "Avanza Bank" };
/** contract defaults.countries, with the length of an IBAN of that country. */
const IBAN_LENGTH: Readonly<Record<string, number>> = { SE: 24, FR: 27 };

/** Digits in groups split by spaces or single hyphens, else null. */
const digitsOf = (value: string): string | null => (/^\d+(?:\s*-\s*\d+|\s+\d+)*$/.test(value.trim()) ? value.replace(/\D/g, "") : null);
const compact = (value: string) => value.replace(/\s/g, "").toUpperCase();

export type SwedishAccount = { clearingNumber: string; accountNumber: string; bankName: string; last4: string };
/** Swedbank's clearing numbers that start with 8 have five digits, every other has four; an account number has 6 to 10. */
export function swedishAccount(clearing: string, account: string): SwedishAccount {
  const clearingNumber = digitsOf(clearing);
  const bank = clearingNumber !== null && clearingNumber.length === (clearingNumber.startsWith("8") ? 5 : 4) ? CLEARING.find(([from, to]) => Number(clearingNumber.slice(0, 4)) >= from && Number(clearingNumber.slice(0, 4)) <= to) : undefined;
  if (clearingNumber === null || bank === undefined) throw badRequest("The clearing number is not valid.", "invalid_clearing");
  const accountNumber = digitsOf(account);
  if (accountNumber === null || accountNumber.length < 6 || accountNumber.length > 10) throw badRequest("The account number is not valid.", "invalid_account");
  return { clearingNumber, accountNumber, bankName: bank[2], last4: accountNumber.slice(-4) };
}

/** ISO 13616: the first four characters go last, letters count 10 to 35, and the number mod 97 is 1. */
function checkDigitsOk(iban: string): boolean {
  let rest = 0;
  for (const c of iban.slice(4) + iban.slice(0, 4)) {
    const n = /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55;
    rest = (n >= 10 ? rest * 100 + n : rest * 10 + n) % 97;
  }
  return rest === 1;
}

export type IbanAccount = { iban: string; bic?: string; country: string; bankName?: string; last4: string };
export function ibanAccount(value: string, bicValue: string | undefined): IbanAccount {
  const iban = compact(value);
  const country = iban.slice(0, 2);
  const length = IBAN_LENGTH[country];
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) || (length !== undefined && iban.length !== length) || !checkDigitsOk(iban)) throw badRequest("The IBAN is not valid.", "invalid_iban");
  if (length === undefined) throw badRequest("An IBAN of this country cannot be saved.", "iban_country_not_supported");
  const bic = bicValue === undefined ? undefined : compact(bicValue);
  if (bic !== undefined && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) throw badRequest("The BIC is not valid.", "invalid_bic");
  const bankName = country === "SE" ? IBAN_BANKS[iban.slice(4, 7)] : undefined;
  return { iban, ...(bic ? { bic } : {}), country, ...(bankName ? { bankName } : {}), last4: iban.slice(-4) };
}
