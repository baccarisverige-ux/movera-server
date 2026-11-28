/**
 * v0.18.178 (contract.json#carCatalogue.ids, plan GM condition 4). slug: the id of a seed row ("Škoda" -> skoda,
 * "Prius+" -> prius-plus, "ID.4" -> id-4). nameKey: one make (or model of a make) per key, case- and accent-insensitive.
 */
export function slug(name: string): string {
  return name.replace(/\+/g, " plus ").normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-zA-Z0-9]+/g, " ").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function nameKey(name: string): string {
  return name.replace(/\+/g, " plus ").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The stored string: trimmed, inner runs of spaces made one. */
export const cleanName = (name: string) => name.trim().replace(/\s+/g, " ");
