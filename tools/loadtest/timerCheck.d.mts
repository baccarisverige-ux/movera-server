// Types for timerCheck.mjs so its test type-checks (tsconfig has no allowJs).
import type { CadenceEntry } from "./cadences.mjs";
export type TimerRow = { visits: number; due: number; sent: number; calls: number; edge: number; problems: string[] };
export const EDGE_MS: number;
export function timerKey(e: CadenceEntry): string;
export function plannedTicks(entry: CadenceEntry, from: number, end: number, answers?: [number, number][]): number[];
export class TimerCheck {
  constructor(edgeMs?: number);
  stopped(app: string, key: string, span: { from: number; end: number; sent: number; answers?: [number, number][] }): void;
  report(stayMs: Map<string, number>, requests: Map<string, number>): Record<string, TimerRow>;
}
