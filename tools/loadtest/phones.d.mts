// Types for phones.mjs so test/tools/timer_check.test.ts type-checks (tsconfig has no allowJs).
export class RiderPhone {}
export function leaveAll(phones: Iterable<RiderPhone>, clock: { now(): number }): void;
export class DriverPhone {}
