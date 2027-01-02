import { leaveIfGone } from "../airportQueue/service.js";
import { NOT_HELD } from "../reservations/view.js";
import { randomInt } from "node:crypto";
import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { scheduleTimer } from "../jobs/timers.js";
import { lockQueuedTrips, stopNextTrips } from "../trips/ride/cancel.js";
import { markSetOffline } from "./offlineReason.js";
import { schemaProblem } from "../contract/schemas.js";
import { DRIVER_ASSIGNED } from "../rules/transitions.js";
import { recordAcceptance } from "../documents/service.js";
import { audit } from "../admin/audit.js";
import { firstPageTotal, totalAfterPage, withTotal } from "../admin/listTotal.js";
import { maskFleetView, maskInvitationView } from "../admin/masking.js";
import { ONBOARDING, COUNTRY_CURRENCY, COUNTRY_TIME_ZONE, ageAt, cityOf, makeFleetCode, normalizeFleetCode } from "./onboardingRules.js";
import { driverView, loadDriver, releaseCar, rulesBrokenBy, vehicleFullView, type DriverRow, type VehicleRow } from "./service.js";
import { coversFleet, loadFleet, ownedFleet, type Admin, type FleetRow } from "./fleets.js";
import { cancelFleetInvitations, closeOtherInvitations, fleetInvitationViews, requestJoin, type InviteDeps } from "./invitations.js";
import { driverNameIn, noticeTexts } from "../notifications/noticeTexts.js";
import { notify } from "../notifications/service.js";
import { pickNoticeLanguage, textLanguage } from "../notifications/noticeLanguage.js";
import { onboardingSettings, onboardingSettingsOf, signUpFieldsOf, type OnboardingSettings } from "./onboardingSettings.js";
import { holdLeavingMember } from "../payments/companyStop.js";
import { addressMissing, isoDay, vatUnknown } from "./sellerDetails.js";

export { loadFleet, ownedFleet } from "./fleets.js";

/**
 * The details screen and fleets (contract v0.5.3 §14): the driver's sign-up details sent once, fleet accounts
 * with their company, the join code that works together with the owner's name and e-mail, joining, leaving and
 * removing drivers, the fleet view and the owner's earnings overview; the admin's fleet review and new code.
 */

/** Fleet as the contract shows it; the code and the owner's e-mail only to the owner and admins. */
export async function fleetView(ex: Executor, row: FleetRow, viewer: "owner" | "member" | "admin") {
  const owner = await ex.selectFrom("drivers").select(["first_name", "last_name", "email"]).where("driver_id", "=", row.owner_driver_id).executeTakeFirstOrThrow();
  const counts = await ex
    .selectFrom("drivers")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("fleet_id", "=", row.fleet_id)
    .executeTakeFirstOrThrow();
  const cars = await ex
    .selectFrom("vehicles")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("fleet_id", "=", row.fleet_id)
    .executeTakeFirstOrThrow();
  const privileged = viewer !== "member";
  const blocked = viewer === "admin" && blocksApproval(row.status, Number(cars.n), await onboardingSettings(ex, row.country));
  return {
    fleetId: row.fleet_id,
    name: row.name,
    orgNumber: row.org_number,
    ...(row.address ? { address: row.address } : {}),
    // v0.18.226 (contract.json#sellerDetails): the fleet's VAT number; absent = none.
    ...(row.vat_number ? { vatNumber: row.vat_number } : {}),
    ...(typeof row.vat_registered === "boolean" ? { vatRegistered: row.vat_registered } : {}),
    ...(row.vat_registered_from ? { vatRegisteredFrom: isoDay(row.vat_registered_from) } : {}),
    country: row.country,
    cityId: row.city_id,
    // v0.18.161 (adminListFilters.carZones.fields): Fleet.zoneId on the admin's reads.
    ...(viewer === "admin" ? { zoneId: row.zone_id } : {}),
    ownerDriverId: row.owner_driver_id,
    ownerName: `${owner.first_name} ${owner.last_name}`.trim(),
    ...(privileged && owner.email ? { ownerEmail: owner.email } : {}),
    status: row.status,
    ...(privileged && row.code && row.status === "approved" ? { code: row.code } : {}),
    // v0.18.226 (contract.json#documentNumbers.read): the licence number, to the owner and admins only.
    ...(privileged && row.licence_number ? { licenceNumber: row.licence_number } : {}),
    driverCount: Number(counts.n),
    vehicleCount: Number(cars.n),
    ...(blocked ? { approvalBlockedReason: "fleet_has_no_car" as const } : {}),
    // v0.18.226 (sellerDetails.approval): an empty company address, shown to the admin and the owner.
    ...(privileged && addressMissing(row) ? { addressMissing: true } : {}),
    // Step 2F (sellerDetails.vatReminder): the VAT question not answered, to the admin and the owner.
    ...(privileged && vatUnknown(row) ? { vatUnknown: true } : {}),
    createdAt: row.created_at.toISOString(),
    version: row.version,
  };
}

/**
 * v0.18.159 (contract.json#fleetNeedsCar.adminView / refusal): a fleet that is not approved yet, has zero cars and whose
 * country's PUBLISHED fleetNeedsCarForApproval is on (missing = on) cannot be approved.
 */
export function blocksApproval(status: string, vehicleCount: number, settings: OnboardingSettings): boolean {
  return status !== "approved" && vehicleCount === 0 && settings.fleetNeedsCarForApproval !== false;
}

/**
 * SUP3 P7 (audits/fix-plan-2026-11-13/sup3-admin.md): fleetView of a page of fleets for an admin, 3 queries for any page
 * (owners, driver counts, car counts; v0.18.159: + one read of the countries' published onboarding settings) instead of 3 per fleet one after the other. Field for field the same view
 * (test/admin/vehicles_list_batched.test.ts).
 */
