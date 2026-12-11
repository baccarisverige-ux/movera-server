import { deflateSync } from "node:zlib";

/**
 * A tiny .osm.pbf writer for tests (the reader is src/maps/roads/pbf.ts): dense nodes and ways only, one block of
 * each, zlib-packed, the layout Geofabrik extracts use. Not a general writer.
 */
const varint = (value: number): number[] => {
  const out: number[] = [];
  let v = value;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const zigzag = (v: number): number => (v >= 0 ? v * 2 : -v * 2 - 1);
const bytesField = (no: number, body: number[] | Uint8Array): number[] => [...varint(no * 8 + 2), ...varint(body.length), ...body];
const intField = (no: number, value: number): number[] => [...varint(no * 8), ...varint(value)];
const packedSigned = (no: number, values: number[]): number[] => bytesField(no, values.flatMap((v) => varint(zigzag(v))));
const packedUnsigned = (no: number, values: number[]): number[] => bytesField(no, values.flatMap((v) => varint(v)));
const delta = (values: number[]): number[] => values.map((v, i) => v - (i === 0 ? 0 : values[i - 1]!));

function block(type: string, data: number[], raw = false): Uint8Array {
  const payload = Uint8Array.from(data);
  const blob = Uint8Array.from(raw ? bytesField(1, payload) : [...intField(2, payload.length), ...bytesField(3, deflateSync(payload))]);
  const header = Uint8Array.from([...bytesField(1, [...new TextEncoder().encode(type)]), ...intField(3, blob.length)]);
  const out = new Uint8Array(4 + header.length + blob.length);
  new DataView(out.buffer).setUint32(0, header.length, false);
  out.set(header, 4);
  out.set(blob, 4 + header.length);
  return out;
}

export type PbfNode = { id: number; lat: number; lng: number };
export type PbfWay = { id: number; refs: number[]; tags: Record<string, string> };

export function writePbf(nodes: PbfNode[], ways: PbfWay[], options: { replicationSeconds?: number; rawBlobs?: boolean; waysFirst?: boolean } = {}): Uint8Array {
  const strings = [""];
  const stringId = (s: string): number => {
    let i = strings.indexOf(s);
    if (i < 0) i = strings.push(s) - 1;
    return i;
  };
  const sorted = [...nodes].sort((a, b) => a.id - b.id);
  // Granularity 100 (the default): values are 1e-7 degrees.
  const dense = [...packedSigned(1, delta(sorted.map((n) => n.id))), ...packedSigned(8, delta(sorted.map((n) => Math.round(n.lat * 1e7)))), ...packedSigned(9, delta(sorted.map((n) => Math.round(n.lng * 1e7))))];
  const nodeGroup = bytesField(2, bytesField(2, dense));
  const wayGroup = bytesField(
    2,
    ways.flatMap((w) => bytesField(3, [...intField(1, w.id), ...packedUnsigned(2, Object.keys(w.tags).map(stringId)), ...packedUnsigned(3, Object.values(w.tags).map(stringId)), ...packedSigned(8, delta(w.refs))])),
  );
  const table = () => bytesField(1, strings.flatMap((s) => bytesField(1, [...new TextEncoder().encode(s)])));
  const head = block("OSMHeader", [...bytesField(4, [...new TextEncoder().encode("OsmSchema-V0.6")]), ...bytesField(4, [...new TextEncoder().encode("DenseNodes")]), ...(options.replicationSeconds ? intField(32, options.replicationSeconds) : [])], options.rawBlobs);
  const nodeBlock = block("OSMData", [...bytesField(1, []), ...nodeGroup], options.rawBlobs);
  const wayBlock = block("OSMData", [...table(), ...wayGroup], options.rawBlobs);
  const parts = options.waysFirst ? [head, wayBlock, nodeBlock] : [head, nodeBlock, wayBlock];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
