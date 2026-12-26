#!/usr/bin/env node
// Asks the route server 300 routes and 300 matches, 8 at a time, and shows what it answers. Node 20+, no packages.
//   node measure.mjs <base url> <routes|matches|show> <work dir>
// The points are public places (stations, airports, squares) moved by a fixed made-up distance. No person's data.
import { readFileSync, writeFileSync } from "node:fs";

const [base, what, dir] = process.argv.slice(2);
// [lat, lng]
const AREAS = {
  "Ile-de-France": [
    [48.8443, 2.3744], [48.8809, 2.3553], [48.8412, 2.3209], [49.0097, 2.5479], [48.7262, 2.3652], [48.8918, 2.2380],
    [48.8049, 2.1204], [48.8674, 2.7836], [48.5396, 2.6554], [48.4040, 2.7016], [48.9606, 2.8788], [49.0353, 2.0798],
    [48.4349, 2.1622], [48.9906, 1.7167], [48.5589, 3.2994], [48.9366, 2.3574],
  ],
  "Stockholm county": [
    [59.3303, 18.0586], [59.6498, 17.9300], [59.3544, 17.9416], [59.3195, 18.0722], [59.4027, 17.9443], [59.3703, 18.0037],
    [59.3098, 18.1640], [59.4441, 18.0710], [59.1955, 17.6252], [59.7580, 18.7010], [58.9030, 17.9480], [59.2010, 17.8290],
    [59.6190, 17.7230], [59.4790, 18.3040], [59.2437, 18.0930], [59.1640, 18.1390],
  ],
  "Tunis, Ariana, Ben Arous": [
    [36.7950, 10.1805], [36.8510, 10.2272], [36.7992, 10.1706], [36.8625, 10.1956], [36.8528, 10.3233], [36.8782, 10.3247],
    [36.8185, 10.3050], [36.7531, 10.2189], [36.7294, 10.3360], [36.8093, 10.1340], [36.9100, 10.1870], [36.8990, 10.1890],
    [36.7000, 10.4130], [36.6710, 10.1560], [36.8320, 10.2350], [37.0270, 10.0560],
  ],
};
let seed = 20261226;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const moved = ([lat, lng], km) => [lat + ((random() - 0.5) * 2 * km) / 111, lng + ((random() - 0.5) * 2 * km) / 70];
const text = (p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`;

async function ask(path) {
  const started = performance.now();
  const response = await fetch(base + path, { signal: AbortSignal.timeout(60_000) });
  const body = await response.json();
  return { ms: performance.now() - started, body };
}
async function eightAtATime(jobs) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } }));
  return out;
}
const times = (answers) => {
  const t = answers.map((a) => a.ms).sort((a, b) => a - b);
  return `middle ${t[Math.floor(t.length / 2)].toFixed(0)} ms, 95 of 100 within ${t[Math.floor(t.length * 0.95)].toFixed(0)} ms, slowest ${t.at(-1).toFixed(0)} ms`;
};
const codes = (answers) => JSON.stringify(answers.reduce((n, a) => ({ ...n, [a.body.code]: (n[a.body.code] ?? 0) + 1 }), {}));
const stepsOf = (parts) => parts.flatMap((r) => r.legs.flatMap((l) => l.steps));
const facts = (steps) => {
  const has = (f) => steps.filter(f).length;
  return `${steps.length} steps: with street name ${has((s) => s.name)}, road number ${has((s) => s.ref)}, turn kind ${has((s) => s.maneuver?.type)}, roundabout or rotary ${has((s) => /roundabout|rotary/.test(s.maneuver.type))} (exit number on ${has((s) => s.maneuver.exit)}), lanes ${has((s) => s.intersections.some((i) => i.lanes))}`;
};
const steppedRoute = (from, to) => ask(`/route/v1/driving/${text(from)};${text(to)}?overview=full&geometries=geojson&steps=true`);

// Without `waypoints` every point of the line is a stop: OSRM then gives a depart and an arrive step at each of them.
const matchPath = (line, throughOnly, radius) => `/match/v1/driving/${line.map(([lng, lat]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(";")}?steps=true&geometries=geojson&overview=full${throughOnly ? `&waypoints=0;${line.length - 1}` : ""}${radius ? `&radiuses=${line.map(() => radius).join(";")}` : ""}`;

if (what === "routes") {
  const jobs = [];
  for (const [area, places] of Object.entries(AREAS)) for (let i = 0; i < 100; i++) {
    const from = moved(places[i % places.length], 0.8);
    const to = moved(places[(i * 7 + 3 + Math.floor(i / places.length)) % places.length], 0.8);
    jobs.push(async () => ({ area, ...(await steppedRoute(from, to)) }));
  }
  const started = performance.now();
  const answers = await eightAtATime(jobs);
  console.log(`300 routes, 8 at a time: ${codes(answers)} in ${((performance.now() - started) / 1000).toFixed(1)} s; ${times(answers)}`);
  const lines = [];
  for (const area of Object.keys(AREAS)) {
    const good = answers.filter((a) => a.area === area && a.body.code === "Ok");
    const routes = good.map((a) => a.body.routes[0]);
    const km = routes.map((r) => r.distance / 1000).sort((a, b) => a - b);
    const snap = Math.max(...good.flatMap((a) => a.body.waypoints.map((w) => w.distance)));
    console.log(`  ${area}: ${good.length} Ok, middle ${km[Math.floor(km.length / 2)].toFixed(1)} km, longest ${km.at(-1).toFixed(1)} km, together ${km.reduce((a, b) => a + b, 0).toFixed(1)} km and ${(routes.reduce((a, r) => a + r.duration, 0) / 3600).toFixed(2)} h; a point was moved at most ${snap.toFixed(0)} m to a road`);
    console.log(`    ${facts(stepsOf(routes))}`);
    // Lines for the matches: every second point of the road line, at most 100 of them, at least 50.
    const usable = routes.map((r) => r.geometry.coordinates).filter((c) => c.length >= 100);
    for (let i = 0; i < 100; i++) {
      const c = usable[i % usable.length];
      const from = Math.floor(random() * Math.max(1, c.length - 200));
      lines.push({ area, line: c.slice(from).filter((_, n) => n % 2 === 0).slice(0, 50 + Math.floor(random() * 51)) });
    }
  }
  writeFileSync(`${dir}/lines.json`, JSON.stringify(lines));
  if (answers.some((a) => a.body.code !== "Ok")) process.exitCode = 1;
}

if (what === "matches") {
  const lines = JSON.parse(readFileSync(`${dir}/lines.json`, "utf8")).filter((l) => l.line.length >= 50);
  const answers = await eightAtATime(lines.map(({ area, line }) => async () => ({
    area, points: line.length,
    ...(await ask(matchPath(line, true))),
  })));
  console.log(`${answers.length} matches of 50 to 100 points, 8 at a time: ${codes(answers)}; ${times(answers)}`);
  for (const area of Object.keys(AREAS)) {
    const good = answers.filter((a) => a.area === area && a.body.code === "Ok");
    const whole = good.filter((a) => a.body.matchings.length === 1 && a.body.tracepoints.every(Boolean));
    const off = good.flatMap((a) => a.body.tracepoints.filter(Boolean).map((t) => t.distance));
    console.log(`  ${area}: ${good.length} Ok, ${whole.length} of them in one piece with every point used; a point was moved at most ${Math.max(...off).toFixed(1)} m`);
    console.log(`    ${facts(stepsOf(good.flatMap((a) => a.body.matchings)))}`);
  }
  const { line } = lines[0];
  const kinds = async (through) => { const { body } = await ask(matchPath(line, through)); return body.code === "Ok" ? stepsOf(body.matchings).map((x) => x.maneuver.type).reduce((n, t) => ({ ...n, [t]: (n[t] ?? 0) + 1 }), {}) : body.code; };
  console.log(`  one line of ${line.length} points, steps by kind: with waypoints=first;last ${JSON.stringify(await kinds(true))}; without it ${JSON.stringify(await kinds(false))}`);
  // NoMatch is an answer, not a fault of the server: it is counted above and every such line is looked at here.
  const metres = ([a, b], [c, d]) => Math.hypot((c - a) * 111_320 * Math.cos((b * Math.PI) / 180), (d - b) * 111_320);
  for (const [i, a] of answers.entries()) {
    if (a.body.code === "Ok") continue;
    const { line: l } = lines[i];
    const gaps = l.slice(1).map((p, n) => metres(l[n], p));
    const again = [];
    for (const radius of [10, 25]) again.push(`${radius} m: ${(await ask(matchPath(l, true, radius))).body.code}`);
    console.log(`  ${a.body.code} in ${a.area}: ${l.length} points, ${(gaps.reduce((x, y) => x + y, 0) / 1000).toFixed(1)} km, longest gap ${Math.max(...gaps).toFixed(0)} m, shortest ${Math.min(...gaps).toFixed(1)} m, from ${l[0]} to ${l.at(-1)}; every second point left out: ${(await ask(matchPath(l.filter((_, n) => n % 2 === 0), true))).body.code}; asked again with a wider search, ${again.join(", ")}`);
  }
  if (answers.length < 300 || answers.some((a) => !["Ok", "NoMatch"].includes(a.body.code))) process.exitCode = 1;
}

if (what === "show") {
  for (const [area, places] of Object.entries(AREAS)) {
    const steps = [];
    for (let i = 1; i < places.length; i++) steps.push(...stepsOf((await steppedRoute(places[0], places[i])).body.routes ?? []));
    const roundabout = steps.find((s) => s.maneuver.exit && s.name && s.intersections.some((i) => i.lanes)) ?? steps.find((s) => s.maneuver.exit && s.name);
    const lanes = steps.find((s) => s.maneuver.type === "turn" && s.name && s.intersections[0].lanes);
    for (const [title, step] of [["a step with a roundabout exit", roundabout], ["a turn with lanes", lanes]]) {
      if (!step) { console.log(`${area}, ${title}: none found`); continue; }
      const short = { ...step, geometry: `(line of ${step.geometry.coordinates.length} points)`, intersections: step.intersections.filter((i) => i.lanes).slice(0, 1) };
      console.log(`${area}, ${title}:\n${JSON.stringify(short)}`);
    }
  }
  const outside = { Lyon: [45.7600, 4.8600], Goteborg: [57.7089, 11.9735], Uppsala: [59.8586, 17.6460], Sfax: [34.7350, 10.7680], Berlin: [52.5251, 13.3694] };
  for (const [name, point] of Object.entries(outside)) {
    const { body } = await steppedRoute(point, [point[0] + 0.02, point[1] + 0.02]);
    console.log(`outside, ${name} to a point 2.5 km away: code ${body.code}, moved ${body.waypoints?.map((w) => `${(w.distance / 1000).toFixed(1)} km`).join(" and ")}, route ${body.routes?.[0].distance} m`);
    const limited = (await ask(`/route/v1/driving/${text(point)};${text([point[0] + 0.02, point[1] + 0.02])}?radiuses=500;500`)).body;
    console.log(`  the same with radiuses=500;500: code ${limited.code} (${limited.message ?? ""})`);
  }
  const between = (await steppedRoute(AREAS["Ile-de-France"][0], AREAS["Stockholm county"][0])).body;
  console.log(`from Paris to Stockholm: code ${between.code} (${between.message ?? ""}) ${between.routes ? `${between.routes[0].distance} m` : ""}`);
}
