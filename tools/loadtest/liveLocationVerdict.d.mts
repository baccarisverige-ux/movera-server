// Types for liveLocationVerdict.mjs so its test type-checks (tsconfig has no allowJs).
export type LoadReport = {
  pass: boolean;
  states: Record<string, { endpoints: Record<string, { count: number }> }>;
  status: Record<string, number>;
  errors: Record<string, number>;
  toolLagMs: { p95: number | null };
  latencyFromPlannedMs: { p95: number | null };
  timerEdgeMs?: number;
  timers: Record<string, import("./timerCheck.mjs").TimerRow>;
  extra: Record<string, number>;
};
export const BAR: Readonly<Record<string, number>>;
export function liveSends(report: LoadReport): number;
export function verdict(off: LoadReport, on: LoadReport, bar?: Readonly<Record<string, number>>): { pass: boolean; checks: { name: string; ok: boolean; got: unknown; bar: unknown }[]; shown: { timers: { off: LoadReport["timers"]; on: LoadReport["timers"] }; oldCallCountCheck: { off: boolean; on: boolean; why: string } }; p95: { off: number | null; on: number | null } };
export function edgeUse(report: LoadReport): { used: number; visits: number; share: number; edgeMs: number };
