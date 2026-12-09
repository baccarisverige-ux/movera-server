import type { Executor } from "../db/db.js";
import { contract } from "../contract/contract.js";
import { ONBOARDING, type DocumentScope } from "./onboardingRules.js";
import { loadCatalog, withComputedRules } from "./categoryRules.js";

/**
 * Contract v0.18.0 §27 (contract.json#driverOnboarding.settings, owner decisions of 2026-10-29, items 10 and 11 and
 * the note check): the admin's Drivers › Onboarding and Vehicles › Rules settings, one `onboarding` config document
 * per country (stored under standard-<CC> like every country document). Nothing published = the contract defaults,
 * which are the admin's own defaults (Sweden base year 2015, France 2016, Tunisia closed with no documents).
 */

export type Fuel = "petrol" | "diesel" | "hybrid" | "electric";
export type CategoryRule = {
  category: string; on: boolean; minYear: number; minSeats: number; fuels: Fuel[];
  /** v0.18.206 (categoryRulesAny.moreRules): optional; missing = no limit; used only while vehicles.moreRulesOn is true. */
  maxAgeYears?: number; minDoors?: number; bodyTypes?: string[]; requiredFeatures?: string[];
};
export type LocalText = { sv: string; fr: string; en: string };
/** v0.18.0 (owner item 14): a document type the admin made for one country. */
export type CustomType = { id?: string; draftKey?: string; owner: "driver" | "fleet" | "vehicle"; kind: "file" | "admin_check"; expires: boolean; name: LocalText; help: LocalText };
export type OnboardingSettings = {
  version: number;
  publishedAt?: string;
  country: string;
  documents: { driver: string[]; fleet: string[]; vehicle: string[] };
  expiringTypes: string[];
  steps: Array<{ id: string; on: boolean; days: number }>;
  signUpReminders: { on: boolean; everyDays: number; stuckAfterDays: number };
  expiry: { warnDays: number[]; blockAtExpiry: boolean };
  vehicles: {
    categories: CategoryRule[]; warnDays: number; autoHold: boolean; photosNeeded: boolean;
    /** v0.18.164 (vehicleRules.maxAge, owner 2026-11-25 FR "Moins de 6 ans"): oldest car in years, rolling; missing = no age rule. */
    maxAgeYears?: number;
    /** v0.18.164: hybrid and electric cars are exempt from maxAgeYears; missing = false. */
    hybridElectricExempt?: boolean;
    /** v0.18.206 (categoryRulesAny.moreRules.switch): the four extra row fields are checked only while true; missing = false (ships OFF). */
    moreRulesOn?: boolean;
  };
  customTypes?: CustomType[];
  texts?: Record<string, { name?: LocalText; help?: LocalText }>;
  /** v0.18.3 (R8): the upload guide per type, written by the admin. */
  guides?: Record<string, DocumentGuide>;
  /** v0.18.3 (R9): months a type is valid from its issue date. */
  validMonths?: Record<string, number>;
  /** G30 v0.18.76 (owner Q6, contract.json#emailVerified.approvalSetting): a never-active driver needs a verified e-mail before approval; missing = false. */
  emailVerifiedForApproval?: boolean;
  /** v0.18.159 (contract.json#fleetNeedsCar.setting, owner 2026-11-24): a fleet needs at least 1 car before approval; missing = true. */
  fleetNeedsCarForApproval?: boolean;
  /** v0.18.166 (contract.json#signupV2.signUpFields): which sign-up fields are shown / required; missing = the contract defaults. */
  signUpFields?: Partial<Record<SignUpField, FieldSwitch>>;
  /** v0.18.166 (signupV2.twoSided): document types photographed recto + verso; missing = the contract defaults. */
  twoSidedTypes?: string[];
};
export type SignUpField = "dateOfBirth" | "personalNumber" | "taxiLicenseNumber" | "language" | "address";
export type FieldSwitch = { on: boolean; required: boolean };
type SignupV2 = { signUpFields: { fields: SignUpField[]; defaults: Record<string, Record<SignUpField, FieldSwitch>> }; twoSided: { defaults: Record<string, string[]> } };
export const SIGNUP_V2 = (contract as unknown as { signupV2: SignupV2 }).signupV2;
const NO_FIELD: FieldSwitch = { on: false, required: false };

