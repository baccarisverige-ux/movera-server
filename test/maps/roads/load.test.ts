import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readEnv } from "../../../src/env.js";
import { sha256Hex } from "../../../src/maps/roads/format.js";
import { defaultManifest, loadRoads, readManifest } from "../../../src/maps/roads/load.js";
import { fixtureRoadsDir, town } from "../../support/roadFixture.js";

/**
 * Map cars on roads, security: road files are loaded only from ROADS_DIR, only when named in the repo's manifest and
 * only when the sha256 matches. A missing, changed or cut file turns the roads off for that area; the boot never fails.
 */
describe("loading road files", () => {
  it("loads the file the manifest names when its sha256 matches", () => {
    const { dir, manifest } = fixtureRoadsDir();
    const load = loadRoads(dir, manifest);
    expect(load.problems).toEqual([]);
    expect(load.loaded).toHaveLength(1);
    expect(load.loaded[0]).toMatchObject({ file: "fixture-town.bin", country: "SE", zones: ["Z001"], sourceDate: "2026-12-10", nodes: 61, segments: 95 });
    expect(load.attribution).toBe("© OpenStreetMap contributors");
    expect(load.roads.at(town(0, 0))?.nearest(town(10, 3), 40)?.meters).toBeCloseTo(3, 0);
  });

  it("is off without ROADS_DIR, and that is not a problem", () => {
    const { manifest } = fixtureRoadsDir();
    for (const dir of [undefined, ""]) {
      const load = loadRoads(dir, manifest);
      expect(load.roads.empty).toBe(true);
      expect(load.problems).toEqual([]);
    }
    const ENV = { MOVERA_ENV: "staging", DATABASE_URL: "postgres://localhost/movera", JWT_SECRET: "roads-dir-secret".padEnd(48, "s") };
    expect(readEnv({ ...ENV }).ROADS_DIR).toBeUndefined();
    expect(readEnv({ ...ENV, ROADS_DIR: "/data/roads" }).ROADS_DIR).toBe("/data/roads");
  });

  it("refuses a file whose bytes do not match the manifest: one changed byte, a cut file, another size", () => {
    const { dir, manifest } = fixtureRoadsDir();
    const path = join(dir, "fixture-town.bin");
    const good = readFileSync(path);
    const flipped = Buffer.from(good);
    flipped[flipped.length - 9] = flipped[flipped.length - 9]! ^ 1;
    writeFileSync(path, flipped);
    let load = loadRoads(dir, manifest);
    expect(load.roads.empty).toBe(true);
    expect(load.problems).toEqual([expect.stringMatching(/fixture-town\.bin does not match the manifest's sha256/)]);
    writeFileSync(path, good.subarray(0, good.length - 100));
    load = loadRoads(dir, manifest);
    expect(load.roads.empty).toBe(true);
    expect(load.problems[0]).toMatch(/bytes, the manifest says/);
    writeFileSync(path, good);
    expect(loadRoads(dir, manifest).roads.empty).toBe(false);
  });

  it("refuses a damaged file even when the manifest carries its new sha256", () => {
    const { dir, manifest } = fixtureRoadsDir();
    const path = join(dir, "fixture-town.bin");
    const bad = Buffer.from(readFileSync(path));
    // A neighbour index far out of range.
    bad.writeUInt32LE(0xfffffff0, 64 + 8 * 61 + 4 * 62);
    writeFileSync(path, bad);
    const load = loadRoads(dir, { ...manifest, files: [{ ...manifest.files[0]!, sha256: sha256Hex(bad) }] });
    expect(load.roads.empty).toBe(true);
    expect(load.problems[0]).toMatch(/adjTo\[0\] is out of range/);
  });

  it("reports a file that is not there and carries on with the others", () => {
    const { dir, manifest } = fixtureRoadsDir();
    const load = loadRoads(dir, { ...manifest, files: [{ ...manifest.files[0]!, file: "missing.bin" }, manifest.files[0]!] });
    expect(load.loaded.map((f) => f.file)).toEqual(["fixture-town.bin"]);
    expect(load.problems).toEqual([expect.stringMatching(/missing\.bin is not in ROADS_DIR/)]);
  });

  it("never reads outside ROADS_DIR and never uses a file the manifest does not name", () => {
    const { dir, manifest } = fixtureRoadsDir();
    const outside = mkdtempSync(join(tmpdir(), "movera-roads-outside-"));
    copyFileSync(join(dir, "fixture-town.bin"), join(outside, "evil.bin"));
    const asked: string[] = [];
    const read = (path: string): Uint8Array => {
      asked.push(path);
      return readFileSync(path);
    };
    for (const file of [`../${outside.split("/").pop()}/evil.bin`, join(outside, "evil.bin"), "sub/evil.bin", "evil.txt", ""]) {
      const load = loadRoads(dir, { ...manifest, files: [{ ...manifest.files[0]!, file }] }, read);
      expect(load.roads.empty).toBe(true);
      expect(load.problems[0]).toMatch(/manifest entry is not valid/);
    }
    expect(asked).toEqual([]);
    // A file in ROADS_DIR that the manifest does not name is never opened.
    copyFileSync(join(dir, "fixture-town.bin"), join(dir, "extra.bin"));
    loadRoads(dir, manifest, read);
    expect(asked).toEqual([join(dir, "fixture-town.bin")]);
  });

  it("treats a manifest that is not one as no files, with a problem", () => {
    const { dir } = fixtureRoadsDir();
    for (const bad of [null, "text", { version: 2, files: [] }, { version: 1, files: [{ file: "a.bin", sha256: "short", bytes: 1, country: "SE", zones: [], sourceDate: "x" }] }, { version: 1, files: [{ file: "a.bin", sha256: "0".repeat(64), bytes: 0, country: "SE", zones: [], sourceDate: "x" }] }]) {
      const load = loadRoads(dir, bad);
      expect(load.roads.empty).toBe(true);
      expect(load.problems.length).toBeGreaterThan(0);
    }
    expect(readManifest({ version: 1, files: [] })).toEqual({ manifest: { version: 1, attribution: "© OpenStreetMap contributors", files: [] }, problems: [] });
  });

  it("the manifest in the repo is valid", () => {
    const { manifest, problems } = readManifest(defaultManifest());
    expect(problems).toEqual([]);
    expect(manifest.attribution).toBe("© OpenStreetMap contributors");
    for (const f of manifest.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

/**
 * The real road files of the service zones are in the repo (data/roads, built by the "Road files" workflow): each
 * must match the manifest and pass every check, and a car in the middle of each zone must find a road.
 */
describe("the road files in the repo", () => {
  const load = loadRoads(fileURLToPath(new URL("../../../data/roads/", import.meta.url)));

  it("every file the manifest names is there, matches its sha256 and loads", () => {
    expect(load.problems).toEqual([]);
    expect(load.loaded.map((f) => `${f.file} ${f.country} ${f.zones.join(",")}`)).toEqual(["fr-paris.bin FR FR-PC", "se-stockholm.bin SE Z001", "tn-tunis.bin TN TN-TC"]);
    for (const f of load.loaded) {
      expect(f.sourceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(f.segments).toBeGreaterThan(100_000);
      expect(f.bytes).toBeLessThan(25 * 1024 * 1024);
    }
  });

  it("known streets are found: Sergels torg, Place de la Concorde, Avenue Habib Bourguiba", () => {
    for (const [lat, lng] of [[59.3326, 18.0649], [48.8656, 2.3212], [36.7998, 10.1802]] as const) {
      const graph = load.roads.at({ lat, lng });
      expect(graph).not.toBeNull();
      expect(graph!.nearest({ lat, lng }, 60)).not.toBeNull();
    }
    // Outside every zone: no graph.
    expect(load.roads.at({ lat: 57.7, lng: 11.97 })).toBeNull();
  });
});
