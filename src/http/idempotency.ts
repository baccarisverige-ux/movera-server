import { createHash, createHmac } from "node:crypto";
import { sql } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "./errors.js";

/**
 * Idempotency-Key (contract §1 Headers): every mutation sends one, 16–128 visible characters. The key is bound
 * to who sent it, the method, the concrete path and the body. The same key with the same request replays the
 * first answer; the same key with anything else is 409 conflict.
 *
 * The key row is written first, inside the command's own transaction. A second request with the same key
 * waits on that row until the first one finishes: if the first committed, the second replays its answer; if
 * it failed (any error rolls the whole transaction back, key row included), the second runs as new. Only
 * 2xx answers are kept, so a client can always retry after an error.
 *
 * Exception: POST /driver/location (S7 W2 Q114, owner "Yes, stop storing (Rec.)", contract v0.18.117
 * driverHome.locationSend.idempotencyKey). The key is checked with readIdempotencyKey (missing or not 16–128 characters:
 * 400) but never stored: a repeat runs again, is never replayed and never 409, also with another body. A resent batch is
 * safe on its own (drivers/service.ts: a fix that is not new writes no event; one GPS write per driver at a time).
 * Read-only POSTs take no key at all (contract §1). Nor does POST /admin/request-keys/settle (settleKey below): the key it
 * is about is in its body, and asking again is safe.
 */

export type Actor = "rider" | "driver" | "admin" | "system";

export type IdempotencyRequest = {
  actor: Actor;
  /** The signed-in rider/driver/admin id. */
  subjectId: string;
  /** The Idempotency-Key header as sent (undefined when missing). */
  key: string | undefined;
  method: string;
  /** The concrete path without the query string, e.g. /api/v1/trips/trp_…/cancel. */
  route: string;
  body: unknown;
  /** contract.json#driverBankDetails.beforeTyped.keyedHash: the body's stored hash is an HMAC with this key (a body that holds a bank number). */
  hashKey?: Buffer;
};

export type CommandResult<T> = { status: number; body: T };

const KEY = /^[\x21-\x7e]{16,128}$/;

export function readIdempotencyKey(header: string | string[] | undefined): string {
  if (header === undefined) throw badRequest("Send an Idempotency-Key header with every change.", "idempotency_key_missing");
  if (typeof header !== "string" || !KEY.test(header)) {
    throw badRequest("The Idempotency-Key must be 16 to 128 visible characters.", "idempotency_key_invalid");
  }
  return header;
}

/** JSON with object keys sorted at every level, so { a, b } and { b, a } hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`).join(",")}}`;
}

/**
 * LOC-9 (contract.json#sendAge.field): the driver app works out a place's age again for every send, so a retry carries a
 * larger location.ageAtSendMs and is still the same request. Only that one path is left out: `location` is where every
 * command with a stored key takes its place (Arrived, a stop's Arrived, cancel, go online); POST /driver/location
 * (fixes[]) stores no key at all. The place itself (lat, lng, accuracy, measuredAt) still counts.
 */
function withoutSendAge(body: unknown): unknown {
  const location = (body as { location?: unknown } | null | undefined)?.location;
  if (typeof location !== "object" || location === null || !("ageAtSendMs" in location)) return body;
  return { ...(body as object), location: { ...location, ageAtSendMs: undefined } };
}

export function bodyHash(body: unknown, key?: Buffer): string {
  return (key ? createHmac("sha256", key) : createHash("sha256")).update(canonicalJson(withoutSendAge(body))).digest("hex");
}

type KeyRow = Pick<IdempotencyRequest, "actor" | "subjectId" | "route"> & { key: string; method: string; hash: string };

/**
 * Takes the key for this request, or answers undefined when it is taken. A request in flight with the same key holds its
 * row: this WAITS until that one has committed (taken) or rolled back (free). status_code 0 marks "in progress"; the
 * row only survives a commit with the real answer written in.
 */
const claimKey = (trx: Trx, row: KeyRow) =>
  trx
    .insertInto("idempotency_keys")
    .values({ actor: row.actor, subject_id: row.subjectId, key: row.key, method: row.method, route: row.route, body_sha256: row.hash, status_code: 0, response: null })
    .onConflict((conflict) => conflict.columns(["actor", "subject_id", "key"]).doNothing())
    .returning("key")
    .executeTakeFirst();

/** The committed row of this person's own key. */
const keyRow = (ex: Executor, row: Pick<KeyRow, "actor" | "subjectId" | "key">) =>
  ex.selectFrom("idempotency_keys").selectAll().where("actor", "=", row.actor).where("subject_id", "=", row.subjectId).where("key", "=", row.key);

/**
 * Runs `work` once per key. `work` gets the open transaction and must do all its writes through it.
 * Returns `replayed: true` when the answer is the stored one from an earlier request.
 */
