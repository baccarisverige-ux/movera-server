/**
 * v0.18.209 (contract.json#moveraCredit.taximeter.setting): the check of CountryRules.moveraCredit.taximeterLine when a
 * country_rules document is saved. No imports (the settings service checks a document with it).
 */
/** Why a country_rules document's taximeterLine is refused (400 invalid_request taximeter_needs_credit), or null. */
export function taximeterLineProblem(document: unknown): { message: string; reason: string } | null {
  const mc = (document as { moveraCredit?: { enabled?: unknown; taximeterLine?: unknown } } | null)?.moveraCredit;
  const line = mc?.taximeterLine;
  if (line === undefined) return null;
  if (line === null || typeof line !== "object" || Array.isArray(line) || Object.keys(line).some((k) => k !== "enabled") || typeof (line as { enabled?: unknown }).enabled !== "boolean") {
    return { message: "taximeterLine must be { enabled: true | false }.", reason: "invalid_document" };
  }
  if ((line as { enabled: boolean }).enabled && mc?.enabled !== true) {
    return { message: "Switch the Movera credit on before the taximeter line.", reason: "taximeter_needs_credit" };
  }
  return null;
}