/** v0.18.166: a country's sign-up fields, the admin's switches over the contract defaults (unknown country: date of birth + language). */
export function signUpFieldsOf(settings: OnboardingSettings): Record<SignUpField, FieldSwitch> {
  const base = SIGNUP_V2.signUpFields.defaults[settings.country] ?? { dateOfBirth: { on: true, required: true }, personalNumber: NO_FIELD, taxiLicenseNumber: NO_FIELD, language: { on: true, required: true }, address: { on: true, required: true } };
  const out = {} as Record<SignUpField, FieldSwitch>;
  for (const f of SIGNUP_V2.signUpFields.fields) out[f] = settings.signUpFields?.[f] ?? base[f] ?? NO_FIELD;
  return out;
}

/** v0.18.166: the document types taken recto + verso in a country. */
export function twoSidedTypesOf(settings: OnboardingSettings): string[] {
  return settings.twoSidedTypes ?? SIGNUP_V2.twoSided.defaults[settings.country] ?? [];
}
export type DocumentGuide = { checklist?: LocalText[]; tips?: LocalText[] };

type SettingsContract = {
  defaults: Record<string, Omit<OnboardingSettings, "version" | "country" | "publishedAt">>;
  stepIds: string[];
  fuels: Fuel[];
  photoTypes: string[];
  limits: Record<"stepDays" | "remindEveryDays" | "stuckAfterDays" | "warnDays" | "vehicleWarnDays" | "minYear" | "minSeats" | "validMonths" | "maxAgeYears" | "minDoors", [number, number]>;
};

export const SETTINGS = (contract as unknown as { driverOnboarding: { settings: SettingsContract } }).driverOnboarding.settings;
export const PHOTO_TYPES: readonly string[] = SETTINGS.photoTypes;

const EMPTY = { driver: [], fleet: [], vehicle: [] };

/** The contract defaults of a country (version 0). A country the contract does not know has no documents. */
export function defaultSettings(country: string): OnboardingSettings {
  const base = SETTINGS.defaults[country] ?? { ...structuredClone(SETTINGS.defaults["SE"]!), documents: EMPTY, expiringTypes: [] };
  return { version: 0, country, ...structuredClone(base) };
}

/**
 * The live settings of a country: the published onboarding document, else the defaults. v0.18.206
 * (categoryRulesAny.computeOnRead): the car rules are one row per catalog category that is not archived.
 */
export async function onboardingSettings(ex: Executor, country: string | null | undefined): Promise<OnboardingSettings> {
  if (!country) return settingsFrom(country, undefined);
  const row = await ex.selectFrom("config_live").select("document").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  return withComputedRules(settingsFrom(country, row?.document as OnboardingSettings | undefined), await loadCatalog(ex));
}

/** onboardingSettings from the country's published document already read (undefined: none published). */
export function settingsFrom(country: string | null | undefined, live: OnboardingSettings | undefined): OnboardingSettings {
  if (!country) return { ...defaultSettings("--"), documents: { ...EMPTY }, expiringTypes: [] };
  return live ?? defaultSettings(country);
}

/** S05 A4: every country's published onboarding document, keyed by country, in one query. */
export async function publishedOnboarding(ex: Executor): Promise<Map<string, OnboardingSettings>> {
  const rows = await ex.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", "onboarding").where("zone_id", "like", "standard-%").execute();
  return new Map(rows.map((r) => [r.zone_id.slice("standard-".length), r.document as OnboardingSettings]));
}

/** S05 A4: the largest expiry warning (people or cars) of any country's settings, published or default, in days. */
export function largestWarnDays(published: Iterable<OnboardingSettings>): number {
  const all = [...Object.keys(SETTINGS.defaults).map((c) => defaultSettings(c)), defaultSettings("--"), ...published];
  return Math.max(0, ...all.flatMap((s) => [...(s.expiry?.warnDays ?? []), s.vehicles?.warnDays ?? 0]));
}

