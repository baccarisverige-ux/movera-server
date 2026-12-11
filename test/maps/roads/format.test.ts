import { describe, expect, it } from "vitest";
import { HEADER_BYTES, parseRoadFile, RoadFileError, ROAD_LIMITS, serializeRoadData } from "../../../src/maps/roads/format.js";
import { fixtureBytes } from "../../support/roadFixture.js";

/**
 * Map cars on roads, security: a road file can place cars anywhere, so nothing in it is trusted. Every count, size and
 * index is checked before use; a bad file is refused with RoadFileError and can neither crash nor hang the server.
 */
const good = fixtureBytes();
const changed = (edit: (view: DataView, bytes: Uint8Array) => void): Uint8Array => {
  const copy = good.slice();
  edit(new DataView(copy.buffer), copy);
  return copy;
};
const counts = () => {
  const head = new DataView(good.buffer, good.byteOffset);
  return { n: head.getUint32(8, true), s: head.getUint32(12, true), m: head.getUint32(16, true), cells: head.getUint32(20, true) * head.getUint32(24, true), g: head.getUint32(28, true) };
};

describe("road file format", () => {
  it("reads back exactly what was written", () => {
    const data = parseRoadFile(good);
    expect(serializeRoadData(data)).toEqual(good);
    expect(data.nodeLat.length).toBe(counts().n);
    expect(data.adjTo.length).toBe(2 * data.segA.length);
    expect(good.byteLength % 4).toBe(0);
  });

  it("reads a file that sits at an odd offset inside a larger buffer", () => {
    const pool = new Uint8Array(good.byteLength + 7);
    pool.set(good, 3);
    expect(parseRoadFile(pool.subarray(3, 3 + good.byteLength)).segA.length).toBe(counts().s);
  });

  it("refuses a cut, padded or empty file", () => {
    expect(() => parseRoadFile(new Uint8Array(0))).toThrow(RoadFileError);
    expect(() => parseRoadFile(good.subarray(0, HEADER_BYTES - 1))).toThrow(/shorter/);
    expect(() => parseRoadFile(good.subarray(0, good.byteLength - 4))).toThrow(/header says/);
    expect(() => parseRoadFile(good.subarray(0, HEADER_BYTES))).toThrow(/header says/);
    const longer = new Uint8Array(good.byteLength + 4);
    longer.set(good);
    expect(() => parseRoadFile(longer)).toThrow(/header says/);
  });

  it("refuses a wrong magic or version", () => {
    expect(() => parseRoadFile(changed((v) => v.setUint32(0, 0x12345678, true)))).toThrow(/magic/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(4, 2, true)))).toThrow(/version 2/);
  });

  it("refuses counts past the limits before building any array", () => {
    expect(() => parseRoadFile(changed((v) => v.setUint32(8, ROAD_LIMITS.maxNodes + 1, true)))).toThrow(/node count/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(8, 0xffffffff, true)))).toThrow(/node count/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(12, 0xffffffff, true)))).toThrow(/segment count/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(12, 0, true)))).toThrow(/segment count/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(16, counts().m + 2, true)))).toThrow(/half-edge/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(20, 0xffff, true)))).toThrow(/grid/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(20, 0, true)))).toThrow(/grid/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(28, 0xffffffff, true)))).toThrow(/grid item/);
  });

  it("refuses bounds and cell sizes that make no sense", () => {
    expect(() => parseRoadFile(changed((v) => v.setInt32(32, v.getInt32(40, true) + 1, true)))).toThrow(/bounds/);
    expect(() => parseRoadFile(changed((v) => v.setInt32(40, 910_000_000, true)))).toThrow(/bounds/);
    expect(() => parseRoadFile(changed((v) => v.setInt32(48, 0, true)))).toThrow(/cell size/);
    expect(() => parseRoadFile(changed((v) => v.setInt32(52, -5, true)))).toThrow(/cell size/);
    expect(() => parseRoadFile(changed((v) => v.setInt32(48, 1, true)))).toThrow(/grid does not match/);
  });

  it("refuses an index that points outside its array", () => {
    const { n, s, m, cells } = counts();
    const adjOff = HEADER_BYTES + 8 * n;
    const adjTo = adjOff + 4 * (n + 1);
    const segA = adjTo + 4 * m;
    const segB = segA + 4 * s;
    const gridOff = segB + 4 * s;
    const gridSeg = gridOff + 4 * (cells + 1);
    expect(() => parseRoadFile(changed((v) => v.setUint32(adjTo + 8, n, true)))).toThrow(/adjTo\[2\] is out of range/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(adjTo, 0xffffffff, true)))).toThrow(/adjTo\[0\]/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(segB + 4, n + 7, true)))).toThrow(/segB\[1\]/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(segA, v.getUint32(segB, true), true)))).toThrow(/not ordered/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(adjOff, 1, true)))).toThrow(/adjOff does not start at 0/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(adjOff + 8, 0, true)))).toThrow(/adjOff goes down/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(adjOff + 4 * n, m - 1, true)))).toThrow(/adjOff (ends|goes down)/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(gridOff + 4 * cells, 0, true)))).toThrow(/gridOff/);
    expect(() => parseRoadFile(changed((v) => v.setUint32(gridSeg, s, true)))).toThrow(/gridSeg\[0\]/);
  });

  it("refuses a node outside the file's own bounds", () => {
    expect(() => parseRoadFile(changed((v) => v.setInt32(HEADER_BYTES, 0, true)))).toThrow(/node 0 is outside/);
    expect(() => parseRoadFile(changed((v) => v.setInt32(HEADER_BYTES + 4 * counts().n + 4, 1_800_000_000, true)))).toThrow(/node 1 is outside/);
  });

  it("never throws anything but RoadFileError on random damage, and never hangs", () => {
    let seed = 20261210;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const started = Date.now();
    for (let round = 0; round < 400; round++) {
      const copy = good.slice();
      for (let flips = 0; flips < 1 + Math.floor(random() * 4); flips++) copy[Math.floor(random() * copy.length)] = Math.floor(random() * 256);
      try {
        parseRoadFile(copy);
      } catch (error) {
        expect(error).toBeInstanceOf(RoadFileError);
      }
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
