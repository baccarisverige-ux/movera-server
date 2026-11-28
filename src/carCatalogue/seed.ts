import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { nameKey, slug } from "./names.js";

/**
 * v0.18.178 (contract.json#carCatalogue.seed; plan GM conditions 3 + 4): the starter rows ship in the image
 * (data/car-catalogue, Dockerfile) and are inserted at boot right after migrate (main.ts, same MIGRATE_ON_START gate).
 * One transaction under an advisory lock; skipped when the manifest's hash is already in car_catalogue_seed_runs.
 * INSERT ... ON CONFLICT (id) DO NOTHING: a re-seed only adds ids it has never seen and never writes name or hidden of
 * an existing row, so an admin rename or hide is never undone. The ids are written in the file (never computed here)
 * and are checked: makeId = slug(name), modelId = makeId + "." + slug(model), all unique. Rows are never deleted (Rule 21).
 * Any problem throws: the transaction rolls back and the server does not start.
 */

export const CAR_CATALOGUE_DIR = new URL("../../data/car-catalogue/", import.meta.url);
const LOCK_KEY = 178_0145;

type SeedFile = { makes: Array<{ makeId: string; name: string; models: Array<{ modelId: string; name: string }> }> };
type Manifest = { files: Record<string, string>; makes: number; models: number };
export type CarSeedResult = { skipped: boolean; makes: number; models: number; manifestSha: string };

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Reads and checks the data set (checksums, counts, ids). Throws on any problem. */
export function loadCarCatalogue(dir: URL = CAR_CATALOGUE_DIR): { manifestSha: string; makes: SeedFile["makes"] } {
  const manifestText = readFileSync(new URL("manifest.json", dir), "utf8");
  const manifest = JSON.parse(manifestText) as Manifest;
  const makes: SeedFile["makes"] = [];
  for (const [file, expected] of Object.entries(manifest.files)) {
    const body = readFileSync(new URL(file, dir));
    if (sha(body) !== expected) throw new Error(`car catalogue seed: ${file} checksum does not match manifest.json`);
    makes.push(...(JSON.parse(body.toString("utf8")) as SeedFile).makes);
  }
  const ids = new Set<string>();
  const keys = new Set<string>();
  let models = 0;
  for (const make of makes) {
    if (make.makeId !== slug(make.name)) throw new Error(`car catalogue seed: ${make.makeId} is not slug("${make.name}")`);
    if (ids.has(make.makeId) || keys.has(nameKey(make.name))) throw new Error(`car catalogue seed: ${make.makeId} twice`);
    ids.add(make.makeId);
    keys.add(nameKey(make.name));
    const modelKeys = new Set<string>();
    for (const model of make.models) {
      if (model.modelId !== `${make.makeId}.${slug(model.name)}`) throw new Error(`car catalogue seed: ${model.modelId} is not ${make.makeId}.slug("${model.name}")`);
      if (ids.has(model.modelId) || modelKeys.has(nameKey(model.name))) throw new Error(`car catalogue seed: ${model.modelId} twice`);
      ids.add(model.modelId);
      modelKeys.add(nameKey(model.name));
      models += 1;
    }
  }
  if (makes.length !== manifest.makes || models !== manifest.models) throw new Error(`car catalogue seed: ${makes.length} makes / ${models} models, manifest.json says ${manifest.makes} / ${manifest.models}`);
  return { manifestSha: sha(manifestText), makes };
}

export async function seedCarCatalogue(db: Db, dir: URL = CAR_CATALOGUE_DIR): Promise<CarSeedResult> {
  const { manifestSha, makes } = loadCarCatalogue(dir);
  const models = makes.reduce((n, m) => n + m.models.length, 0);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`.execute(trx);
    const done = await trx.selectFrom("car_catalogue_seed_runs").select("manifest_sha").where("manifest_sha", "=", manifestSha).executeTakeFirst();
    if (done) return { skipped: true, makes: makes.length, models, manifestSha };
    const now = new Date();
    // A make an admin already added by hand under the same name keeps his row: the seed's row is skipped (no second key).
    await trx.insertInto("car_makes")
      .values(makes.map((m) => ({ make_id: m.makeId, name: m.name, name_key: nameKey(m.name), source: "eea" as const, updated_at: now })))
      .onConflict((oc) => oc.doNothing()).execute();
    const present = new Set((await trx.selectFrom("car_makes").select("make_id").execute()).map((r) => r.make_id));
    const rows = makes.filter((m) => present.has(m.makeId)).flatMap((m) => m.models.map((d) => ({ model_id: d.modelId, make_id: m.makeId, name: d.name, name_key: nameKey(d.name), source: "eea" as const, updated_at: now })));
    for (let k = 0; k < rows.length; k += 200) await trx.insertInto("car_models").values(rows.slice(k, k + 200)).onConflict((oc) => oc.doNothing()).execute();
    await trx.insertInto("car_catalogue_seed_runs").values({ manifest_sha: manifestSha, makes: makes.length, models }).execute();
    return { skipped: false, makes: makes.length, models, manifestSha };
  });
}