/** S06 F9: onboardingSettings of many countries in one query, keyed by country ("" for none). */
export async function onboardingSettingsOf(ex: Executor, countries: Array<string | null | undefined>): Promise<Map<string, OnboardingSettings>> {
  const wanted = [...new Set(countries.map((c) => c ?? ""))];
  const named = wanted.filter((c) => c !== "");
  const rows = named.length ? await ex.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", "onboarding").where("zone_id", "in", named.map((c) => `standard-${c}`)).execute() : [];
  const live = new Map(rows.map((r) => [r.zone_id, r.document as OnboardingSettings]));
  const out = new Map<string, OnboardingSettings>();
  const catalog = await loadCatalog(ex);
  for (const c of wanted) out.set(c, c === "" ? settingsFrom(c, undefined) : withComputedRules(settingsFrom(c, live.get(`standard-${c}`)), catalog));
  return out;
}

/** The required documents of a scope; a car also needs the four photos while photosNeeded is on (item 11). */
export function requiredOf(settings: OnboardingSettings, scope: DocumentScope): string[] {
  const list = settings.documents[scope] ?? [];
  return scope === "vehicle" && settings.vehicles.photosNeeded ? [...list, ...PHOTO_TYPES.filter((t) => !list.includes(t))] : [...list];
}

export async function liveRequiredDocuments(ex: Executor, country: string | null | undefined, scope: DocumentScope): Promise<string[]> {
  if (!country) return [];
  return requiredOf(await onboardingSettings(ex, country), scope);
}

/** Whole days until `expiresAt`, rounded up; 0 once it has passed. */
export function daysLeft(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 86_400_000));
}

/* ---------------------------------------------------------------- document types (owner item 14) */

export type TypeInfo = { owner: "driver" | "fleet" | "vehicle"; kind: "file" | "acceptance" | "admin_check"; expires: boolean; custom: boolean; name: LocalText; help?: LocalText; guide?: DocumentGuide; validMonths?: number };

/** v0.18.3 (R8, R9): the admin's guide and valid months of a type in the country, when set. */
const extrasOf = (settings: OnboardingSettings, type: string) => ({
  ...(settings.guides?.[type] ? { guide: settings.guides[type] } : {}),
  ...(settings.validMonths?.[type] !== undefined ? { validMonths: settings.validMonths[type] } : {}),
});

/** A type as the country shows it: a contract type with the admin's texts, or one of the admin's own; undefined = unknown here. */
export function typeInfo(settings: OnboardingSettings, type: string): TypeInfo | undefined {
  const custom = settings.customTypes?.find((c) => c.id === type);
  if (custom) return { owner: custom.owner, kind: custom.kind, expires: custom.expires, custom: true, name: custom.name, help: custom.help, ...extrasOf(settings, type) };
  const base = ONBOARDING.documents.types[type];
  if (base === undefined) return undefined;
  const text = settings.texts?.[type];
  const owner = base.owner === "vehicle" ? "vehicle" : settings.documents.fleet.includes(type) && !settings.documents.driver.includes(type) ? "fleet" : "driver";
  // v0.18.3 (R5, documents.namesByCountry): the admin's name for the country, else the country's, else the contract's.
  const name = text?.name ?? base.nameByCountry?.[settings.country] ?? base.name;
  return { owner, kind: base.kind, expires: settings.expiringTypes.includes(type), custom: false, name: name as LocalText, ...(text?.help ? { help: text.help } : {}), ...extrasOf(settings, type) };
}

/** The owner kind a document of `type` is stored under (a fleet's company papers belong to the owner's account). */
export const ownerKindOf = (info: TypeInfo): "driver" | "vehicle" => (info.owner === "vehicle" ? "vehicle" : "driver");

/** Every type in the country's lists, for the driver app (documentTypes). */
export function documentTypes(settings: OnboardingSettings): Record<string, TypeInfo> {
  const out: Record<string, TypeInfo> = {};
  for (const scope of ["driver", "fleet", "vehicle"] as const) for (const type of requiredOf(settings, scope)) {
    const info = typeInfo(settings, type);
    if (info) out[type] = info;
  }
  return out;
}

const DRAFT = "draft:";

/**
 * Before a draft is saved: new custom types get their id (custom_ + 10 letters or digits), "draft:<key>" in the lists
 * become that id, and expiringTypes follows each custom type's expires. `known` = the ids the country already has.
 */
