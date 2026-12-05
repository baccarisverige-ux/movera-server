/**
 * v0.18.202 step 4b (contract.json#driverNoticeGroups.signedInElsewhere): a short, readable phone name from a session's
 * User-Agent for the "signed in on another phone" notice (at most 60 characters; never the raw user agent). Generic
 * HTTP clients (Dart/x (dart:io), okhttp, curl) say nothing about the phone: undefined.
 */
export const DEVICE_NAME_MAX = 60;
const BRANDS: [RegExp, string][] = [
  [/^SM-/i, "Samsung"], [/^GT-/i, "Samsung"], [/^Pixel/i, "Google"], [/^moto/i, "Motorola"], [/^(CPH|RMX)/i, "Oppo"],
  [/^(M2|2[0-9]{3})/, "Xiaomi"], [/^(ONEPLUS|[A-Z]{2}[0-9]{4}$)/i, "OnePlus"], [/^(VOG|ELS|ANA|LYA)-/i, "Huawei"],
];

export function deviceNameOf(userAgent: string | null | undefined): string | undefined {
  const ua = (userAgent ?? "").trim();
  if (!ua) return undefined;
  let name: string | undefined;
  if (/\biPhone\b/.test(ua)) name = "iPhone";
  else if (/\biPad\b/.test(ua)) name = "iPad";
  else {
    const m = /Android[^;)]*;\s*(?:[a-z]{2}[-_][A-Za-z]{2};\s*)?([^;)]+?)(?:\s+Build\/[^;)]*)?\s*[;)]/.exec(ua);
    if (m) {
      const model = m[1]!.trim();
      if (!model || model === "K" || /^U$/.test(model) || /^wv$/i.test(model)) name = "Android phone";
      else {
        const brand = BRANDS.find(([re]) => re.test(model))?.[1];
        name = brand && !model.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${model}` : model;
      }
    } else if (/\bAndroid\b/.test(ua)) name = "Android phone";
  }
  if (!name) return undefined;
  return name.length > DEVICE_NAME_MAX ? name.slice(0, DEVICE_NAME_MAX).trim() : name;
}
