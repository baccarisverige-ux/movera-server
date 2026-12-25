import type { Executor } from "../db/db.js";

/**
 * Contract 0.18.308 (contract.json#supportDesk.history; owner 2026-12-25): each time a staff member had a conversation,
 * from the audit lines of its commands. Staff only. What no line says is left out or "unknown", never a made-up time.
 */
type Ended = "left" | "ended" | "auto_freed" | "handed_over" | "taken_over" | "unknown";
type Turn = { adminId: string; from?: Date; until?: Date; ended?: Ended };
type Detail = { note?: string; from?: string; before?: string | null; after?: string | null; status?: string };
type Line = { admin_id: string | null; action: string; detail: unknown; at: Date };

const ACTIONS = ["ticket.claim", "ticket.takeover", "ticket.assign", "ticket.leave", "ticket.auto_free", "ticket.reply", "ticket.solve", "ticket.finish", "ticket.close", "ticket.note"];
/** v0.18.317 (contract.json#supportDesk.note): the actions whose line can hold a private note. */
const NOTED = new Set(["ticket.note", "ticket.solve"]);
const ENDS = new Set(["ticket.solve", "ticket.finish", "ticket.close"]);
const endsIt = (l: Line): boolean => ENDS.has(l.action) || (l.action === "ticket.reply" && ["resolved", "closed"].includes((l.detail as Detail).status ?? ""));

function turnsOf(lines: readonly Line[], holder: string | null): Turn[] {
  const turns: Turn[] = [];
  let now: Turn | undefined;
  const begin = (adminId: string, from?: Date) => turns.push((now = { adminId, ...(from ? { from } : {}) }));
  /** `had`: who the line says had it; without his own beginning he is here with an unknown one. */
  const end = (ended: Ended, at: Date, had?: string | null) => {
    if (had && now?.adminId !== had) {
      if (now) now.ended = "unknown";
      begin(had);
    }
    if (now) Object.assign(now, { until: at, ended });
    now = undefined;
  };
  for (const l of lines) {
    const d = l.detail as Detail;
    if (l.action === "ticket.claim" && l.admin_id) {
      if (now?.adminId === l.admin_id) continue;
      if (now) now.ended = "unknown";
      begin(l.admin_id, l.at);
    } else if (l.action === "ticket.takeover" && l.admin_id) {
      end("taken_over", l.at, d.from);
      begin(l.admin_id, l.at);
    } else if (l.action === "ticket.assign") {
      if (d.after && d.after === d.before) continue;
      if (d.before) end(d.after ? "handed_over" : "left", l.at, d.before);
      if (d.after) begin(d.after, l.at);
    } else if (l.action === "ticket.leave") end("left", l.at, l.admin_id);
    else if (l.action === "ticket.auto_free") end("auto_freed", l.at, d.before);
    else if (endsIt(l)) end("ended", l.at);
  }
  if (now && now.adminId !== holder) {
    now.ended = "unknown";
    now = undefined;
  }
  if (holder && !now) begin(holder);
  return turns;
}

export type EndedBy = { adminFirstName?: string; at?: string };

/** One ticket's history and private notes (staff who may open it only), and who ended it as far as the audit knows (for a ticket that ended before it was stored on it). */
export async function historyOf(ex: Executor, row: { ticket_id: string; created_at: Date; assigned_admin_id?: string | null }) {
  // From the ticket's creation on: the audit is read by its index on time.
  const lines: Line[] = await ex
    .selectFrom("admin_audit")
    .select(["admin_id", "action", "detail", "at"])
    .where("at", ">=", row.created_at)
    .where("target_type", "=", "ticket")
    .where("target_id", "=", row.ticket_id)
    .where("action", "in", ACTIONS)
    .orderBy("audit_id")
    .execute();
  const turns = turnsOf(lines, row.assigned_admin_id ?? null);
  const last = lines.filter(endsIt).at(-1);
  const noted = lines.filter((l) => NOTED.has(l.action) && (l.detail as Detail).note);
  const ids = [...new Set([...noted.flatMap((l) => l.admin_id ?? []), ...turns.map((t) => t.adminId), ...(last?.admin_id ? [last.admin_id] : [])])];
  const names = new Map(ids.length ? (await ex.selectFrom("admins").select(["admin_id", "first_name"]).where("admin_id", "in", ids).execute()).map((a) => [a.admin_id, a.first_name]) : []);
  const named = (id: string | null | undefined) => (id && names.get(id) ? { adminFirstName: names.get(id)! } : {});
  const endedBy: EndedBy = last ? { ...named(last.admin_id), at: last.at.toISOString() } : {};
  return {
    history: turns.map((t) => ({ ...named(t.adminId), ...(t.from ? { from: t.from.toISOString() } : {}), ...(t.until ? { until: t.until.toISOString() } : {}), ...(t.ended ? { ended: t.ended } : {}) })),
    endedBy,
    notes: noted.map((l) => ({ ...named(l.admin_id), at: l.at.toISOString(), text: (l.detail as Detail).note! })),
  };
}
