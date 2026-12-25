// Types for counts.mjs so test/tools/timer_check.test.ts type-checks (tsconfig has no allowJs).
export class Counter {
  request(app: string, state: string, id: string, r: { status: number; lagMs?: number }): void;
  report(): import("./simulate.mjs").PhoneReport;
}
