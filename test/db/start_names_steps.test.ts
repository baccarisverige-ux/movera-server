import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** The start of the real src/main.ts says in its log which database steps it applied, as `npm run migrate` does. */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
let database: TestDatabase;
let child: ChildProcess | undefined;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
});
afterAll(async () => {
  child?.kill("SIGKILL");
  await database.drop();
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Starts the server, waits until it is ready, stops it: every line it wrote. */
async function startAndStop(): Promise<string[]> {
  const port = await freePort();
  const started = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOVERA_ENV: "staging", HOST: "127.0.0.1", PORT: String(port), DATABASE_URL: database.url, MIGRATE_ON_START: "true", JWT_SECRET: "start-names-steps-secret".padEnd(48, "b") },
  });
  child = started;
  let out = "";
  for (const stream of [started.stdout, started.stderr]) stream.on("data", (data: Buffer) => (out += data.toString()));
  const gone = new Promise<void>((resolve) => started.once("close", () => resolve()));
  for (let i = 0; i < 400 && started.exitCode === null; i++) {
    if (await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.status === 200, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  expect(started.exitCode, out.slice(-2000)).toBeNull();
  started.kill("SIGTERM");
  await gone;
  return out.split("\n");
}

it("names the steps it applied, once; the next start says there was nothing to apply", async () => {
  const steps = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
  const first = await startAndStop();
  expect(first.filter((line) => line.startsWith("applied: "))).toEqual([`applied: ${steps.join(", ")}`]);
  const second = await startAndStop();
  expect(second.filter((line) => line.startsWith("applied: "))).toEqual([]);
  expect(second.filter((line) => line === "nothing to apply")).toHaveLength(1);
}, 90_000);
