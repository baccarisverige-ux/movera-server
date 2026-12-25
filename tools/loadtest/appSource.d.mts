// Types for appSource.mjs so its test type-checks (tsconfig has no allowJs).
import type { CadenceEntry } from "./cadences.mjs";
export function periodProblem(entry: CadenceEntry, text: string): string;
export function compareWithApps(dirs: { rider: string; driver: string }, ref?: string): { timers: number; problems: string[]; commits: Record<"rider" | "driver", string> };