export async function adminFleetViews(ex: Executor, rows: FleetRow[]): Promise<Array<Awaited<ReturnType<typeof fleetView>>>> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.fleet_id);
  const owners = await ex.selectFrom("drivers").select(["driver_id", "first_name", "last_name", "email"]).where("driver_id", "in", [...new Set(rows.map((r) => r.owner_driver_id))]).execute();
  const drivers = await ex.selectFrom("drivers").select(["fleet_id", (eb) => eb.fn.countAll<string>().as("n")]).where("fleet_id", "in", ids).groupBy("fleet_id").execute();
  const cars = await ex.selectFrom("vehicles").select(["fleet_id", (eb) => eb.fn.countAll<string>().as("n")]).where("fleet_id", "in", ids).groupBy("fleet_id").execute();
  const ownerOf = new Map(owners.map((o) => [o.driver_id, o]));
  const driversOf = new Map(drivers.map((d) => [d.fleet_id, Number(d.n)]));
  const carsOf = new Map(cars.map((c) => [c.fleet_id, Number(c.n)]));
  const settingsOf = await onboardingSettingsOf(ex, rows.map((r) => r.country));
  return rows.map((row) => {
    const owner = ownerOf.get(row.owner_driver_id);
    if (!owner) throw new Error(`fleet ${row.fleet_id}: owner ${row.owner_driver_id} not found`);
    return {
      fleetId: row.fleet_id,
      name: row.name,
      orgNumber: row.org_number,
      ...(row.address ? { address: row.address } : {}),
      ...(row.vat_number ? { vatNumber: row.vat_number } : {}),
      ...(typeof row.vat_registered === "boolean" ? { vatRegistered: row.vat_registered } : {}),
      ...(row.vat_registered_from ? { vatRegisteredFrom: isoDay(row.vat_registered_from) } : {}),
      country: row.country,
      cityId: row.city_id,
      zoneId: row.zone_id,
      ownerDriverId: row.owner_driver_id,
      ownerName: `${owner.first_name} ${owner.last_name}`.trim(),
      ...(owner.email ? { ownerEmail: owner.email } : {}),
      status: row.status,
      ...(row.code && row.status === "approved" ? { code: row.code } : {}),
      ...(row.licence_number ? { licenceNumber: row.licence_number } : {}),
      driverCount: driversOf.get(row.fleet_id) ?? 0,
      vehicleCount: carsOf.get(row.fleet_id) ?? 0,
      ...(blocksApproval(row.status, carsOf.get(row.fleet_id) ?? 0, settingsOf.get(row.country ?? "")!) ? { approvalBlockedReason: "fleet_has_no_car" as const } : {}),
      ...(addressMissing(row) ? { addressMissing: true } : {}),
      ...(vatUnknown(row) ? { vatUnknown: true } : {}),
      createdAt: row.created_at.toISOString(),
      version: row.version,
    };
  });
}

/** FleetView: the company, the drivers (owner and admins) and the cars (a member sees the approved ones). */
export async function fleetFullView(ex: Executor, row: FleetRow, viewer: "owner" | "member" | "admin", now: Date = new Date(), asking?: string) {
  const drivers =
    viewer === "member"
      ? []
      : await ex.selectFrom("drivers").select(["driver_id", "first_name", "last_name", "account_status", "online_status", "vehicle_id", "fleet_linked_at"]).where("fleet_id", "=", row.fleet_id).orderBy("fleet_linked_at").execute();
  // v0.18.0 (owner decision 19): a member sees every car, without its documents, with whether he can pick it.
  const cars = await ex.selectFrom("vehicles").selectAll().where("fleet_id", "=", row.fleet_id).orderBy("created_at").execute();
  const vehicles = [];
  for (const car of cars) vehicles.push(await vehicleFullView(ex, car as never, viewer === "admin" ? undefined : { driverId: asking ?? row.owner_driver_id, owner: viewer === "owner" }));
  return {
    fleet: await fleetView(ex, row, viewer),
    drivers: drivers.map((d) => ({
      driverId: d.driver_id,
      firstName: d.first_name,
      ...(d.last_name ? { lastName: d.last_name } : {}),
      accountStatus: d.account_status,
      onlineStatus: d.online_status,
      ...(d.vehicle_id ? { vehicleId: d.vehicle_id } : {}),
      linkedAt: (d.fleet_linked_at ?? row.created_at).toISOString(),
    })),
    vehicles,
    // v0.5.3: the open invitations and requests (owner and admins; a member gets none).
    ...(viewer === "member" ? {} : { invitations: await fleetInvitationViews(ex, row, viewer, now) }),
  };
}

/* ---------------------------------------------------------------- the details screen */

type OnboardingBody = {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  email: string;
  country: string;
  cityId: string;
  language: string;
  /** v0.18.166 (signupV2): Sweden. */
  personalNumber?: string;
  taxiLicenseNumber?: string;
  address?: { street: string; postalCode: string; city: string };
  accountType: "driver" | "fleet";
  termsAccepted: boolean;
  company?: { name: string; orgNumber: string; address: string };
  fleetJoin?: { code: string; ownerName: string; ownerEmail: string };
};

