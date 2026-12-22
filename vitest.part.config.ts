import { defineConfig } from "vitest/config";
import full from "./vitest.config.js";

/**
 * One part of the suite in CI (.github/workflows/ci.yml, job "tests"): the same tests and settings as vitest.config.ts.
 * Only the coverage floors are left out, because one part alone never reaches them. They are checked on all parts
 * together with vitest.config.ts itself, in the job "coverage".
 */
export default defineConfig({
  ...full,
  test: { ...full.test, coverage: { ...full.test?.coverage, provider: "v8", thresholds: undefined } },
});
