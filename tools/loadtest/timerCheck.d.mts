// Types for timerCheck.mjs so its test type-checks (tsconfig has no allowJs).
import type { CadenceEntry } from "./cadences.mjs";
export type TimerRow = { visits: number; due: number; sent: number; calls: number; edge: { visit: number; msBeforeEnd: number }[]; problems: string[] };
export function timerKey(e: CadenceEntry): string;
export function plannedTicks(entry: CadenceEntry, from: number, end: number, answers?: [number, number][]): number[];
export class TimerCheck {
  stopped(app: string, key: string, span: { from: number; end: number; ticks: number[]; answers?: [number, number][] }): void;
  report(stayMs: Map<string, number>, requests: Map<string, number>, edgeMs?: number): Record<string, TimerRow>;
}