/** POST /driver/onboarding: pending → on_hold; a fleet account gets its (pending) fleet; a driver may join one now. */
export async function submitOnboarding(trx: Trx, deps: InviteDeps, driverId: string, body: unknown, now: Date) {
  const problem = schemaProblem("DriverOnboardingRequest", body);
  if (problem !== null) throw badRequest(`The details are not valid: ${problem}.`, "invalid_body");
  const d = body as OnboardingBody;
  // BQ-FLEETCUR MF1: the fleet row is locked BEFORE the driver row, the one lock order of every fleet path (link(),
  // accept, admin accept, invite, review): a country change and a join on the same fleet wait for each other.
  const peek = await loadDriver(trx, driverId);
  if (peek.fleet_id !== null) await loadFleet(trx, peek.fleet_id, true);
  const row = await loadDriver(trx, driverId, true);
  if (row.account_status !== "pending" && row.account_status !== "on_hold") {
    throw new ApiError("invalid_transition", "Your details are already approved; ask support to change them.", { reason: "details_locked", projection: await driverView(trx, row, "driver", now) });
  }
  if (d.termsAccepted !== true) throw badRequest("Accept the terms to continue.", "terms_required");
  // v0.18.162 (contract.json#driverCountryFirst.step.onboarding): the form may still carry another country before
  // approval (older apps); the same fleet rules below apply, as on PUT /driver/country.
  const country = ONBOARDING.countries[d.country];
  if (country === undefined || !country.open) throw badRequest(`Movera is not open in ${d.country} yet.`, "country_not_open");
  const city = cityOf(d.country, d.cityId);
  if (city === undefined) throw badRequest("Choose a city of your country.", "invalid_city");
  // Deep fix 2026-11-02 (g1-g3 M7): a day that does not exist (2001-02-31 rolled to 3 March) or a year before 1900 is
  // 400 invalid_date_of_birth, never a server error.
  const born = new Date(`${d.dateOfBirth}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.dateOfBirth) || Number.isNaN(born.getTime()) || born.toISOString().slice(0, 10) !== d.dateOfBirth || born.getUTCFullYear() < 1900) throw badRequest("The date of birth is not a date.", "invalid_date_of_birth");
  if (ageAt(d.dateOfBirth, now) < ONBOARDING.minAge) throw badRequest(`Drivers must be at least ${ONBOARDING.minAge}.`, "under_age");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) throw badRequest("The e-mail is not valid.", "invalid_email");
  const extra = signUpExtras(d, signUpFieldsOf(await onboardingSettings(trx, d.country)));
  if (d.accountType === "fleet" && d.company === undefined) throw badRequest("A fleet account names its company.", "company_required");
  if (row.account_type !== null && row.account_type !== d.accountType) {
    throw badRequest("The account type cannot change; ask support.", "account_type_locked");
  }
  // BQ-FLEETCUR (one country per fleet): a member cannot move his country away from his fleet's, and an owner cannot
  // move his fleet to another country while it has other drivers.
  if (row.fleet_id !== null) {
    // Under the fleet lock (MF1): a join that committed first is counted; one that comes later waits and sees the new country.
    const fleet = await loadFleet(trx, row.fleet_id, true);
    const others = fleet.owner_driver_id === driverId ? await trx.selectFrom("drivers").select("driver_id").where("fleet_id", "=", row.fleet_id).where("driver_id", "<>", driverId).executeTakeFirst() : { driver_id: driverId };
    if (fleet.country !== d.country && others !== undefined) {
      throw new ApiError("conflict", "A fleet works in one country: the country cannot change while in a fleet.", { reason: "fleet_other_country", projection: await driverView(trx, row, "driver", now) });
    }
  }

  // G30 v0.18.76 (contract.json#emailVerified.writePaths.driverSignUp, owner Q3): never blocked; saved trimmed and
  // lower-cased, Not verified unless it is the address he already verified.
  const email = d.email.trim().toLowerCase();
  const keepsVerified = row.email_verified_at != null && (row.email ?? "").trim().toLowerCase() === email;
  await trx
    .updateTable("drivers")
    .set({
      first_name: d.firstName.trim(),
      last_name: d.lastName.trim(),
      date_of_birth: d.dateOfBirth,
      email,
      email_verified_at: keepsVerified ? row.email_verified_at! : null,
      country: d.country,
      city_id: d.cityId,
      language: d.language,
      ...extra,
      account_type: d.accountType,
      zone_ids: [city.zoneId],
      terms_accepted_at: row.terms_accepted_at ?? now,
      account_status: "on_hold",
      version: row.version + 1,
      updated_at: now,
    })
    .where("driver_id", "=", driverId)
    .execute();
  await recordAcceptance(trx, driverId, "terms", now);

  if (d.accountType === "fleet") {
    const company = d.company!;
    const existing = await trx.selectFrom("fleets").select(["fleet_id", "version"]).where("owner_driver_id", "=", driverId).executeTakeFirst();
    const values = { name: company.name.trim(), org_number: company.orgNumber.trim(), address: company.address.trim(), country: d.country, city_id: d.cityId, zone_id: city.zoneId, updated_at: now };
    if (existing) await trx.updateTable("fleets").set({ ...values, version: existing.version + 1 }).where("fleet_id", "=", existing.fleet_id).execute();
    else {
      const fleetId = newId("flt", now.getTime());
      await trx.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: driverId, created_at: now, ...values }).execute();
      await trx.updateTable("drivers").set({ fleet_id: fleetId, fleet_linked_at: now }).where("driver_id", "=", driverId).execute();
    }
  } else if (d.fleetJoin !== undefined && row.fleet_id === null) {
    // A request the owner must accept (an owner's earlier invite of this number links at once).
    await requestJoin(trx, deps, driverId, d.fleetJoin, now, { quietIfPending: true });
  }
  return driverView(trx, await loadDriver(trx, driverId), "driver", now);
}

/** v0.18.166 (signupV2.personalNumber.format): the Luhn check over the 10 digits after the century. */
export function personalNumberOk(pn: string): boolean {
  const digits = pn.replace("-", "").slice(2);
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    let v = Number(digits[i]) * (i % 2 === 0 ? 2 : 1);
    if (v > 9) v -= 9;
    sum += v;
  }
  return sum % 10 === 0;
}

/** v0.18.166 (signupV2.address.shape): the address trimmed; an empty or too long part is 400 invalid_address. */
export function addressOf(a: { street: string; postalCode: string; city: string }): { street: string; postalCode: string; city: string } {
  const out = { street: a.street.trim(), postalCode: a.postalCode.trim(), city: a.city.trim() };
  if (!out.street || out.street.length > 200 || !out.postalCode || out.postalCode.length > 20 || !out.city || out.city.length > 100) throw badRequest("The address is not complete.", "invalid_address");
  return out;
}

/**
 * v0.18.166 (contract.json#signupV2.signUpFields / personalNumber / taxiLicenseNumber): checks the country's sign-up
 * fields and returns the columns to save. A field that is off is ignored (never stored); a required one missing is 400
 * field_required with details [field].
 */
type Extras = { personal_number?: string; taxi_license_number?: string | null; address_street?: string; address_postal_code?: string; address_city?: string };
function signUpExtras(d: OnboardingBody, fields: ReturnType<typeof signUpFieldsOf>): Extras {
  for (const f of ["personalNumber", "taxiLicenseNumber", "address"] as const) {
    const value = f === "address" ? d.address?.street.trim() : d[f]?.trim();
    if (fields[f].on && fields[f].required && !value) throw new ApiError("invalid_request", "Fill in every required field.", { reason: "field_required", details: [f] });
  }
  const out: Extras = {};
  if (fields.address.on && d.address !== undefined) {
    const a = addressOf(d.address);
    out.address_street = a.street; out.address_postal_code = a.postalCode; out.address_city = a.city;
  }
  if (fields.personalNumber.on && d.personalNumber !== undefined) {
    const raw = d.personalNumber.trim();
    const pn = /^\d{12}$/.test(raw) ? `${raw.slice(0, 8)}-${raw.slice(8)}` : raw;
    const born = `${pn.slice(0, 4)}-${pn.slice(4, 6)}-${pn.slice(6, 8)}`;
    if (!/^\d{8}-\d{4}$/.test(pn) || born !== d.dateOfBirth || !personalNumberOk(pn)) throw badRequest("The personal number is not valid.", "invalid_personal_number");
    out.personal_number = pn;
  }
  if (fields.taxiLicenseNumber.on && d.taxiLicenseNumber !== undefined) {
    const t = d.taxiLicenseNumber.trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} -]{0,29}$/u.test(t)) throw badRequest("The taxi licence number is not valid.", "invalid_taxi_license_number");
    out.taxi_license_number = t;
  }
  return out;
}

/* ---------------------------------------------------------------- the country (v0.18.162) */

/** The zone and city a driver of `country` starts in: the country's first city (none for a country with no city yet). */
function firstCityOf(country: string, cityId?: string): { cityId: string; zoneId: string } | null {
  // v0.18.166 (signupV2.regionStep): the Région picked on the info screen, else the first city.
  const city = cityId !== undefined ? cityOf(country, cityId) : ONBOARDING.countries[country]?.cities[0];
  return city ? { cityId: city.cityId, zoneId: city.zoneId } : null;
}

/**
 * v0.18.162 (contract.json#driverCountryFirst): moves a driver to `country` under the fleet rules of BQ-FLEETCUR: a
 * member keeps his fleet's country; an owner with other drivers cannot move; an owner alone moves the fleet. Locks the
 * fleet before the driver (the one lock order, MF1) and runs `check` on the locked row before anything changes. A real
 * change sets the city and zones to the new country's first city (so the admin lists by country follow at once); the
 * same country only fills a missing zone.
 */
async function moveDriverCountry(trx: Trx, driverId: string, country: string, now: Date, check: (row: DriverRow) => Promise<void>, projection: (row: DriverRow) => Promise<unknown>, cityId?: string) {
  const peek = await loadDriver(trx, driverId);
  const fleet = peek.fleet_id !== null ? await loadFleet(trx, peek.fleet_id, true) : null;
  const row = await loadDriver(trx, driverId, true);
  await check(row);
  const first = firstCityOf(country, cityId);
  if (first === null) throw badRequest(`Movera has no city in ${country} yet.`, "country_not_open");
  const cityPicked = cityId !== undefined && row.city_id !== cityId;
  let fleetMoved = false;
  if (fleet !== null && fleet.country !== country) {
    const others = fleet.owner_driver_id === driverId ? await trx.selectFrom("drivers").select("driver_id").where("fleet_id", "=", fleet.fleet_id).where("driver_id", "<>", driverId).executeTakeFirst() : { driver_id: driverId };
    if (others !== undefined) throw new ApiError("conflict", "A fleet works in one country: the country cannot change while in a fleet.", { reason: "fleet_other_country", projection: await projection(row) });
    await trx.updateTable("fleets").set({ country, city_id: first.cityId, zone_id: first.zoneId, version: fleet.version + 1, updated_at: now }).where("fleet_id", "=", fleet.fleet_id).execute();
    fleetMoved = true;
  }
  const same = row.country === country;
  if (same && !fleetMoved && !cityPicked && row.zone_ids.length > 0) return { row, changed: false, fleetMoved, from: row.country };
  const set = same && !fleetMoved && !cityPicked ? { zone_ids: [first.zoneId] } : { country, zone_ids: [first.zoneId], city_id: first.cityId };
  await trx.updateTable("drivers").set({ ...set, version: row.version + 1, updated_at: now }).where("driver_id", "=", driverId).execute();
  return { row: await loadDriver(trx, driverId), changed: true, fleetMoved, from: row.country };
}

/** PUT /driver/country (v0.18.162 driverCountryFirst.step): the first-sign-in country step, before approval only. */
export async function setDriverCountry(trx: Trx, driverId: string, body: unknown, now: Date) {
  const problem = schemaProblem("DriverCountryCommand", body);
  if (problem !== null) throw badRequest(`The country is not valid: ${problem}.`, "invalid_body");
  const { country, cityId } = body as { country: string; cityId?: string };
  if (ONBOARDING.countries[country]?.open !== true) throw badRequest(`Movera is not open in ${country} yet.`, "country_not_open");
  if (cityId !== undefined && cityOf(country, cityId) === undefined) throw badRequest("Choose a region of your country.", "invalid_city");
  const view = (r: DriverRow) => driverView(trx, r, "driver", now);
  const moved = await moveDriverCountry(trx, driverId, country, now, async (row) => {
    if (row.account_status !== "pending" && row.account_status !== "on_hold") {
      throw new ApiError("invalid_transition", "Your details are already approved; ask support to change your country.", { reason: "details_locked", projection: await view(row) });
    }
  }, view, cityId);
  return view(moved.row);
}

/**
 * POST /admin/drivers/{driverId}/country (v0.18.162 driverCountryFirst.adminSet; drivers.activate): the only admin
 * change of a driver's country. The caller checked the admin's zones; this checks (on the locked row) the version and
 * the trip, the fleet rules, puts an online driver offline, re-checks his cars against the new country's rules and
 * writes the audit entry (none when nothing changed).
 */
export async function adminMoveDriverCountry(trx: Trx, who: { subjectId: string }, driverId: string, body: { expectedVersion: number; country: string; reason: string }, now: Date, projection: (row: DriverRow) => Promise<unknown>) {
  if (ONBOARDING.countries[body.country] === undefined) throw badRequest(`${body.country} is not a Movera country.`, "country_not_open");
  const moved = await moveDriverCountry(trx, driverId, body.country, now, async (row) => {
    if (row.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The driver changed since you last saw them.", { projection: await projection(row) });
    const active = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", row.driver_id).where("status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD).executeTakeFirst();
    if (active) throw new ApiError("invalid_transition", "The driver is on a trip; change his country after it.", { reason: "on_trip", projection: await projection(row) });
  }, projection);
  if (!moved.changed && !moved.fleetMoved) return moved.row;
  const carsBackToReview: string[] = [];
  const fresh = moved.row;
  if (["online", "going_online"].includes(fresh.online_status)) {
    await trx.updateTable("drivers").set({ online_status: "offline", online_since: null }).where("driver_id", "=", fresh.driver_id).execute();
    await markSetOffline(trx, fresh.driver_id, "admin", {}, now);
    await scheduleTimer(trx, { kind: "withdraw_driver_offers", refId: fresh.driver_id, dueAt: now, payload: {} });
  }
  const owned = fresh.account_type === "fleet" && fresh.fleet_id !== null
    ? trx.selectFrom("vehicles").selectAll().where("fleet_id", "=", fresh.fleet_id)
    : trx.selectFrom("vehicles").selectAll().where("driver_id", "=", fresh.driver_id).where("fleet_id", "is", null);
  for (const car of (await owned.where("status", "=", "approved").execute()) as unknown as VehicleRow[]) {
    if ((await rulesBrokenBy(trx, car, body.country)).length === 0) continue;
    await trx.updateTable("vehicles").set({ status: "pending", version: car.version + 1, updated_at: now }).where("vehicle_id", "=", car.vehicle_id).execute();
    await trx.updateTable("drivers").set({ vehicle_id: null }).where("vehicle_id", "=", car.vehicle_id).execute();
    carsBackToReview.push(car.vehicle_id);
  }
  await audit(trx, { adminId: who.subjectId, action: "driver.country", targetType: "driver", targetId: driverId, zoneId: fresh.zone_ids[0] ?? null, detail: { from: moved.from, to: body.country, reason: body.reason, fleetMoved: moved.fleetMoved, carsBackToReview }, at: now });
  return loadDriver(trx, driverId);
}

/* ---------------------------------------------------------------- joining and leaving */

/** A failed try, written outside the (rolled back) command transaction so it counts towards the hourly limit. */
export async function recordJoinTry(ex: Executor, driverId: string, now: Date): Promise<void> {
  await ex.insertInto("fleet_join_attempts").values({ driver_id: driverId, at: now }).execute();
}

/** Takes a driver out of his fleet: car released, offline, open offers withdrawn. Not during a trip. */
export async function unlinkFromFleet(trx: Trx, row: DriverRow, now: Date, reason: "left" | "removed_by_owner" | "removed_by_admin" | "fleet_blocked"): Promise<void> {
  const active = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", row.driver_id).where("status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD).executeTakeFirst();
  if (active) throw new ApiError("invalid_transition", "Finish the trip first.", { reason: "on_trip", projection: await driverView(trx, row, "driver", now) });
  // Company stop (owner 2026-10-29): money earned in the company does not leave with the driver. A blocked company keeps them.
  if (reason !== "fleet_blocked") await holdLeavingMember(trx, row.driver_id, now);
  await releaseCar(trx, row.driver_id);
  const online = ["online", "going_online"].includes(row.online_status);
  await trx
    .updateTable("drivers")
    .set({ fleet_id: reason === "fleet_blocked" ? row.fleet_id : null, fleet_linked_at: reason === "fleet_blocked" ? undefined : null, vehicle_id: null, ...(online ? { online_status: "offline", online_since: null } : {}), version: row.version + 1, updated_at: now })
    .where("driver_id", "=", row.driver_id)
    .execute();
  if (online) await scheduleTimer(trx, { kind: "withdraw_driver_offers", refId: row.driver_id, dueAt: now, payload: {} });
  // v0.18.6 (owner "Send the real reason"): removed or fleet blocked = fleet_removed; leaving himself says nothing.
  if (online && reason !== "left") await markSetOffline(trx, row.driver_id, "fleet_removed", {}, now);
}

/**
 * POST /driver/fleet/start-company (contract v0.18.0, driverOnboarding.startCompany, owner item 7): a driver account
 * becomes a fleet account with a new pending company he owns, and waits on hold for Movera like a new fleet. He leaves
 * his fleet first (car released, offline). Every document he has stays: only the company's documents
 * (requiredFleetDocuments) he does not have yet and his new cars' are still needed.
 */
export async function startOwnCompany(trx: Trx, driverId: string, body: unknown, now: Date) {
  const problem = schemaProblem("StartCompanyRequest", body);
  if (problem !== null) throw badRequest(`The company is not valid: ${problem}.`, "invalid_body");
  const { expectedVersion, company } = body as { expectedVersion: number; company: { name: string; orgNumber: string; address: string } };
  let row = await loadDriver(trx, driverId, true);
  if (row.version !== expectedVersion) throw new ApiError("version_mismatch", "Your account changed since you last saw it.", { projection: await driverView(trx, row, "driver", now) });
  if (row.account_type !== "driver" || row.country === null || row.city_id === null) {
    throw new ApiError("invalid_transition", row.account_type === "fleet" ? "Your account is already a company." : "Send your details first.", { reason: row.account_type === "fleet" ? "already_fleet" : "details_required", projection: await driverView(trx, row, "driver", now) });
  }
  if (row.fleet_id !== null) {
    await unlinkFromFleet(trx, row, now, "left");
    row = await loadDriver(trx, driverId, true);
  } else {
    const active = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", driverId).where("status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD).executeTakeFirst();
    if (active) throw new ApiError("invalid_transition", "Finish the trip first.", { reason: "on_trip", projection: await driverView(trx, row, "driver", now) });
  }
  const city = cityOf(row.country!, row.city_id!);
  const fleetId = newId("flt", now.getTime());
  // v0.18.226 step 2G (sellerDetails.approval): no VAT number here; the admin records the VAT answer from the documents.
  await trx.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: driverId, name: company.name.trim(), org_number: company.orgNumber.trim(), address: company.address.trim(), country: row.country!, city_id: row.city_id!, zone_id: city?.zoneId ?? row.zone_ids[0]!, created_at: now, updated_at: now }).execute();
  const online = ["online", "going_online"].includes(row.online_status);
  await trx
    .updateTable("drivers")
    .set({ account_type: "fleet", account_status: row.account_status === "suspended" ? "suspended" : "on_hold", fleet_id: fleetId, fleet_linked_at: now, vehicle_id: null, ...(online ? { online_status: "offline", online_since: null } : {}), version: row.version + 1, updated_at: now })
    .where("driver_id", "=", driverId)
    .execute();
  // v0.18.145: he leaves the airport line now (the line is told).
  if (online) await leaveIfGone(trx, driverId, now);
  // His account waits for Movera now: his open offers are closed and the booked rides he holds are looked at.
  await scheduleTimer(trx, { kind: "withdraw_driver_offers", refId: driverId, dueAt: now, payload: {} });
  // Requests to join other fleets are his no more; other owners' invitations run out unseen.
  await closeOtherInvitations(trx, driverId, fleetId, now);
  return driverView(trx, await loadDriver(trx, driverId), "driver", now);
}

/** POST /driver/fleet/leave. */
export async function leaveFleet(trx: Trx, driverId: string, now: Date) {
  const row = await loadDriver(trx, driverId, true);
  if (row.fleet_id === null) throw new ApiError("invalid_transition", "You are not in a fleet.", { reason: "no_fleet", projection: await driverView(trx, row, "driver", now) });
  if (row.account_type === "fleet") throw new ApiError("invalid_transition", "The owner cannot leave his own fleet.", { reason: "fleet_owner", projection: await driverView(trx, row, "driver", now) });
  const fleet = await loadFleet(trx, row.fleet_id);
  await unlinkFromFleet(trx, row, now, "left");
  // v0.18.5 (G2-D4): the owner is told.
  await noticeMembership(trx, fleet, row, "left", now);
  return driverView(trx, await loadDriver(trx, driverId), "driver", now);
}

type MembershipTexts = Record<"removed" | "left", { title: Record<string, string>; body: Record<string, string> }>;
const MEMBERSHIP = (ONBOARDING as unknown as { fleetLeaveNotices: { kind: string; deepLink: string; texts: MembershipTexts } }).fleetLeaveNotices;

/**
 * v0.18.5 (owner G2-D4 "Notice to the other (Recommended)", contract.json#driverOnboarding.fleetLeaveNotices): a bell
 * notice (pushed like every notice) to the other side: removed → the driver, left → the fleet's owner.
 */
async function noticeMembership(trx: Trx, fleet: FleetRow, driver: DriverRow, change: "removed" | "left", now: Date): Promise<void> {
  const to = change === "removed" ? driver : await loadDriver(trx, fleet.owner_driver_id);
  // v0.18.66 §87: the one notice-language rule (his language, else his country's, TN fr, else en).
  const lang = pickNoticeLanguage(textLanguage(to), to.country);
  const { texts, ...text } = noticeTexts(lang, (l) => {
    const values: Record<string, string> = { fleet: fleet.name, driver: driverNameIn(l, driver) };
    const fill = (t: string) => t.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
    return { title: fill(MEMBERSHIP.texts[change].title[l]!), body: fill(MEMBERSHIP.texts[change].body[l]!) };
  });
  await notify(trx, { audience: "driver", subjectId: to.driver_id, kind: MEMBERSHIP.kind, ...text, deepLink: MEMBERSHIP.deepLink, data: { fleetId: fleet.fleet_id, driverId: driver.driver_id, change, texts } }, now);
}

/** POST /driver/fleet/drivers/{driverId}/remove (the owner). */
export async function ownerRemoveDriver(trx: Trx, ownerId: string, driverId: string, now: Date): Promise<void> {
  const fleet = await ownedFleet(trx, ownerId);
  if (driverId === ownerId) throw new ApiError("invalid_transition", "The owner cannot leave his own fleet.", { reason: "fleet_owner" });
  const row = await loadDriver(trx, driverId, true);
  if (row.fleet_id !== fleet.fleet_id) throw notFound("That driver is not in your fleet.", "driver_not_in_fleet");
  await unlinkFromFleet(trx, row, now, "removed_by_owner");
  // v0.18.5 (G2-D4): the driver is told.
  await noticeMembership(trx, fleet, row, "removed", now);
}

/** GET /driver/fleet. */
export async function getDriverFleet(ex: Executor, driverId: string, now: Date) {
  const row = await loadDriver(ex, driverId);
  if (row.fleet_id === null) throw notFound("You are not in a fleet yet.", "no_fleet");
  const fleet = await loadFleet(ex, row.fleet_id);
  return fleetFullView(ex, fleet, fleet.owner_driver_id === driverId ? "owner" : "member", now, driverId);
}

/**
 * GET /driver/fleet/earnings?from&to (the owner): every driver's net earnings in the period; default this week.
 * BQ-FLEETCUR: a fleet earns in ONE currency (its country's), so only entries in that currency are counted (trips
 * too); joining checks the country (invitations.ts mustBeFleetCountry), this is the defense in depth.
 */
export async function fleetEarnings(ex: Executor, ownerId: string, input: { from?: string | undefined; to?: string | undefined }, now: Date) {
  const fleet = await ownedFleet(ex, ownerId);
  const tz = COUNTRY_TIME_ZONE[fleet.country] ?? "Europe/Stockholm";
  const currency = COUNTRY_CURRENCY[fleet.country] ?? "SEK";
  const to = input.to ? new Date(input.to) : new Date(now.getTime() + 1);
  const from = input.from ? new Date(input.from) : (await sql<{ start: Date }>`SELECT (date_trunc('week', ${now}::timestamptz AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AS start`.execute(ex)).rows[0]!.start;
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw badRequest("from must be before to.", "invalid_range");
  const drivers = await ex.selectFrom("drivers").select(["driver_id", "first_name", "last_name"]).where("fleet_id", "=", fleet.fleet_id).orderBy("fleet_linked_at").execute();
  const ids = drivers.map((d) => d.driver_id);
  // J8 (supervisor MF1; contract `fleets` "only the driver earnings", owner s06:1277): a "Driver paid Movera" entry
  // (kind paid_to_movera) is money FROM the driver, never earnings, so it is left out of the sum.
  const sums = ids.length
    ? await sql<{ driver_id: string; trips: string; net: string }>`
        SELECT driver_id, count(*) FILTER (WHERE kind = 'trip') AS trips, coalesce(sum(amount_minor) FILTER (WHERE kind <> 'paid_to_movera'), 0) AS net
          FROM earnings_entries WHERE driver_id = ANY(${ids}) AND currency = ${currency} AND at >= ${from} AND at < ${to} GROUP BY driver_id`.execute(ex)
    : { rows: [] as { driver_id: string; trips: string; net: string }[] };
  const byDriver = new Map(sums.rows.map((r) => [r.driver_id, r]));
  let total = 0;
  const items = drivers.map((d) => {
    const s = byDriver.get(d.driver_id);
    const net = Number(s?.net ?? 0);
    total += net;
    return { driverId: d.driver_id, firstName: d.first_name, ...(d.last_name ? { lastName: d.last_name } : {}), trips: Number(s?.trips ?? 0), earnings: { amountMinor: net, currency } };
  });
  return { from: from.toISOString(), to: to.toISOString(), items, total: { amountMinor: total, currency } };
}

/* ---------------------------------------------------------------- admin */

export async function adminGetFleet(ex: Executor, who: Admin, fleetId: string, now: Date) {
  const fleet = await loadFleet(ex, fleetId);
  coversFleet(who, fleet);
  // v0.18.54 §76: the owner e-mail masked without drivers.viewSensitive (FleetView.fleet).
  const view = await fleetFullView(ex, fleet, "admin", now);
  return { ...view, fleet: maskFleetView(view.fleet, who), ...(view.invitations ? { invitations: view.invitations.map((i) => maskInvitationView(i, who)) } : {}) };
}

async function freshCode(trx: Trx): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = makeFleetCode((max) => randomInt(max));
    const taken = await trx.selectFrom("fleets").select("fleet_id").where("code", "=", code).executeTakeFirst();
    if (taken === undefined) return code;
  }
  throw new ApiError("internal", "Could not make a fleet code.", { reason: "code_space" });
}

/** POST /admin/fleets/{id}/review: approved makes the code; blocked takes every linked driver offline. */
export async function reviewFleet(trx: Trx, who: Admin, fleetId: string, body: { expectedVersion: number; decision: "approved" | "rejected" | "blocked"; note?: string | undefined }, now: Date) {
  // A fleet taken out of approval: its drivers' queued trips are locked before the drivers (trip, then driver).
  if (body.decision !== "approved") await lockQueuedTrips(trx, (await trx.selectFrom("drivers").select("driver_id").where("fleet_id", "=", fleetId).execute()).map((d) => d.driver_id));
  const fleet = await loadFleet(trx, fleetId, true);
  coversFleet(who, fleet);
  if (fleet.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The fleet changed since you last saw it.", { projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  // v0.18.159 (contract.json#fleetNeedsCar.refusal, owner 2026-11-24 "No but in sheet must see that it's missing to add
  // car"): with the country's fleetNeedsCarForApproval on (default), a fleet with zero cars is never approved.
  if (body.decision === "approved" && (await onboardingSettings(trx, fleet.country)).fleetNeedsCarForApproval !== false && fleet.status !== "approved") {
    const car = await trx.selectFrom("vehicles").select("vehicle_id").where("fleet_id", "=", fleetId).limit(1).executeTakeFirst();
    if (car === undefined) throw new ApiError("invalid_transition", "The fleet has no car yet.", { reason: "fleet_has_no_car", projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  }
  // v0.18.226 (contract.json#sellerDetails.approval, owner 2026-12-16 "required for approval"): a NEW approval needs the
  // company address; a fleet already approved is never blocked by it.
  if (body.decision === "approved" && fleet.status !== "approved" && addressMissing(fleet)) {
    throw new ApiError("invalid_transition", "The company address is missing.", { reason: "fleet_address_missing", projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  }
  // v0.18.226 step 2G (sellerDetails.approval, owner 2026-12-17 "Already company send document prove vat and adress"): a NEW
  // approval also needs the VAT answer, recorded by the admin from the company's documents; an approved fleet is never blocked.
  if (body.decision === "approved" && fleet.status !== "approved" && vatUnknown(fleet)) {
    throw new ApiError("invalid_transition", "The VAT answer is missing.", { reason: "fleet_vat_missing", projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  }
  const code = body.decision === "approved" && fleet.code === null ? await freshCode(trx) : fleet.code;
  await trx
    .updateTable("fleets")
    .set({ status: body.decision, code, review_note: body.note ?? null, reviewed_at: now, reviewed_by: who.subjectId, version: fleet.version + 1, updated_at: now })
    .where("fleet_id", "=", fleetId)
    .execute();
  if (body.decision !== "approved") await cancelFleetInvitations(trx, fleetId, who.subjectId, now);
  if (body.decision !== "approved") {
    const members = await trx.selectFrom("drivers").selectAll().where("fleet_id", "=", fleetId).orderBy("driver_id").forNoKeyUpdate().execute();
    for (const member of members) {
      const row = member as unknown as DriverRow;
      const onTrip = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", row.driver_id).where("status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD).executeTakeFirst();
      // He keeps the trip to its end; the next online is refused by the fleet's status.
      if (onTrip) await stopNextTrips(trx, row.driver_id, now);
      else if (body.decision === "blocked") await unlinkFromFleet(trx, row, now, "fleet_blocked");
    }
  }
  await audit(trx, { adminId: who.subjectId, action: "fleet.review", targetType: "fleet", targetId: fleetId, zoneId: fleet.zone_id, detail: { from: fleet.status, to: body.decision, note: body.note ?? null }, at: now });
  return maskFleetView(await fleetView(trx, await loadFleet(trx, fleetId), "admin"), who);
}

/** POST /admin/fleets/{id}/code: a new code; the old one stops working at once. */
export async function renewFleetCode(trx: Trx, who: Admin, fleetId: string, body: { expectedVersion: number }, now: Date) {
  const fleet = await loadFleet(trx, fleetId, true);
  coversFleet(who, fleet);
  if (fleet.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The fleet changed since you last saw it.", { projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  if (fleet.status !== "approved") throw new ApiError("invalid_transition", "Only an approved fleet has a code.", { reason: "fleet_not_approved", projection: maskFleetView(await fleetView(trx, fleet, "admin"), who) });
  const code = await freshCode(trx);
  await trx.updateTable("fleets").set({ code, version: fleet.version + 1, updated_at: now }).where("fleet_id", "=", fleetId).execute();
  await audit(trx, { adminId: who.subjectId, action: "fleet.code", targetType: "fleet", targetId: fleetId, zoneId: fleet.zone_id, detail: {}, at: now });
  return maskFleetView(await fleetView(trx, await loadFleet(trx, fleetId), "admin"), who);
}

/** POST /admin/fleets/{id}/drivers/{driverId}/remove. */
export async function adminRemoveFleetDriver(trx: Trx, who: Admin, fleetId: string, driverId: string, now: Date): Promise<void> {
  const fleet = await loadFleet(trx, fleetId);
  coversFleet(who, fleet);
  if (driverId === fleet.owner_driver_id) throw new ApiError("invalid_transition", "The owner cannot be removed from his own fleet.", { reason: "fleet_owner" });
  const row = await loadDriver(trx, driverId, true);
  if (row.fleet_id !== fleetId) throw notFound("That driver is not in this fleet.", "driver_not_in_fleet");
  await unlinkFromFleet(trx, row, now, "removed_by_admin");
  await audit(trx, { adminId: who.subjectId, action: "fleet.remove_driver", targetType: "fleet", targetId: fleetId, zoneId: fleet.zone_id, detail: { driverId }, at: now });
}

/** GET /admin/fleets (cursor page) within the admin's zones. */
export async function listFleets(ex: Executor, who: Admin, input: { cursor?: string | undefined; limit: number; status?: string[] | undefined; country?: string | undefined; q?: string | undefined; total?: boolean | undefined; addressMissing?: boolean | undefined; vatUnknown?: boolean | undefined }) {
  let q = ex.selectFrom("fleets").selectAll();
  // v0.18.161 (adminListFilters.carZones): zoneId / zoneIds / country arrive as the narrowed admin's zones (narrowToZones).
  if (!who.zones.includes("*")) q = q.where("zone_id", "in", who.zones.length ? who.zones : ["-"]);
  if (input.status?.length) q = q.where("status", "in", input.status as never);
  if (input.country) q = q.where("country", "=", input.country);
  // v0.18.226 (contract.json#sellerDetails.adminList): only fleets with no address.
  if (input.addressMissing) q = q.where(sql<boolean>`btrim(coalesce(address, '')) = ''`);
  if (input.vatUnknown) q = q.where("vat_registered", "is", null);
  if (input.q) {
    const text = `%${input.q.trim().replace(/[%_\\]/g, "")}%`;
    q = q.where((eb) => eb.or([eb("name", "ilike", text), eb("org_number", "like", text), eb("code", "=", normalizeFleetCode(input.q!)), eb("fleet_id", "=", input.q!.trim())]));
  }
  // L78-S (v0.18.78 adminListFilters.total).
  const filtered = q;
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
    q = q.where(sql<boolean>`(created_at, fleet_id) < (${new Date(at!)}, ${id!})`);
  }
  const reading = q.orderBy("created_at", "desc").orderBy("fleet_id", "desc").limit(input.limit + 1).execute();
  // The page asked first; the count follows it (L78-S, listTotal.ts).
  const counting = firstPageTotal(ex, filtered, input);
  const rows = await reading;
  const page = rows.slice(0, input.limit);
  // SUP3 P7: 3 batched reads for the page, not 3 per fleet one after the other.
  const items = (await adminFleetViews(ex, page as unknown as FleetRow[])).map((view) => maskFleetView(view, who));
  const last = page[page.length - 1];
  return withTotal({ items, nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.created_at.toISOString()}|${last.fleet_id}`).toString("base64url") : null }, await totalAfterPage(counting));
}
