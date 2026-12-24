/* global process, console, Response, URL, URLSearchParams, setTimeout, Headers */
// A FAKE Stripe for local load tests only (the card round of the stress test). Loaded into the started server with
// `node --import ./tools/loadtest/fakeStripe.mjs dist/main.js`: every fetch to https://api.stripe.com/v1/ is answered here,
// in memory; nothing leaves the machine and no key is real (the server gets dummy sk_test_/pk_test_/whsec_ values that
// only switch its card code on). Stripe's rules that matter for money are kept: a payment intent is captured at most
// once and never above its hold, a cancelled one cannot be captured, the same Idempotency-Key gives the same answer.
// The state is read by the load tool over http://127.0.0.1:$FAKE_STRIPE_PORT/state (counts of every attempt, so a
// second capture of one intent, or a hold left open, can be found after the run).
import http from "node:http";

const PORT = Number(process.env.FAKE_STRIPE_PORT ?? "0");
// Never next to a real key: any Stripe value already in the environment stops the server here.
for (const k of ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET"]) {
  if (process.env[k]) throw new Error(`fakeStripe: ${k} is already set; the fake runs only without any Stripe key`);
}
// Dummy test-mode values: they only switch the card code on; every call to api.stripe.com is answered below.
// Built here, never written whole in a file (no key-shaped text in the repository): "fake" padded to the usual length.
const dummy = (prefix) => [prefix, "loadtestfake".padEnd(24, "0")].join("_");
process.env.STRIPE_SECRET_KEY = dummy(["sk", "test"].join("_"));
process.env.STRIPE_PUBLISHABLE_KEY = dummy(["pk", "test"].join("_"));
process.env.STRIPE_WEBHOOK_SECRET = dummy("whsec");
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = dummy("whsec") + "1";
const DELAY = [20, 80]; // ms, as a near Stripe answers
const intents = new Map(); // id -> intent
const refunds = new Map();
const byKey = new Map(); // idempotency key -> { status, body }
const S = { calls: {}, captureAttempts: {}, captureRefused: [], cancelAfterCapture: [], holdsMade: 0 };
let n = 0;
const id = (p) => `${p}_fake${(++n).toString(36).padStart(8, "0")}`;
const now = () => Math.floor(Date.now() / 1000);
const count = (k) => (S.calls[k] = (S.calls[k] ?? 0) + 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": id("req") } });
const error = (status, code, message) => json(status, { error: { type: "invalid_request_error", code, message } });
const metaOf = (form) => Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v]));
const view = (pi) => ({ object: "payment_intent", ...pi, latest_charge: pi.status === "succeeded" ? { id: `ch_${pi.id}`, amount_refunded: pi.amount_refunded ?? 0, currency: pi.currency } : null });