export async function runIdempotent<T>(
  db: Db,
  request: IdempotencyRequest,
  work: (trx: Trx) => Promise<CommandResult<T>>,
): Promise<CommandResult<T> & { replayed: boolean }> {
  const key = readIdempotencyKey(request.key);
  const method = request.method.toUpperCase();
  const hash = bodyHash(request.body, request.hashKey);

  return db.transaction().execute(async (trx) => {
    const claimed = await claimKey(trx, { actor: request.actor, subjectId: request.subjectId, key, method, route: request.route, hash });

    if (claimed === undefined) {
      const stored = await keyRow(trx, { actor: request.actor, subjectId: request.subjectId, key }).executeTakeFirstOrThrow();
      if (stored.method !== method || stored.route !== request.route || stored.body_sha256 !== hash) {
        throw new ApiError("conflict", "This Idempotency-Key was already used for a different request.", { reason: "idempotency_key_reused" });
      }
      return { status: stored.status_code, body: stored.response as T, replayed: true };
    }

    const result = await work(trx);
    if (result.status < 200 || result.status > 299) {
      throw new Error(`An idempotent command must answer 2xx or throw an ApiError; it answered ${result.status}.`);
    }
    await trx
      .updateTable("idempotency_keys")
      .set({ status_code: result.status, response: result.body === undefined ? null : JSON.stringify(result.body) })
      .where("actor", "=", request.actor)
      .where("subject_id", "=", request.subjectId)
      .where("key", "=", key)
      .execute();
    return { ...result, replayed: false };
  });
}

export type Settled = { outcome: "ran"; status: number; answer: unknown } | { outcome: "never_ran" } | { outcome: "let_go" } | { outcome: "too_old" };

/**
 * v0.18.359 (contract.json#settleRequestKey): what became of an earlier request of this person, by its key. The same claim
 * as runIdempotent, so a request in flight is waited for and only one of the two ever gets the key:
 * - the key is taken: `ran` with the stored answer as it is, or `let_go` when an earlier settle took it;
 * - the key is free: it is taken by a mark with the settle command's own method and route, so a first request that
 *   arrives later is refused (idempotency_key_reused): `never_ran`;
 * - the key is free but `mayTake` is false (its row could have been swept): `too_old`, nothing is written.
 * `first` is the earlier request's method and route, for the audit line.
 */
export async function settleKey(
  trx: Trx,
  ask: { actor: Actor; subjectId: string; key: string; method: string; route: string; mayTake: boolean },
): Promise<{ settled: Settled; first?: { method: string; route: string } }> {
  const key = readIdempotencyKey(ask.key);
  const own = { actor: ask.actor, subjectId: ask.subjectId, key };
  if (ask.mayTake && (await claimKey(trx, { ...own, method: ask.method, route: ask.route, hash: bodyHash(null) }))) {
    await trx.updateTable("idempotency_keys").set({ status_code: 200 }).where("actor", "=", own.actor).where("subject_id", "=", own.subjectId).where("key", "=", key).execute();
    return { settled: { outcome: "never_ran" } };
  }
  const stored = await keyRow(trx, own).executeTakeFirst();
  if (stored === undefined) {
    // Claimed by nobody yet taken: swept between the two statements (or not to be taken at all). Nothing can be said.
    return { settled: { outcome: "too_old" } };
  }
  if (stored.method === ask.method && stored.route === ask.route) return { settled: { outcome: "let_go" } };
  return { settled: { outcome: "ran", status: stored.status_code, answer: stored.response }, first: { method: stored.method, route: stored.route } };
}

/**
 * Q120 follow-up SF-2: whether a committed answer is already stored for this request's key (a plain read, no lock,
 * no transaction). A command that does slow work BEFORE runIdempotent (a road route) skips that work when this is
 * true: runIdempotent will replay the stored answer, or refuse a reused key, without running the work. Rows being
 * written by a request still in flight are not seen (not committed yet); runIdempotent decides those as always.
 */
export async function hasStoredAnswer(ex: Executor, request: Pick<IdempotencyRequest, "actor" | "subjectId" | "key">): Promise<boolean> {
  if (request.key === undefined) return false;
  const row = await ex.selectFrom("idempotency_keys").select("status_code").where("actor", "=", request.actor).where("subject_id", "=", request.subjectId).where("key", "=", request.key).executeTakeFirst();
  return row !== undefined;
}

/**
 * Keys are kept for a day (long enough for any app retry), then swept by a timer. S4 0.14b: `limit` = at most that many
 * keys in one statement (the housekeeping timer comes back soon while more are left).
 */
export async function sweepIdempotencyKeys(ex: Executor, olderThan: Date, limit?: number): Promise<number> {
  let query = ex.deleteFrom("idempotency_keys").where("created_at", "<", olderThan);
  if (limit !== undefined) {
    query = query.where((eb) =>
      eb(eb.refTuple("actor", "subject_id", "key"), "in", eb.selectFrom("idempotency_keys").select(["actor", "subject_id", "key"]).where("created_at", "<", olderThan).limit(limit).$asTuple("actor", "subject_id", "key")),
    );
  }
  const result = await query.executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Used by tests to look inside the store. */
export async function countIdempotencyKeys(db: Db): Promise<number> {
  const row = await sql<{ n: string }>`SELECT count(*) AS n FROM idempotency_keys`.execute(db);
  return Number(row.rows[0]?.n ?? 0);
}
