import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** v0.18.208 (migration 0161, Rule 21): categories.badge jsonb NULL (two seeds) and riders.ride_profile; additive only. */
let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("migration 0161", () => {
  it("old rows null except the two seeds", async () => {
    const rows = await database.db.selectFrom("categories").select(["category_id", "badge"]).orderBy("category_id").execute();
    const withBadge = rows.filter((r) => r.badge !== null).map((r) => r.category_id);
    expect(withBadge).toEqual(["economy", "priority"]);
    expect((rows.find((r) => r.category_id === "economy")!.badge as { colour: string }).colour).toBe("#111111");
  });
  it("riders.ride_profile text NOT NULL DEFAULT 'personal' with a check", async () => {
    const cols = await sql<{ data_type: string; is_nullable: string; column_default: string | null }>`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'riders' AND column_name = 'ride_profile'`.execute(database.db);
    expect(cols.rows[0]).toEqual({ data_type: "text", is_nullable: "NO", column_default: "'personal'::text" });
    await expect(sql`INSERT INTO riders (rider_id, phone, first_name, ride_profile) VALUES ('rdr_x', '+46700000999', 'X', 'company')`.execute(database.db)).rejects.toThrow();
  });
  it("down-safe: drops nothing, deletes nothing; seeds only fill an empty badge", () => {
    const text = readFileSync(new URL("../../migrations/0161_category_badge.sql", import.meta.url), "utf8");
    const statements = text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(statements).not.toMatch(/\b(DROP|DELETE|TRUNCATE)\b/i);
    for (const update of statements.match(/UPDATE[^;]*;/gi) ?? []) expect(update).toMatch(/badge IS NULL/);
  });
});
