import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { cleanName, nameKey } from "./names.js";

/** v0.18.178 (contract.json#carCatalogue): the catalogue reads, the admin's add / rename / hide, and the vehicle ids check. */

export const CAR_ATTRIBUTION = "Contains data from the European Environment Agency (EEA), CO2 monitoring of new passenger cars, CC BY 4.0.";
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "sv", { sensitivity: "base" });

/** Grows on every change: the newest updated_at of both tables, in milliseconds (0 when empty). */
export async function catalogueVersion(ex: Executor): Promise<number> {
  const row = await sql<{ v: string | null }>`SELECT floor(extract(epoch FROM greatest((SELECT max(updated_at) FROM car_makes), (SELECT max(updated_at) FROM car_models))) * 1000)::bigint::text AS v`.execute(ex);
  return Number(row.rows[0]?.v ?? 0);
}

type MakeRow = { make_id: string; name: string; hidden: boolean; source: "eea" | "admin"; updated_at: Date };
type ModelRow = MakeRow & { model_id: string };
const MAKE_COLS = ["make_id", "name", "hidden", "source", "updated_at"] as const;
const MODEL_COLS = ["model_id", "make_id", "name", "hidden", "source", "updated_at"] as const;

/** GET /driver/car-catalogue: rows that are not hidden, by name. */
export async function driverCatalogue(ex: Executor) {
  const makes = await ex.selectFrom("car_makes").select(MAKE_COLS).where("hidden", "=", false).execute();
  const models = await ex.selectFrom("car_models").select(MODEL_COLS).where("hidden", "=", false).execute();
  const of = new Map<string, Array<{ modelId: string; name: string }>>();
  for (const m of models) (of.get(m.make_id) ?? of.set(m.make_id, []).get(m.make_id)!).push({ modelId: m.model_id, name: m.name });
  return {
    version: await catalogueVersion(ex),
    attribution: CAR_ATTRIBUTION,
    makes: makes.sort(byName).map((m) => ({ makeId: m.make_id, name: m.name, models: (of.get(m.make_id) ?? []).sort(byName) })),
  };
}

const adminModel = (m: ModelRow) => ({ modelId: m.model_id, name: m.name, hidden: m.hidden, source: m.source, updatedAt: m.updated_at.toISOString() });
const adminMake = (m: MakeRow, models: ModelRow[]) => ({ makeId: m.make_id, name: m.name, hidden: m.hidden, source: m.source, updatedAt: m.updated_at.toISOString(), models: models.sort(byName).map(adminModel) });

/** GET /admin/car-catalogue: everything, hidden rows included. */
export async function adminCatalogue(ex: Executor) {
  const makes = await ex.selectFrom("car_makes").select(MAKE_COLS).execute();
  const models = await ex.selectFrom("car_models").select(MODEL_COLS).execute();
  return {
    version: await catalogueVersion(ex),
    attribution: CAR_ATTRIBUTION,
    makes: makes.sort(byName).map((m) => adminMake(m, models.filter((d) => d.make_id === m.make_id))),
  };
}

/** A strictly newer stamp than the row's (two changes in one millisecond still move the version). */
const bump = (at: Date) => sql<Date>`greatest(${at}::timestamptz, updated_at + interval '1 millisecond')`;
const existsError = (what: "make" | "model", row: { id: string; hidden: boolean }) =>
  new ApiError("conflict", `This ${what} is already in the catalogue${row.hidden ? " (hidden)" : ""}.`, { reason: `${what}_exists`, details: [row.id, row.hidden ? "hidden" : "shown"] });

export async function addMake(ex: Executor, rawName: string, at: Date) {
  const name = cleanName(rawName);
  const same = await ex.selectFrom("car_makes").select(["make_id", "hidden"]).where("name_key", "=", nameKey(name)).executeTakeFirst();
  if (same) throw existsError("make", { id: same.make_id, hidden: same.hidden });
  const makeId = `a-${randomUUID()}`;
  await ex.insertInto("car_makes").values({ make_id: makeId, name, name_key: nameKey(name), source: "admin", created_at: at, updated_at: at }).execute();
  return adminMake(await ex.selectFrom("car_makes").select(MAKE_COLS).where("make_id", "=", makeId).executeTakeFirstOrThrow(), []);
}