export function prepareSettings(document: OnboardingSettings, known: Set<string>, random: () => string): OnboardingSettings {
  const d = structuredClone(document);
  const keys = new Map<string, string>();
  for (const custom of d.customTypes ?? []) {
    if (custom.id === undefined) {
      custom.id = `custom_${random()}`;
      if (custom.draftKey !== undefined) keys.set(`${DRAFT}${custom.draftKey}`, custom.id);
    } else if (!known.has(custom.id)) throw new Error(`customTypes: ${custom.id} is not a type of this country`);
    delete custom.draftKey;
  }
  const swap = (list: string[]) => list.map((t) => keys.get(t) ?? t);
  d.documents = { driver: swap(d.documents.driver), fleet: swap(d.documents.fleet), vehicle: swap(d.documents.vehicle) };
  let expiring = swap(d.expiringTypes);
  for (const custom of d.customTypes ?? []) {
    expiring = expiring.filter((t) => t !== custom.id);
    if (custom.expires) expiring.push(custom.id!);
  }
  d.expiringTypes = expiring;
  return d;
}

/* ---------------------------------------------------------------- checks of a document the admin saves */

const within = (value: unknown, [min, max]: [number, number]) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** contract.json#driverOnboarding.settings.rules: what the schema cannot say. Empty = fine. */
export function settingsProblems(document: unknown): string[] {
  const d = document as OnboardingSettings;
  const problems: string[] = [];
  const types = ONBOARDING.documents.types;
  const customs = d.customTypes ?? [];
  const ids = new Set<string>();
  for (const c of customs) {
    if (c.id === undefined || !/^custom_[a-z0-9]{10}$/.test(c.id)) problems.push("customTypes: every type needs a server id");
    else if (ids.has(c.id)) problems.push(`customTypes: ${c.id} twice`);
    else ids.add(c.id);
  }
  for (const key of Object.keys(d.texts ?? {})) if (types[key] === undefined) problems.push(`texts: ${key} is not a contract type`);
  // v0.18.164 (documents.ownerFleet): a company paper has owner fleet; person and company lists accept driver or fleet, exactly as before.
  const personOwner = (o: string) => (o === "vehicle" ? "vehicle" : "driver");
  for (const [scope, owner] of [["driver", "driver"], ["fleet", "driver"], ["vehicle", "vehicle"]] as const) {
    for (const type of d.documents[scope]) {
      const custom = customs.find((c) => c.id === type);
      if (custom) {
        if (custom.owner !== scope) problems.push(`documents.${scope}: ${type} is a ${custom.owner} document`);
      } else if (types[type] === undefined) problems.push(`documents.${scope}: unknown type ${type}`);
      else if (personOwner(types[type]!.owner) !== owner) problems.push(`documents.${scope}: ${type} belongs to a ${types[type]!.owner === "vehicle" ? "car" : "person"}`);
    }
    if (new Set(d.documents[scope]).size !== d.documents[scope].length) problems.push(`documents.${scope}: a type is listed twice`);
  }
  if (ONBOARDING.countries[d.country]?.open && !d.documents.driver.includes("driving_license")) problems.push("documents.driver: the driving licence is always needed");
  for (const type of d.expiringTypes) if (types[type] === undefined && !ids.has(type)) problems.push(`expiringTypes: unknown type ${type}`);
  const stepIds = d.steps.map((s) => s.id);
  if (stepIds.length !== SETTINGS.stepIds.length || SETTINGS.stepIds.some((id) => !stepIds.includes(id))) problems.push(`steps: list each of ${SETTINGS.stepIds.join(", ")} once`);
  if (!d.steps.some((s) => s.on)) problems.push("steps: keep at least one step on");
  if (d.steps.some((s) => !within(s.days, SETTINGS.limits.stepDays))) problems.push("steps: 1 to 60 days");
  if (!within(d.signUpReminders.everyDays, SETTINGS.limits.remindEveryDays)) problems.push("signUpReminders.everyDays: 1 to 30");
  if (!within(d.signUpReminders.stuckAfterDays, SETTINGS.limits.stuckAfterDays)) problems.push("signUpReminders.stuckAfterDays: 2 to 90");
  const warn = d.expiry.warnDays;
  if (warn.some((day) => !within(day, SETTINGS.limits.warnDays))) problems.push("expiry.warnDays: 1 to 90 days");
  if (warn.some((day, i) => i > 0 && day >= warn[i - 1]!)) problems.push("expiry.warnDays: largest first, each fewer days than the one before");
  const cats = d.vehicles.categories.map((r) => r.category);
  if (new Set(cats).size !== cats.length) problems.push("vehicles.categories: a category is listed twice");
  // v0.18.206 (categoryRulesAny.ruleIds): the ids are checked against the catalog when saved and published
  // (catalogRuleProblems, src/drivers/categoryRules.ts), no longer against the seed list.
  for (const rule of d.vehicles.categories) {
    if (!within(rule.minYear, SETTINGS.limits.minYear)) problems.push(`vehicles.${rule.category}: the year must be 1990 to 2030`);
    if (!within(rule.minSeats, SETTINGS.limits.minSeats)) problems.push(`vehicles.${rule.category}: seats must be 1 to 9`);
    if (rule.on && rule.fuels.length === 0) problems.push(`vehicles.${rule.category}: allow at least one fuel`);
    problems.push(...moreRuleProblems(rule));
  }
  if (d.vehicles.moreRulesOn !== undefined && typeof d.vehicles.moreRulesOn !== "boolean") problems.push("vehicles.moreRulesOn: true or false");
  if (!within(d.vehicles.warnDays, SETTINGS.limits.vehicleWarnDays)) problems.push("vehicles.warnDays: 1 to 120");
  if (d.vehicles.maxAgeYears !== undefined && !within(d.vehicles.maxAgeYears, SETTINGS.limits.maxAgeYears)) problems.push("vehicles.maxAgeYears: 1 to 30 years");
  if (d.vehicles.hybridElectricExempt !== undefined && typeof d.vehicles.hybridElectricExempt !== "boolean") problems.push("vehicles.hybridElectricExempt: true or false");
  // v0.18.3 (R8, R9): guides and valid months only for types of the country.
  const known = (type: string) => types[type] !== undefined || ids.has(type);
  // v0.18.166 (signupV2): a required field must be on; recto/verso only for file types of the country, once each.
  for (const [field, sw] of Object.entries(d.signUpFields ?? {})) {
    if (!(SIGNUP_V2.signUpFields.fields as string[]).includes(field)) problems.push(`signUpFields: unknown field ${field}`);
    else if (sw.required && !sw.on) problems.push(`signUpFields.${field}: a required field must be on`);
  }
  // Follow-up 2026-11-26 (review of v0.18.166): the date of birth may be off only when the personnummer (which holds
  // it) is on and required, so every driver still gives a birth date.
  if (d.signUpFields && typeof d.country === "string") {
    const fields = signUpFieldsOf(d as OnboardingSettings);
    if (!fields.dateOfBirth.on && !(fields.personalNumber.on && fields.personalNumber.required)) problems.push("signUpFields.dateOfBirth: may be off only when personalNumber is on and required");
  }
  if (d.twoSidedTypes !== undefined) {
    if (new Set(d.twoSidedTypes).size !== d.twoSidedTypes.length) problems.push("twoSidedTypes: a type is listed twice");
    for (const type of d.twoSidedTypes) {
      const custom = customs.find((c) => c.id === type);
      const kind = custom ? custom.kind : types[type]?.kind;
      if (kind === undefined) problems.push(`twoSidedTypes: unknown type ${type}`);
      else if (kind !== "file") problems.push(`twoSidedTypes: ${type} is not a file`);
    }
  }
  for (const type of Object.keys(d.guides ?? {})) if (!known(type)) problems.push(`guides: unknown type ${type}`);
  for (const [type, months] of Object.entries(d.validMonths ?? {})) {
    if (!known(type)) problems.push(`validMonths: unknown type ${type}`);
    else if (!within(months, SETTINGS.limits.validMonths)) problems.push(`validMonths.${type}: 1 to 120 months`);
  }
  return problems;
}

