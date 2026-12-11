import { closeSync, openSync, readSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { keptWay, type Box, type OsmWay } from "./build.js";

/**
 * Map cars on roads: a small reader for OpenStreetMap .osm.pbf extracts (Geofabrik), for the build script only. No
 * dependency: protobuf is read by hand, blobs are zlib or raw. One pass over the file: the nodes inside the box are
 * kept in typed arrays (ids, positions), then every kept road (build.ts keptWay) is given with its nodes' positions.
 * Extracts list all nodes before the ways; a file that does not is refused.
 */
type Field = { no: number; wire: number; value: number; bytes?: Uint8Array };

class Reader {
  at = 0;
  constructor(readonly b: Uint8Array, readonly end = b.length) {}

  get more(): boolean {
    return this.at < this.end;
  }

  /** An unsigned varint as a number (exact to 2^53; OSM ids and offsets are far below). */
  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.at >= this.end) throw new Error("pbf: a number runs past the end");
      const byte = this.b[this.at++]!;
      result += (byte & 0x7f) * scale;
      if (byte < 0x80) return result;
      scale *= 128;
    }
    throw new Error("pbf: a number is too long");
  }

  /** A zigzag-coded signed varint. */
  signed(): number {
    const v = this.varint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }

  field(): Field {
    const key = this.varint();
    const no = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) return { no, wire, value: this.varint() };
    if (wire === 2) {
      const length = this.varint();
      if (this.at + length > this.end) throw new Error("pbf: a field runs past the end");
      const bytes = this.b.subarray(this.at, this.at + length);
      this.at += length;
      return { no, wire, value: length, bytes };
    }
    if (wire === 5) {
      this.at += 4;
      return { no, wire, value: 0 };
    }
    if (wire === 1) {
      this.at += 8;
      return { no, wire, value: 0 };
    }
    throw new Error(`pbf: wire type ${wire} is not supported`);
  }
}

/** Sorted node ids with positions (1e-7 degrees), found by binary search. */
class NodeStore {
  private ids = new Float64Array(1 << 16);
  private lat = new Int32Array(1 << 16);
  private lng = new Int32Array(1 << 16);
  size = 0;
  private sorted = true;

  add(id: number, lat: number, lng: number): void {
    if (this.size === this.ids.length) {
      const grow = <T extends Float64Array | Int32Array>(a: T): T => {
        const next = new (a.constructor as new (n: number) => T)(a.length * 2);
        next.set(a);
        return next;
      };
      this.ids = grow(this.ids);
      this.lat = grow(this.lat);
      this.lng = grow(this.lng);
    }
    if (this.size > 0 && id <= this.ids[this.size - 1]!) this.sorted = false;
    this.ids[this.size] = id;
    this.lat[this.size] = lat;
    this.lng[this.size] = lng;
    this.size += 1;
  }

  /** Called once, before the first way: ids not in order are sorted (extracts are in order already). */
  seal(): void {
    if (this.sorted) return;
    const order = Array.from({ length: this.size }, (_v, i) => i).sort((a, b) => this.ids[a]! - this.ids[b]!);
    const ids = new Float64Array(this.size);
    const lat = new Int32Array(this.size);
    const lng = new Int32Array(this.size);
    order.forEach((from, to) => {
      ids[to] = this.ids[from]!;
      lat[to] = this.lat[from]!;
      lng[to] = this.lng[from]!;
    });
    this.ids = ids;
    this.lat = lat;
    this.lng = lng;
    this.sorted = true;
  }

  get(id: number): { id: number; lat: number; lng: number } | null {
    let lo = 0;
    let hi = this.size - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.ids[mid]!;
      if (v === id) return { id, lat: this.lat[mid]! / 1e7, lng: this.lng[mid]! / 1e7 };
      if (v < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }
}

function packed(bytes: Uint8Array | undefined, signed: boolean): number[] {
  if (bytes === undefined) return [];
  const r = new Reader(bytes);
  const out: number[] = [];
  while (r.more) out.push(signed ? r.signed() : r.varint());
  return out;
}

export type PbfResult = { nodesKept: number; waysSeen: number; waysKept: number; sourceDate: number };

/** Largest blob the reader accepts (the format's own limit is 32 MiB per blob). */
const MAX_BLOB = 64 * 1024 * 1024;

/**
 * Reads the extract at `path`: keeps the nodes inside `box`, and calls `onWay` for every kept road with the positions
 * of its nodes (null for a node outside the box). `sourceDate` is the extract's replication date as yyyymmdd, 0 if none.
 */
export function readPbf(path: string, box: Box, onWay: (way: OsmWay) => void): PbfResult {
  const fd = openSync(path, "r");
  const nodes = new NodeStore();
  const south = Math.floor(box.south * 1e7);
  const north = Math.ceil(box.north * 1e7);
  const west = Math.floor(box.west * 1e7);
  const east = Math.ceil(box.east * 1e7);
  const keepNode = (id: number, lat: number, lng: number): void => {
    if (lat >= south && lat <= north && lng >= west && lng <= east) nodes.add(id, lat, lng);
  };
  let waysStarted = false;
  let waysSeen = 0;
  let waysKept = 0;
  let sourceDate = 0;
  const readExact = (length: number): Uint8Array | null => {
    const out = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const n = readSync(fd, out, got, length - got, null);
      if (n === 0) {
        if (got === 0) return null;
        throw new Error("pbf: the file ends inside a block");
      }
      got += n;
    }
    return out;
  };