export async function addModel(ex: Executor, makeId: string, rawName: string, at: Date) {
  const make = await ex.selectFrom("car_makes").select("make_id").where("make_id", "=", makeId).forUpdate().executeTakeFirst();
  if (!make) throw new ApiError("not_found", "No such make.", { reason: "make_not_found" });
  const name = cleanName(rawName);
  const same = await ex.selectFrom("car_models").select(["model_id", "hidden"]).where("make_id", "=", makeId).where("name_key", "=", nameKey(name)).executeTakeFirst();
  if (same) throw existsError("model", { id: same.model_id, hidden: same.hidden });
  const modelId = `a-${randomUUID()}`;
  await ex.insertInto("car_models").values({ model_id: modelId, make_id: makeId, name, name_key: nameKey(name), source: "admin", created_at: at, updated_at: at }).execute();
  return adminModel(await ex.selectFrom("car_models").select(MODEL_COLS).where("model_id", "=", modelId).executeTakeFirstOrThrow());
}

/** Rename and / or hide: the catalogue only; the make/model strings stored on cars are never changed (GM condition 6). */
export async function updateMake(ex: Executor, makeId: string, body: { name?: string; hidden?: boolean }, at: Date) {
  const row = await ex.selectFrom("car_makes").select(MAKE_COLS).where("make_id", "=", makeId).forUpdate().executeTakeFirst();
  if (!row) throw new ApiError("not_found", "No such make.", { reason: "make_not_found" });
  const name = body.name !== undefined ? cleanName(body.name) : undefined;
  if (name !== undefined && nameKey(name) !== nameKey(row.name)) {
    const same = await ex.selectFrom("car_makes").select(["make_id", "hidden"]).where("name_key", "=", nameKey(name)).executeTakeFirst();
    if (same) throw existsError("make", { id: same.make_id, hidden: same.hidden });
  }
  await ex.updateTable("car_makes").set({ ...(name !== undefined ? { name, name_key: nameKey(name) } : {}), ...(body.hidden !== undefined ? { hidden: body.hidden } : {}), updated_at: bump(at) }).where("make_id", "=", makeId).execute();
  const models = await ex.selectFrom("car_models").select(MODEL_COLS).where("make_id", "=", makeId).execute();
  return { before: row, view: adminMake(await ex.selectFrom("car_makes").select(MAKE_COLS).where("make_id", "=", makeId).executeTakeFirstOrThrow(), models) };
}

export async function updateModel(ex: Executor, modelId: string, body: { name?: string; hidden?: boolean }, at: Date) {
  const row = await ex.selectFrom("car_models").select(MODEL_COLS).where("model_id", "=", modelId).forUpdate().executeTakeFirst();
  if (!row) throw new ApiError("not_found", "No such model.", { reason: "model_not_found" });
  const name = body.name !== undefined ? cleanName(body.name) : undefined;
  if (name !== undefined && nameKey(name) !== nameKey(row.name)) {
    const same = await ex.selectFrom("car_models").select(["model_id", "hidden"]).where("make_id", "=", row.make_id).where("name_key", "=", nameKey(name)).executeTakeFirst();
    if (same) throw existsError("model", { id: same.model_id, hidden: same.hidden });
  }
  await ex.updateTable("car_models").set({ ...(name !== undefined ? { name, name_key: nameKey(name) } : {}), ...(body.hidden !== undefined ? { hidden: body.hidden } : {}), updated_at: bump(at) }).where("model_id", "=", modelId).execute();
  return { before: row, view: adminModel(await ex.selectFrom("car_models").select(MODEL_COLS).where("model_id", "=", modelId).executeTakeFirstOrThrow()) };
}

/**
 * POST /driver/vehicles (contract.json#carCatalogue.vehicleIds): with a makeId the stored make is the catalogue name
 * (hidden rows count: an old app cache); a modelId must belong to that make. No ids = the typed text, trimmed.
 */
export async function resolveCarNames(ex: Executor, input: { make: string; model: string; makeId?: string | null; modelId?: string | null }) {
  const typed = { make: cleanName(input.make), model: cleanName(input.model) };
  if (typed.make.length === 0 || typed.model.length === 0 || typed.make.length > 80 || typed.model.length > 80) throw badRequest("Make and model are 1-80 characters.", "invalid_body");
  if (!input.makeId) {
    if (input.modelId) throw badRequest("A model from the list needs its make from the list.", "unknown_model");
    return { ...typed, make_id: null, model_id: null };
  }
  const make = await ex.selectFrom("car_makes").select(["make_id", "name"]).where("make_id", "=", input.makeId).executeTakeFirst();
  if (!make) throw badRequest("That make is not in the catalogue.", "unknown_make");
  if (!input.modelId) return { make: make.name, model: typed.model, make_id: make.make_id, model_id: null };
  const model = await ex.selectFrom("car_models").select(["model_id", "name"]).where("model_id", "=", input.modelId).where("make_id", "=", make.make_id).executeTakeFirst();
  if (!model) throw badRequest("That model is not in the catalogue for this make.", "unknown_model");
  return { make: make.name, model: model.name, make_id: make.make_id, model_id: model.model_id };
}