/* ---------------------------------------------------------------- car rules (item 11) */

export type CarFacts = {
  year: number; seats: number; fuel: Fuel | null;
  /** v0.18.206 (categoryRulesAny.moreRules.vehicle): optional; null / missing = not given. petsOptIn = the car's driver. */
  doors?: number | null; bodyType?: string | null; features?: readonly string[] | null; petsOptIn?: boolean;
};

/* ---------------------------------------------------------------- v0.18.206 more rules (categoryRulesAny.moreRules) */

type MoreRulesContract = { bodyTypes: string[]; features: string[] };
export const MORE_RULES = (contract as unknown as { categoryRulesAny: { moreRules: MoreRulesContract } }).categoryRulesAny.moreRules;
/** The car features (pets_opt_in is the driver's preference, not a car feature). */
export const CAR_FEATURES: readonly string[] = MORE_RULES.features.filter((f) => f !== "pets_opt_in");

const listOf = (v: unknown, allowed: readonly string[]): boolean => Array.isArray(v) && v.every((x) => typeof x === "string" && allowed.includes(x)) && new Set(v).size === v.length;

/** Problems of the four optional row fields in a document the admin saves or publishes. */
function moreRuleProblems(rule: CategoryRule): string[] {
  const out: string[] = [];
  const c = rule.category;
  if (rule.maxAgeYears !== undefined && !within(rule.maxAgeYears, SETTINGS.limits.maxAgeYears)) out.push(`vehicles.${c}: max age must be 1 to 30 years`);
  if (rule.minDoors !== undefined && !within(rule.minDoors, SETTINGS.limits.minDoors)) out.push(`vehicles.${c}: doors must be 2 to 5`);
  if (rule.bodyTypes !== undefined && !listOf(rule.bodyTypes, MORE_RULES.bodyTypes)) out.push(`vehicles.${c}: unknown or repeated body type`);
  if (rule.requiredFeatures !== undefined && !listOf(rule.requiredFeatures, MORE_RULES.features)) out.push(`vehicles.${c}: unknown or repeated feature`);
  return out;
}