function route(method, path, query, form) {
  const [a, b, c] = path.split("/");
  if (a === "customers" && method === "POST") return json(200, { id: id("cus"), object: "customer" });
  if (a === "customers" && method === "DELETE") return json(200, { id: b, deleted: true });
  if (a === "payment_methods" && method === "GET") return json(200, { id: b, object: "payment_method", type: "card", customer: null, card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } });
  if (a === "payment_methods" && c === "detach") return json(200, { id: b, customer: null });
  if (a === "balance") return json(200, { available: [{ currency: "sek", amount: 100_000_000 }, { currency: "eur", amount: 100_000_000 }] });
  if (a === "payment_intents" && method === "POST" && !b) {
    const manual = form.get("capture_method") === "manual";
    const pi = { id: id("pi"), amount: Number(form.get("amount")), currency: form.get("currency"), customer: form.get("customer"), payment_method: form.get("payment_method"), capture_method: manual ? "manual" : "automatic", status: manual ? "requires_capture" : "succeeded", amount_received: manual ? 0 : Number(form.get("amount")), created: now(), metadata: metaOf(form) };
    if (manual) {
      S.holdsMade++;
      pi.capture_before = now() + 7 * 86_400;
    }
    intents.set(pi.id, pi);
    count(manual ? "hold" : "charge");
    return json(200, view(pi));
  }
  if (a === "payment_intents" && method === "GET" && b === "search") {
    const m = /metadata\['op'\]:'([^']*)'/.exec(query.get("query") ?? "");
    const found = [...intents.values()].filter((p) => m && p.metadata?.op === m[1]);
    return json(200, { object: "search_result", data: found.slice(0, 1).map(view), has_more: false });
  }
  if (a === "payment_intents" && method === "GET" && !b) {
    const gte = Number(query.get("created[gte]") ?? 0);
    const lte = Number(query.get("created[lte]") ?? Infinity);
    const all = [...intents.values()].filter((p) => p.created >= gte && p.created <= lte).sort((x, y) => (x.id < y.id ? 1 : -1));
    const after = query.get("starting_after");
    const from = after ? all.findIndex((p) => p.id === after) + 1 : 0;
    const page = all.slice(from, from + Number(query.get("limit") ?? 10));
    return json(200, { object: "list", data: page.map(view), has_more: from + page.length < all.length });
  }
  if (a === "payment_intents" && b) {
    const pi = intents.get(b);
    if (!pi) return error(404, "resource_missing", `No such payment_intent: '${b}'`);
    if (method === "GET") return json(200, view(pi));
    if (c === "capture") {
      S.captureAttempts[b] = (S.captureAttempts[b] ?? 0) + 1;
      count("capture");
      const amount = Number(form.get("amount_to_capture") ?? pi.amount);
      if (pi.status !== "requires_capture") {
        S.captureRefused.push({ id: b, status: pi.status });
        return error(400, "payment_intent_unexpected_state", `This PaymentIntent could not be captured because it has a status of ${pi.status}.`);
      }
      if (amount > pi.amount) return error(400, "amount_too_large", "The amount to capture is above the authorized amount.");
      pi.status = "succeeded";
      pi.amount_received = amount;
      return json(200, view(pi));
    }
    if (c === "cancel") {
      count("cancel");
      if (pi.status === "succeeded") {
        S.cancelAfterCapture.push(b);
        return error(400, "payment_intent_unexpected_state", "You cannot cancel this PaymentIntent because it has a status of succeeded.");
      }
      pi.status = "canceled";
      return json(200, view(pi));
    }
  }
  if (a === "refunds" && method === "POST") {
    const pi = intents.get(form.get("payment_intent"));
    if (!pi || pi.status !== "succeeded") return error(400, "charge_not_refundable", "Nothing to refund.");
    const amount = Number(form.get("amount") ?? pi.amount_received - (pi.amount_refunded ?? 0));
    if ((pi.amount_refunded ?? 0) + amount > pi.amount_received) return error(400, "charge_already_refunded", "Charge has already been refunded.");
    pi.amount_refunded = (pi.amount_refunded ?? 0) + amount;
    const r = { id: id("re"), object: "refund", payment_intent: pi.id, amount, status: "succeeded", metadata: metaOf(form) };
    refunds.set(r.id, r);
    count("refund");
    return json(200, r);
  }
  if (a === "refunds" && method === "GET" && b) return refunds.has(b) ? json(200, refunds.get(b)) : error(404, "resource_missing", "No such refund");
  if (a === "refunds" && method === "GET") return json(200, { object: "list", data: [...refunds.values()].filter((r) => r.payment_intent === query.get("payment_intent")), has_more: false });
  count(`unknown ${method} ${a}`);
  return error(400, "fake_unknown", `The fake Stripe has no ${method} ${path}`);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.origin !== "https://api.stripe.com") return realFetch(input, init);
  await sleep(DELAY[0] + Math.random() * (DELAY[1] - DELAY[0]));
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers ?? {});
  const key = headers.get("idempotency-key");
  const form = new URLSearchParams(typeof init.body === "string" ? init.body : "");
  const path = url.pathname.replace(/^\/v1\//, "");
  if (key && byKey.has(`${method} ${path} ${key}`)) {
    const was = byKey.get(`${method} ${path} ${key}`);
    count("idempotent_replay");
    return new Response(was.body, { status: was.status, headers: { "content-type": "application/json", "idempotent-replayed": "true" } });
  }
  const res = route(method, path, url.searchParams, form);
  if (key) byKey.set(`${method} ${path} ${key}`, { status: res.status, body: await res.clone().text() });
  return res;
};

if (PORT) {
  http
    .createServer((req, res) => {
      if (req.url !== "/state") return res.writeHead(404).end();
      const list = [...intents.values()];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...S, intents: list.map((p) => ({ id: p.id, status: p.status, amount: p.amount, received: p.amount_received, refunded: p.amount_refunded ?? 0, tripId: p.metadata?.tripId ?? null, purpose: p.metadata?.purpose ?? null })) }));
    })
    .listen(PORT, "127.0.0.1");
  console.error(`fake Stripe state on 127.0.0.1:${PORT}`);
}
