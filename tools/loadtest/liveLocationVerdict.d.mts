// Types for liveLocationVerdict.mjs so its test type-checks (tsconfig has no allowJs).
export type LoadReport = {
  pass: boolean;
  states: Record<string, { endpoints: Record<string, { count: number }> }>;
  status: Record<string, number>;
  errors: Record<string, number>;
  toolLagMs: { p95: number | null };
  latencyFromPlannedMs: { p95: number | null };
  timers?: Record<string, { spans: number; due: number; sent: number; atOneRate: number }>;
  extra: Record<string, number>;
};
export const BAR: Readonly<Record<string, number>>;
export function liveSends(report: LoadReport): number;
export function verdict(off: LoadReport, on: LoadReport, bar?: Readonly<Record<string, number>>): { pass: boolean; checks: { name: string; ok: boolean; got: unknown; bar: unknown }[]; shown: { tooManyRequests: { off: Record<string, number>; on: Record<string, number> }; timers: { off: NonNullable<LoadReport["timers"]>; on: NonNullable<LoadReport["timers"]> } }; p95: { off: number | null; on: number | null } };