/**
 * v0.18.206 (categoryRulesAny.moreRules.fields / checks): every problem of the four extra fields of a row, in the
 * contract order (year_too_old by the row's max age, doors, body type, features). Empty while the country's
 * moreRulesOn is not true: the fields are stored and served but not checked (ships OFF).
 */
export function moreProblems(car: CarFacts, settings: OnboardingSettings, rule: CategoryRule, now: Date = new Date()): string[] {
  if (settings.vehicles.moreRulesOn !== true) return [];
  const out: string[] = [];
  const exempt = settings.vehicles.hybridElectricExempt === true && (car.fuel === "hybrid" || car.fuel === "electric");
  if (rule.maxAgeYears !== undefined && !exempt && car.year < now.getUTCFullYear() - rule.maxAgeYears) out.push("year_too_old");
  if (rule.minDoors !== undefined) {
    if (car.doors === undefined || car.doors === null) out.push("doors_required");
    else if (car.doors < rule.minDoors) out.push("too_few_doors");
  }
  if (rule.bodyTypes !== undefined && rule.bodyTypes.length > 0) {
    if (car.bodyType === undefined || car.bodyType === null) out.push("body_type_required");
    else if (!rule.bodyTypes.includes(car.bodyType)) out.push("body_type_not_allowed");
  }
  const have = new Set([...(car.features ?? []), ...(car.petsOptIn === true ? ["pets_opt_in"] : [])]);
  for (const f of rule.requiredFeatures ?? []) if (!have.has(f)) out.push(`feature_missing:${f}`);
  return out;
}

/**
 * v0.18.164 (contract.json#driverOnboarding.vehicleRules.maxAge): the oldest model year the country takes for this car
 * now (current UTC year minus maxAgeYears), or null when the country has no age rule or the car is exempt (hybrid or
 * electric with hybridElectricExempt on). Sweden and Tunisia have no maxAgeYears: null, behaviour unchanged.
 */
export function ageYear(settings: OnboardingSettings, car: Pick<CarFacts, "fuel">, now: Date = new Date()): number | null {
  const years = settings.vehicles.maxAgeYears;
  if (years === undefined || years === null) return null;
  if (settings.vehicles.hybridElectricExempt === true && (car.fuel === "hybrid" || car.fuel === "electric")) return null;
  return now.getUTCFullYear() - years;
}

/**
 * v0.18.164 (vehicleRules.maxAge, driver read): GET /driver/onboarding/settings serves each category's minYear raised to
 * at least the country's age year, so the driver app's base year ("the car must be from {year} or later") follows the
 * rolling age with no app change. The stored document, the admin read and the server's own checks are unchanged.
 */
