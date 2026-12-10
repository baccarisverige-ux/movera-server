/* global URL, console */
// Writes fixture-town.osm.json: a small made-up town round Sergels torg for the road-graph tests (no OpenStreetMap
// data in it). Run: node test/fixtures/roads/make_fixture.mjs. Metres are east (x) / north (y) of the centre.
//  - a street grid 1.2 km x 1.2 km, a street every 200 m, shape points every 100 m (thinned away by the build);
//  - the west avenue (x = -600) is oneway northbound; a curved road leaves the north-east corner and ends blind;
//  - a 60 m cul-de-sac north of (0, 600); a lone 150 m road 2.5 km east (too short to walk 100 m on);
//  - dropped by the build: a service road, a private road, a footway, a road under construction.
import { writeFileSync } from "node:fs";

const CENTRE = { lat: 59.3326, lng: 18.0649 };
const M = 111_320;
const at = (x, y) => ({ lat: Number((CENTRE.lat + y / M).toFixed(7)), lon: Number((CENTRE.lng + x / (M * Math.cos((CENTRE.lat * Math.PI) / 180))).toFixed(7)) });

const nodes = new Map();
let nextId = 1000;
const node = (x, y) => {
  const key = `${Math.round(x * 10)}:${Math.round(y * 10)}`;
  if (!nodes.has(key)) nodes.set(key, { type: "node", id: nextId++, ...at(x, y) });
  return nodes.get(key).id;
};
const ways = [];
let wayId = 5000;
const way = (points, tags) => ways.push({ type: "way", id: wayId++, nodes: points.map(([x, y]) => node(x, y)), tags });

const line = (from, to, step = 100) => {
  const n = Math.round(Math.hypot(to[0] - from[0], to[1] - from[1]) / step);
  return Array.from({ length: n + 1 }, (_v, i) => [from[0] + ((to[0] - from[0]) * i) / n, from[1] + ((to[1] - from[1]) * i) / n]);
};
for (let y = -600; y <= 600; y += 200) way(line([-600, y], [600, y]), { highway: y === 0 ? "primary" : "residential", name: `Street ${y}` });
for (let x = -600; x <= 600; x += 200) way(line([x, -600], [x, 600]), { highway: x === 0 ? "secondary" : "residential", name: `Avenue ${x}`, ...(x === -600 ? { oneway: "yes" } : {}) });
// The curved road: a quarter circle of radius 300 m from the north-east corner, ending blind.
way(Array.from({ length: 10 }, (_v, i) => [600 + 300 * Math.sin((i * 10 * Math.PI) / 180), 900 - 300 * Math.cos((i * 10 * Math.PI) / 180)]), { highway: "tertiary", name: "Curve" });
way([[0, 600], [0, 660]], { highway: "residential", name: "Cul-de-sac" });
way(line([2500, 0], [2650, 0], 50), { highway: "unclassified", name: "Lone road" });
way([[100, 0], [100, 80]], { highway: "service", name: "Car park" });
way([[300, 200], [300, 280]], { highway: "residential", access: "private", name: "Private" });
way([[-100, -100], [100, 100]], { highway: "footway" });
way([[-300, 0], [-300, 90]], { highway: "construction" });

const document = { note: "Made-up test town (test/fixtures/roads/make_fixture.mjs); not OpenStreetMap data.", centre: CENTRE, elements: [...nodes.values(), ...ways] };
writeFileSync(new URL("./fixture-town.osm.json", import.meta.url), `${JSON.stringify(document)}\n`);
console.log(`${nodes.size} nodes, ${ways.length} ways`);
