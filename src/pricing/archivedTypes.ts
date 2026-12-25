import type { Executor } from "../db/db.js";

/**
 * contract.json#categoryCatalog: an archived car type is never quoted, offered or listed, whatever the pricing document
 * says (Undo or Restore can bring back a document from before the archive, where it was still on).
 */
export async function archivedTypes(ex: Executor): Promise<Set<string>> {
  const rows = await ex.selectFrom("categories").select("category_id").where("archived_at", "is not", null).execute();
  return new Set(rows.map((r) => r.category_id));
}