export function driverReadSettings(input: OnboardingSettings, now: Date): OnboardingSettings {
  // v0.18.206 (categoryRulesAny.moreRules.switch): while moreRulesOn is not true the driver read leaves the four extra fields out.
  const hasMore = input.vehicles.categories.some((r) => r.maxAgeYears !== undefined || r.minDoors !== undefined || r.bodyTypes !== undefined || r.requiredFeatures !== undefined);
  const settings = input.vehicles.moreRulesOn === true || !hasMore ? input : { ...input, vehicles: { ...input.vehicles, categories: input.vehicles.categories.map(({ maxAgeYears: _a, minDoors: _d, bodyTypes: _b, requiredFeatures: _f, ...r }) => r) } };
  const years = settings.vehicles.maxAgeYears;
  if (years === undefined || years === null) return settings;
  const age = now.getUTCFullYear() - years;
  return { ...settings, vehicles: { ...settings.vehicles, categories: settings.vehicles.categories.map((r) => ({ ...r, minYear: Math.max(r.minYear, age) })) } };
}

const tooOldForAge = (car: CarFacts, settings: OnboardingSettings, now: Date): boolean => {
  const year = ageYear(settings, car, now);
  return year !== null && car.year < year;
};

/** v0.18.3 (R2, vehicleRules.extraCategories): categories that only come on top of a ride category (child_seat). */
export const EXTRA_CATEGORIES: readonly string[] = (contract as unknown as { driverOnboarding: { vehicleRules: { extraCategories: string[] } } }).driverOnboarding.vehicleRules.extraCategories;

/** v0.18.3 (R2, vehicleRules.baseYear): the smallest minYear of the ride categories that are on (SE 2015, FR 2016); null = none. */
export function baseYear(settings: OnboardingSettings): number | null {
  const years = settings.vehicles.categories.filter((r) => r.on && !EXTRA_CATEGORIES.includes(r.category)).map((r) => r.minYear);
  return years.length === 0 ? null : Math.min(...years);
}

/**
 * Why a car does not fit a category (contract.json#driverOnboarding.vehicleRules.problems), or null. v0.18.3 (R2): an
 * extra with no rule (child_seat) is still held to the country's base year. v0.18.206 (categoryRulesAny.unknownCategory):
 * with computed settings every catalog category that is not archived has a row, so any other id is unknown_category.
 */
export function categoryProblem(car: CarFacts, settings: OnboardingSettings, category: string, now: Date = new Date()): string | null {
  const rule = settings.vehicles.categories.find((r) => r.category === category);
  if (rule === undefined) {
    if (!EXTRA_CATEGORIES.includes(category)) return "unknown_category";
    const base = baseYear(settings);
    return (base !== null && car.year < base) || tooOldForAge(car, settings, now) ? "year_too_old" : null;
  }
  if (!rule.on) return "category_off";
  if (car.year < rule.minYear || tooOldForAge(car, settings, now)) return "year_too_old";
  if (car.seats < rule.minSeats) return "too_few_seats";
  if (car.fuel === null) return SETTINGS.fuels.every((f) => rule.fuels.includes(f)) ? null : "fuel_required";
  if (!rule.fuels.includes(car.fuel)) return "fuel_not_allowed";
  return moreProblems(car, settings, rule, now)[0] ?? null;
}

/**
 * v0.18.3 (R2): every "<category>:<problem>" of a car with these categories: each category's problem (base year
 * included), "car:year_too_old" for a car with no category below the base year, and "<extra>:extra_needs_ride" for an
 * extra without a ride category. Empty = the car fits.
 */
export function carRuleProblems(car: CarFacts, settings: OnboardingSettings, categoryIds: readonly string[], now: Date = new Date()): string[] {
  const problems = categoryIds.flatMap((c) => {
    const problem = categoryProblem(car, settings, c, now);
    if (problem === null) return [];
    // v0.18.206 (categoryRulesAny.moreRules): a row that only breaks the extra fields lists each of them.
    const rule = settings.vehicles.categories.find((r) => r.category === c);
    const more = rule !== undefined && rule.on ? moreProblems(car, settings, rule, now) : [];
    return more.length > 0 && more[0] === problem ? more.map((p) => `${c}:${p}`) : [`${c}:${problem}`];
  });
  const base = baseYear(settings);
  if (categoryIds.length === 0 && ((base !== null && car.year < base) || tooOldForAge(car, settings, now))) problems.push("car:year_too_old");
  if (!categoryIds.some((c) => !EXTRA_CATEGORIES.includes(c))) for (const c of categoryIds) problems.push(`${c}:extra_needs_ride`);
  return problems;
}