  const primitiveBlock = (data: Uint8Array): void => {
    const r = new Reader(data);
    const strings: string[] = [];
    const groups: Uint8Array[] = [];
    let granularity = 100;
    let latOffset = 0;
    let lngOffset = 0;
    const text = new TextDecoder();
    while (r.more) {
      const f = r.field();
      if (f.no === 1 && f.bytes) {
        const table = new Reader(f.bytes);
        while (table.more) {
          const s = table.field();
          if (s.no === 1 && s.bytes) strings.push(text.decode(s.bytes));
        }
      } else if (f.no === 2 && f.bytes) groups.push(f.bytes);
      else if (f.no === 17) granularity = f.value;
      else if (f.no === 19) latOffset = f.value;
      else if (f.no === 20) lngOffset = f.value;
    }
    // Positions in 1e-7 degrees: 1e-9 * (offset + granularity * value) * 1e7.
    const e7 = (offset: number, value: number): number => Math.round((offset + granularity * value) / 100);
    for (const group of groups) {
      const g = new Reader(group);
      while (g.more) {
        const f = g.field();
        if (f.no === 2 && f.bytes) {
          // DenseNodes: ids and positions delta-coded.
          if (waysStarted) throw new Error("pbf: nodes after ways (not a sorted extract)");
          const d = new Reader(f.bytes);
          let ids: number[] = [];
          let lats: number[] = [];
          let lngs: number[] = [];
          while (d.more) {
            const x = d.field();
            if (x.no === 1) ids = packed(x.bytes, true);
            else if (x.no === 8) lats = packed(x.bytes, true);
            else if (x.no === 9) lngs = packed(x.bytes, true);
          }
          if (ids.length !== lats.length || ids.length !== lngs.length) throw new Error("pbf: dense nodes do not line up");
          let id = 0;
          let lat = 0;
          let lng = 0;
          for (let i = 0; i < ids.length; i++) {
            id += ids[i]!;
            lat += lats[i]!;
            lng += lngs[i]!;
            keepNode(id, e7(latOffset, lat), e7(lngOffset, lng));
          }
        } else if (f.no === 1 && f.bytes) {
          if (waysStarted) throw new Error("pbf: nodes after ways (not a sorted extract)");
          const d = new Reader(f.bytes);
          let id = 0;
          let lat = 0;
          let lng = 0;
          while (d.more) {
            const x = d.field();
            if (x.no === 1) id = x.value % 2 === 0 ? x.value / 2 : -(x.value + 1) / 2;
            else if (x.no === 8) lat = x.value % 2 === 0 ? x.value / 2 : -(x.value + 1) / 2;
            else if (x.no === 9) lng = x.value % 2 === 0 ? x.value / 2 : -(x.value + 1) / 2;
          }
          keepNode(id, e7(latOffset, lat), e7(lngOffset, lng));
        } else if (f.no === 3 && f.bytes) {
          if (!waysStarted) {
            waysStarted = true;
            nodes.seal();
          }
          waysSeen += 1;
          const w = new Reader(f.bytes);
          let keys: number[] = [];
          let vals: number[] = [];
          let refs: Uint8Array | undefined;
          while (w.more) {
            const x = w.field();
            if (x.no === 2) keys = packed(x.bytes, false);
            else if (x.no === 3) vals = packed(x.bytes, false);
            else if (x.no === 8) refs = x.bytes;
          }
          const tags: Record<string, string> = {};
          for (let i = 0; i < keys.length && i < vals.length; i++) tags[strings[keys[i]!] ?? ""] = strings[vals[i]!] ?? "";
          if (!keptWay(tags)) continue;
          let id = 0;
          const points = packed(refs, true).map((delta) => nodes.get((id += delta)));
          if (points.some((p) => p !== null)) {
            waysKept += 1;
            onWay({ tags, points });
          }
        }
      }
    }
  };

  try {
    for (;;) {
      const lengthBytes = readExact(4);
      if (lengthBytes === null) break;
      const headerLength = new DataView(lengthBytes.buffer).getUint32(0, false);
      if (headerLength > 64 * 1024) throw new Error("pbf: a block header is too large");
      const header = new Reader(readExact(headerLength) ?? new Uint8Array());
      let type = "";
      let size = 0;
      while (header.more) {
        const f = header.field();
        if (f.no === 1 && f.bytes) type = new TextDecoder().decode(f.bytes);
        else if (f.no === 3) size = f.value;
      }
      if (size > MAX_BLOB) throw new Error("pbf: a block is too large");
      const blob = new Reader(readExact(size) ?? new Uint8Array());
      let data: Uint8Array | undefined;
      while (blob.more) {
        const f = blob.field();
        if (f.no === 1 && f.bytes) data = f.bytes;
        else if (f.no === 3 && f.bytes) data = inflateSync(f.bytes, { maxOutputLength: MAX_BLOB });
        else if (f.no >= 4 && f.no <= 7 && f.bytes) throw new Error("pbf: this extract is not zlib-packed (lzma / lz4 / zstd are not supported)");
      }
      if (data === undefined) throw new Error("pbf: a block has no data");
      if (type === "OSMHeader") {
        const h = new Reader(data);
        while (h.more) {
          const f = h.field();
          // osmosis_replication_timestamp: seconds since 1970.
          if (f.no === 32 && f.value > 0) {
            const day = new Date(f.value * 1000);
            sourceDate = day.getUTCFullYear() * 10_000 + (day.getUTCMonth() + 1) * 100 + day.getUTCDate();
          }
        }
      } else if (type === "OSMData") primitiveBlock(data);
    }
  } finally {
    closeSync(fd);
  }
  return { nodesKept: nodes.size, waysSeen, waysKept, sourceDate };
}
