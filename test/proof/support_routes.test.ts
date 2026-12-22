import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureAlertSweep } from "../../src/alerts/detector.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { buildWorkerConfig } from "../../src/jobs/workerConfig.js";
import type { PushMessage } from "../../src/push/fcm.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { seedTestPhones } from "../../src/auth/testPhones.js";
import { bookAndAccept, drive, Driver, fakeOsrm, newKey, PLACES, Rider, Sim, type Admin, type Json, type Res, type Stream } from "../e2e/harness.js";

/**
 * PROOF ONLY, never merged: every message route between rider / driver and support, in both directions, over real HTTP
 * against one local server with its own database. Google's push service is a stand-in that keeps what it was given.
 *
 * A red test here is a route that does not do what the person or the staff needs (the message names the step). A step
 * the contract itself says is not there is not red; it is written down as GAP with the contract's place.
 * PROOF_OUT=<folder> writes the table and the raw output.
 */

const TOPICS = ["ride_dispute", "help", "lost_item", "payment", "account", "safety", "other"] as const;
type Lang = "sv" | "fr" | "en";
const REPLY_TITLE: Record<Lang, string> = { sv: "Svar från Movera Support", fr: "Réponse de Movera Support", en: "Reply from Movera Support" };
// Numbers kept for fiction (UK 07700 900xxx, France 01 99 00 xx xx): no real subscriber.
const UK = "+447700900123";
const FR = "+33199000001";
const UK_DRIVER = "+447700900124";
// Sweden's range for fiction (PTS 070-1740605..99), after the six test numbers.
const SE_DRIVER = "+46701740620";

type Check = { step: string; ok: boolean; saw: string; contract?: string };
type Row = { route: string; sent: string; alert: string; admin: string; answer: string; checks: Check[] };
const rows: Row[] = [];

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let push: PushDispatcher;
const pushed: PushMessage[] = [];
let riderSv: Rider, riderFr: Rider, riderNew: Rider;
let driver: Driver, driver2: Driver, blocked: Driver;
/** All zones / a support agent of Stockholm / a support agent of Paris. */
let owner: Admin, se: Admin, fr: Admin;
const live = new Map<string, Stream>();
let rideTrip: string;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-10-26T09:00:00Z") });
  await seedTestPhones(sim.db, [UK, FR, UK_DRIVER, SE_DRIVER]);
  // The real server's own job handlers (src/main.ts): the harness' small worker has none for the alert sweep and the
  // bulk send, so with it every route would look like "no alert".
  const { handlers } = buildWorkerConfig((sim.app as unknown as { router: Parameters<typeof buildWorkerConfig>[0] }).router, { timerLanes: 1, dispatchLanes: 1, housekeepingLanes: 1, tripLanes: 1 } as Parameters<typeof buildWorkerConfig>[1]);
  sim.worker = new TimerWorker(sim.db, { handlers, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
  await ensureAlertSweep(sim.db, sim.clock.now);
  // The seed stamps the drivers with the real clock, after this test's clock; a bulk send takes only older drivers.
  await sim.db.updateTable("drivers").set({ created_at: new Date(sim.clock.now.getTime() - 86_400_000) }).execute();
  push = new PushDispatcher(sim.db, { send: async (m) => { pushed.push(m); return "sent"; } }, { clock: () => sim.clock.now, sleep: async () => {} });
  riderSv = await sim.rider(0);
  riderFr = await sim.rider(1);
  riderNew = await sim.rider(2);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  se = await sim.admin("support", ["Z001"]);
  fr = await sim.admin("support", ["FR-PC"]);
  for (const [name, a] of [["owner", owner], ["se", se], ["fr", fr]] as const) live.set(name, await sim.stream("/admin/events", a.token));
  ({ tripId: rideTrip } = await bookAndAccept(sim, riderSv, driver));
  await drive(driver, rideTrip, "in_trip");
  expect((await driver.command(rideTrip, "complete")).status).toBe(200);
  driver2 = await sim.driver(0, null);
  blocked = await sim.driver(2, null);
  for (const p of [riderSv, riderFr, riderNew, driver, driver2, blocked]) await device(p);
  await language("rider", riderSv.id, "sv");
  await language("rider", riderFr.id, "fr");
  await language("rider", riderNew.id, "en");
  await language("driver", driver.id, "fr");
  await language("driver", driver2.id, "en");
  await language("driver", blocked.id, "sv");
}, 60_000);

afterAll(async () => {
  report();
  await push.stop();
  await sim.stop();
  await osrm.close();
});

/* ---- helpers */
type Person = Rider | Driver;
const actorOf = (p: Person): "rider" | "driver" => (p instanceof Rider ? "rider" : "driver");
const device = async (p: Person) => {
  const res = await p.post("/push/devices", { token: `stand-in-${p.id}`, provider: "fcm", platform: "ios" });
  if (res.status !== 200) throw new Error(`device ${res.status} ${JSON.stringify(res.body)}`);
};
const language = async (a: "rider" | "driver", id: string, l: Lang | null) => {
  if (a === "rider") await sim.db.updateTable("riders").set({ language: l }).where("rider_id", "=", id).execute();
  else await sim.db.updateTable("drivers").set({ language: l }).where("driver_id", "=", id).execute();
};
const must = (res: Res, status: number, what: string): Res => {
  if (res.status !== status) throw new Error(`SETUP ${what}: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
};
const short = (res: Res) => `${res.status}${res.body["reason"] ? ` ${String(res.body["reason"])}` : res.body["code"] ? ` ${String(res.body["code"])}` : ""}`;
const listed = async (a: Admin, id: string) => must(await a.get("/admin/tickets?limit=200"), 200, "list").body["items"].some((t: Json) => t["ticketId"] === id) as boolean;
const alertFor = async (a: Admin, country: string, id: string): Promise<Json | undefined> => {
  const res = await a.get(`/admin/alerts/book?country=${country}`);
  if (res.status === 403) return undefined;
  const book = must(res, 200, "alert book").body;
  const all = Object.values(book).filter(Array.isArray).flat() as Json[];
  return all.find((x) => x["ref"]?.["ticketId"] === id && x["state"] === "open");
};
const unread = async (p: Person) => Number(must(await p.get("/notifications/unread-counts"), 200, "unread").body["total"]);
const seqNow = async () => Number((await sim.db.selectFrom("admin_live_events").select((eb) => eb.fn.max("sequence").as("top")).executeTakeFirst())?.top ?? 0);
/** Did this admin's open stream get ticket.changed for the ticket after `after`? */
const heard = async (name: string, id: string, after: number, ms = 1200) => {
  try { await live.get(name)!.waitFor((e) => e.data["type"] === "ticket.changed" && e.data["entityId"] === id && Number(e.data["sequence"]) > after, ms); return true; } catch { return false; }
};
const settle = async () => { await sim.tick(); await sim.tick(); };
const add = (row: Omit<Row, "checks">, checks: Check[]) => {
  rows.push({ ...row, checks });
  // soft: a red step does not hide the steps after it.
  expect.soft(checks.filter((c) => !c.ok && !c.contract).map((c) => `${c.step}: ${c.saw}`)).toEqual([]);
};

type Want = { lang: Lang; staff: Admin; staffName: "owner" | "se" | "fr"; country: string; others?: { name: "se" | "fr"; admin: Admin }[] };

/** Staff side of one new message: alert, list, live event. Never red by itself; gives the checks. */
async function staffSide(id: string, after: number, w: Want): Promise<{ checks: Check[]; alert: string; admin: string }> {
  await settle();
  const atOwner = await alertFor(owner, w.country, id);
  const atStaff = await alertFor(w.staff, w.country, id);
  const inOwner = await listed(owner, id);
  const inStaff = await listed(w.staff, id);
  const liveOwner = await heard("owner", id, after);
  const liveStaff = await heard(w.staffName, id, after);
  const leak = [];
  for (const o of w.others ?? []) if (await listed(o.admin, id)) leak.push(o.name);
  return {
    checks: [
      { step: "alert for the owner", ok: !!atOwner, saw: atOwner ? String(atOwner["title"]) : "no alert" },
      { step: `alert for the ${w.staffName} agent`, ok: !!atStaff, saw: atStaff ? String(atStaff["title"]) : "no alert" },
      { step: "in the owner's list", ok: inOwner, saw: String(inOwner) },
      { step: `in the ${w.staffName} agent's list`, ok: inStaff, saw: String(inStaff) },
      { step: "live event for the owner", ok: liveOwner, saw: String(liveOwner) },
      { step: `live event for the ${w.staffName} agent`, ok: liveStaff, saw: String(liveStaff) },
      { step: "not in another zone's list", ok: leak.length === 0, saw: leak.join(",") || "none" },
    ],
    alert: `owner ${atOwner ? "yes" : "NO"}, ${w.staffName} ${atStaff ? "yes" : "NO"}`,
    admin: `list: owner ${inOwner ? "yes" : "NO"}, ${w.staffName} ${inStaff ? "yes" : "NO"}; live: owner ${liveOwner ? "yes" : "NO"}, ${w.staffName} ${liveStaff ? "yes" : "NO"}`,
  };
}

/** Staff answers; the person must get: stored message, unread +1, a push to the phone in the right language, 0 after opening. */
async function answer(p: Person, id: string, staff: Admin, lang: Lang, text = `Answer ${newKey("a")}`, title: string = REPLY_TITLE[lang]): Promise<{ checks: Check[]; answer: string }> {
  await push.sweep();
  const before = await unread(p);
  const from = pushed.length;
  const res = await staff.post(`/admin/tickets/${id}/reply`, { text });
  if (res.status !== 200) return { checks: [{ step: "staff can answer", ok: false, saw: short(res) }], answer: `reply ${short(res)}` };
  await push.sweep();
  const got = pushed.slice(from).filter((m) => m.token === `stand-in-${p.id}`);
  const after = await unread(p);
  const seen = must(await p.get(`/support/tickets/${id}`), 200, "own ticket");
  const last = seen.body["messages"].at(-1) as Json;
  const opened = await unread(p);
  const link = `${actorOf(p) === "rider" ? "movera" : "movera-driver"}://support/${id}`;
  return {
    checks: [
      { step: "answer stored for the person", ok: last["from"] === "support" && last["text"] === text, saw: `${String(last["from"])}` },
      { step: "unread +1", ok: after === before + 1, saw: `${before} -> ${after}` },
      { step: "one push to the phone", ok: got.length === 1, saw: `${got.length}` },
      { step: "push language", ok: got[0]?.title === title, saw: got[0]?.title ?? "none" },
      { step: "push opens the ticket", ok: got[0]?.data["deepLink"] === link, saw: got[0]?.data["deepLink"] ? "right link" : "none" },
      { step: "unread back after opening", ok: opened === before, saw: `${opened}` },
    ],
    answer: `stored, unread ${before}->${after}->${opened}, push ${got.length} "${got[0]?.title ?? "-"}"`,
  };
}

/** The person writes again after an answer: open again, in order, staff told again. */
async function again(p: Person, id: string, w: Want): Promise<{ checks: Check[]; alert: string }> {
  await sim.advance(35);
  const cleared = !(await alertFor(owner, w.country, id));
  const after = await seqNow();
  const text = `Again ${newKey("m")}`;
  const res = await p.post(`/support/tickets/${id}/messages`, { text });
  if (res.status !== 201) return { checks: [{ step: "person writes again", ok: false, saw: short(res) }], alert: "-" };
  const froms = (res.body["messages"] as Json[]).map((m) => m["from"]);
  const view = must(await owner.get(`/admin/tickets/${id}`), 200, "admin ticket").body;
  const liveStaff = await heard(w.staffName, id, after);
  await settle();
  const now = !!(await alertFor(owner, w.country, id));
  await sim.advance(35);
  const later = !!(await alertFor(w.staff, w.country, id));
  return {
    checks: [
      { step: "alert is gone after the answer", ok: cleared, saw: String(cleared) },
      { step: "2nd message: open again", ok: res.body["status"] === "open" && view["unreadForAdmin"] === true, saw: `${String(res.body["status"])}, unreadForAdmin ${String(view["unreadForAdmin"])}` },
      { step: "2nd message: right order", ok: froms.join() === [actorOf(p), "support", actorOf(p)].join() && view["messages"].at(-1)["text"] === text, saw: froms.join() },
      { step: `2nd message: live event for the ${w.staffName} agent`, ok: liveStaff, saw: String(liveStaff) },
      { step: `2nd message: alert within 35 s for the ${w.staffName} agent`, ok: later, saw: later ? `yes (at once: ${now ? "yes" : "no, only by the 30 s sweep"})` : "no alert" },
    ],
    alert: later ? (now ? "again at once" : "again within 30 s") : "2nd message NO",
  };
}

async function fullRoute(route: string, p: Person, body: Json, w: Want) {
  const after = await seqNow();
  const res = await p.post("/support/tickets", { subject: "Proof", text: "First message.", ...body });
  if (res.status !== 201) return add({ route, sent: short(res), alert: "-", admin: "-", answer: "-" }, [{ step: "sent", ok: false, saw: short(res) }]);
  const id = res.body["ticketId"] as string;
  const own = must(await p.get("/support/tickets"), 200, "own list").body["items"].some((t: Json) => t["ticketId"] === id) as boolean;
  const s = await staffSide(id, after, w);
  const a = await answer(p, id, s.checks[3]!.ok ? w.staff : owner, w.lang);
  const g = await again(p, id, w);
  await owner.post(`/admin/tickets/${id}/claim`, {});
  add({ route, sent: "201", alert: `${s.alert}; ${g.alert}`, admin: s.admin, answer: a.answer }, [{ step: "in the person's own list", ok: own, saw: String(own) }, ...s.checks, ...a.checks, ...g.checks]);
}
const stockholm = (lang: Lang): Want => ({ lang, staff: se, staffName: "se", country: "SE", others: [{ name: "fr", admin: fr }] });

/* ---- the routes */
describe("1. rider -> support, every topic", () => {
  it.each(TOPICS)("with a ride: %s", async (category) => { await fullRoute(`rider, with ride, ${category}`, riderSv, { category, tripId: rideTrip }, stockholm("sv")); });
  it.each(TOPICS)("no ride, never travelled (+46): %s", async (category) => { await fullRoute(`rider, no ride, never travelled, ${category}`, riderFr, { category }, stockholm("fr")); });
  it("no ride named, but has travelled", async () => { await fullRoute("rider, no ride named, has travelled, help", riderSv, { category: "help" }, stockholm("sv")); });
});

describe("2. driver -> support, every topic", () => {
  it.each(TOPICS)("with a ride: %s", async (category) => { await fullRoute(`driver, with ride, ${category}`, driver, { category, tripId: rideTrip }, stockholm("fr")); });
  it.each(TOPICS)("no ride: %s", async (category) => { await fullRoute(`driver, no ride, ${category}`, driver, { category }, stockholm("fr")); });
});

describe("3. numbers from other countries", () => {
  const person = async (phone: string) => {
    const r = new Rider(sim, phone, await sim.signIn(phone, "rider"));
    r.id = (await r.get("/rider/profile")).body["riderId"];
    await device(r);
    return r;
  };
  it("+33 rider who never travelled -> the French team", async () => {
    await fullRoute("rider +33, never travelled, help", await person(FR), { category: "help" }, { lang: "fr", staff: fr, staffName: "fr", country: "FR", others: [{ name: "se", admin: se }] });
  });
  it("+44 rider who never travelled (no zone, no country) -> somebody must get it", async () => {
    await fullRoute("rider +44, no zone and no country, help", await person(UK), { category: "help" }, { lang: "en", staff: owner, staffName: "owner", country: "SE" });
    const t = await sim.db.selectFrom("support_tickets").innerJoin("riders", "riders.rider_id", "support_tickets.rider_id").select(["support_tickets.zone_id", "support_tickets.country", "support_tickets.ticket_id"]).where("riders.phone", "=", UK).executeTakeFirstOrThrow();
    const who = [(await listed(owner, t.ticket_id)) && "owner", (await listed(se, t.ticket_id)) && "se", (await listed(fr, t.ticket_id)) && "fr"].filter(Boolean);
    rows.at(-1)!.admin += `; zone ${String(t.zone_id)}, country ${String(t.country)}, seen only by: ${who.join(",")}`;
  });
});

describe("3b. a driver who just signed up (no zone yet)", () => {
  const fresh = async (phone: string) => {
    const d = new Driver(sim, phone, await sim.signIn(phone, "driver"));
    d.id = (await d.get("/driver/profile")).body["driverId"];
    await device(d);
    return d;
  };
  it("+46 -> the Swedish team", async () => { await fullRoute("NEW driver +46, no zone yet, account", await fresh(SE_DRIVER), { category: "account" }, stockholm("sv")); });
  it("+44 -> somebody must get it", async () => {
    await fullRoute("NEW driver +44, no zone and no country, account", await fresh(UK_DRIVER), { category: "account" }, { lang: "en", staff: owner, staffName: "owner", country: "SE" });
  });
});

describe("4. suspended", () => {
  it("suspended driver writes; staff answers", async () => {
    const profile = (await blocked.get("/driver/profile")).body;
    must(await owner.post(`/admin/drivers/${blocked.id}/status`, { expectedVersion: profile["version"], accountStatus: "suspended", note: "proof" }), 200, "suspend");
    await sim.advance(5);
    await fullRoute("driver SUSPENDED, account", blocked, { category: "account" }, stockholm("sv"));
  });
  it("suspended driver after signing in again", async () => {
    blocked.session = await sim.signIn(blocked.login, "driver");
    await device(blocked);
    await fullRoute("driver SUSPENDED, signed in again, help", blocked, { category: "help" }, stockholm("sv"));
  });
  it("suspended rider: can still reach support in the app", async () => {
    const p = (await riderNew.get("/rider/profile")).body;
    must(await owner.post(`/admin/riders/${riderNew.id}/status`, { expectedVersion: p["version"], status: "suspended", note: "proof" }), 200, "suspend rider");
    const res = await riderNew.post("/support/tickets", { category: "account", subject: "Proof", text: "Why am I blocked?" });
    let signIn = "ok";
    try { await sim.signIn(riderNew.login, "rider"); } catch (e) { signIn = String((e as Error).message).slice(0, 60).replace(/[{"].*$/, "").trim(); }
    const again_ = (await riderNew.get("/rider/profile"));
    must(await owner.post(`/admin/riders/${riderNew.id}/status`, { expectedVersion: Number(p["version"]) + 1, status: "active", note: "proof" }), 200, "activate rider");
    riderNew.session = await sim.signIn(riderNew.login, "rider");
    await device(riderNew);
    add({ route: "rider SUSPENDED, account", sent: short(res), alert: "-", admin: "-", answer: `new sign-in: ${signIn}; profile read: ${short(again_)}` }, [{ step: "a blocked rider can write to support", ok: res.status === 201, saw: `${short(res)}; new sign-in: ${signIn}` },
      { step: "also after signing out (new phone, session ended)", ok: signIn === "ok", saw: signIn, contract: "riderModeration: sign-in answers 403 account_suspended" }]);
  });
});

describe("5. topic switched off, solved and closed tickets", () => {
  it("topic off in admin", async () => {
    const open = must(await riderSv.post("/support/tickets", { category: "lost_item", subject: "Proof", text: "Phone." }), 201, "open").body["ticketId"] as string;
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const put = (on: boolean, rev: number) => owner.put("/admin/support/settings", { country: "SE", expectedRev: rev, topics: s["topics"].map((t: Json) => (t["code"] === "lost_item" ? { ...t, on } : t)), replies: s["replies"] });
    const off = must(await put(false, s["rev"]), 200, "topic off");
    const topics = (await riderSv.get("/support/topics")).body["topics"] as string[];
    const refused = await riderSv.post("/support/tickets", { category: "lost_item", subject: "Proof", text: "Bag." });
    const inOpen = await riderSv.post(`/support/tickets/${open}/messages`, { text: "More about it." });
    must(await put(true, off.body["rev"]), 200, "topic on");
    add({ route: "topic switched off (lost_item)", sent: `new ticket ${short(refused)}; on an old ticket ${short(inOpen)}`, alert: "-", admin: "-", answer: `topic in the app's list: ${topics.includes("lost_item")}` }, [
      { step: "app list leaves it out", ok: !topics.includes("lost_item"), saw: topics.join() },
      { step: "refused with a clear reason", ok: refused.status === 400 && refused.body["reason"] === "topic_off", saw: short(refused) },
      { step: "an open ticket goes on", ok: inOpen.status === 201, saw: short(inOpen) },
    ]);
  });

  const opened = async (p: Person) => must(await p.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
  for (const who of ["rider", "driver"] as const) {
    it(`${who}: staff presses Solve -> is the person told? then follow-up refused, new ticket works`, async () => {
      const p = who === "rider" ? riderSv : driver;
      const id = await opened(p);
      await push.sweep();
      const [before, from] = [await unread(p), pushed.length];
      must(await se.post(`/admin/tickets/${id}/solve`, { note: "private" }), 200, "solve");
      await push.sweep();
      const [after, sent] = [await unread(p), pushed.length - from];
      const follow = await p.post(`/support/tickets/${id}/messages`, { text: "Still wrong" });
      const fresh = await p.post("/support/tickets", { category: "help", subject: "Proof", text: "Again." });
      add({ route: `${who}, follow-up on a SOLVED ticket`, sent: `${short(follow)}; new ticket ${short(fresh)}`, alert: "-", admin: "-", answer: `Solve tells the person: unread ${before}->${after}, push ${sent}` }, [
        { step: "refused with ticket_solved", ok: follow.status === 409 && follow.body["reason"] === "ticket_solved", saw: short(follow) },
        { step: "new ticket works", ok: fresh.status === 201, saw: short(fresh) },
        { step: "person told that it is solved", ok: after === before + 1 && sent === 1, saw: `unread ${before}->${after}, push ${sent}`, contract: "supportDesk.adminCommands.solve and support.answerPush name no notice" },
      ]);
    });
    it(`${who}: answer that closes, then follow-up`, async () => {
      const p = who === "rider" ? riderSv : driver;
      const id = await opened(p);
      await push.sweep();
      const from = pushed.length;
      must(await se.post(`/admin/tickets/${id}/reply`, { text: "Done.", status: "closed" }), 200, "close");
      await push.sweep();
      const follow = await p.post(`/support/tickets/${id}/messages`, { text: "One more" });
      const staff = await se.post(`/admin/tickets/${id}/reply`, { text: "Late" });
      const reopened = await se.post(`/admin/tickets/${id}/reopen`, { reason: "proof" });
      const then = await p.post(`/support/tickets/${id}/messages`, { text: "Now it works" });
      add({ route: `${who}, follow-up on a CLOSED ticket`, sent: short(follow), alert: "-", admin: `staff reply ${short(staff)}, reopen ${short(reopened)}`, answer: `closing answer pushed ${pushed.length - from}; after reopen ${short(then)}` }, [
        { step: "closing answer is pushed", ok: pushed.length - from === 1, saw: String(pushed.length - from) },
        { step: "refused with ticket_closed", ok: follow.status === 409 && follow.body["reason"] === "ticket_closed", saw: short(follow) },
        { step: "staff refused too", ok: staff.status === 409, saw: short(staff) },
        { step: "works after reopen", ok: then.status === 201, saw: short(then) },
      ]);
    });
  }
});

describe("6. double send", () => {
  it.each(["rider", "driver"] as const)("%s", async (who) => {
    const p = who === "rider" ? riderSv : driver;
    const body = { category: "help", subject: `Twice ${newKey("d")}`, text: "Twice." };
    const count = async () => (await sim.db.selectFrom("support_tickets").select("ticket_id").where("subject", "=", body.subject).execute()).length;
    const key = newKey("same");
    const both = await Promise.all([p.post("/support/tickets", body, key), p.post("/support/tickets", body, key)]);
    const third = await p.post("/support/tickets", body, key);
    const sameKey = await count();
    const id = third.body["ticketId"] as string;
    const mKey = newKey("samem");
    const m = await Promise.all([p.post(`/support/tickets/${id}/messages`, { text: "M" }, mKey), p.post(`/support/tickets/${id}/messages`, { text: "M" }, mKey)]);
    const messages = (await p.get(`/support/tickets/${id}`)).body["messages"].filter((x: Json) => x["text"] === "M").length;
    const rKey = newKey("samer");
    await push.sweep();
    const from = pushed.length;
    const r = await Promise.all([se.post(`/admin/tickets/${id}/reply`, { text: "R" }, rKey), se.post(`/admin/tickets/${id}/reply`, { text: "R" }, rKey)]);
    await push.sweep();
    const replies = (await p.get(`/support/tickets/${id}`)).body["messages"].filter((x: Json) => x["text"] === "R").length;
    await p.post("/support/tickets", body);
    const newKeyCount = await count();
    add({ route: `${who}, double send`, sent: `same key: ${[...both, third].map(short).join(" / ")} -> ${sameKey} ticket; messages ${m.map(short).join(" / ")} -> ${messages}`, alert: "-", admin: `staff double reply ${r.map(short).join(" / ")} -> ${replies}`, answer: `pushes ${pushed.length - from}; same text with a NEW key -> ${newKeyCount} tickets` }, [
      { step: "same key: one ticket", ok: sameKey === 1, saw: String(sameKey) },
      { step: "same key: one message", ok: messages === 1, saw: String(messages) },
      { step: "staff same key: one reply, one push", ok: replies === 1 && pushed.length - from === 1, saw: `${replies}, ${pushed.length - from}` },
    ]);
  });
});

describe("7. a ticket somebody already works on", () => {
  it.each(["rider", "driver"] as const)("%s writes again on a claimed ticket: is anybody alerted?", async (who) => {
    const p = who === "rider" ? riderSv : driver;
    const id = must(await p.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    must(await se.post(`/admin/tickets/${id}/claim`, {}), 200, "claim");
    must(await se.post(`/admin/tickets/${id}/reply`, { text: "Tell me more." }), 200, "reply");
    await sim.advance(35);
    const after = await seqNow();
    must(await p.post(`/support/tickets/${id}/messages`, { text: "Here it is." }), 201, "again");
    await sim.advance(65);
    const alert = await alertFor(se, "SE", id);
    const ev = await heard("se", id, after);
    const view = (await se.get(`/admin/tickets/${id}`)).body;
    add({ route: `${who}, writes again on a CLAIMED ticket`, sent: "201", alert: alert ? "yes" : "NO (also not after 65 s)", admin: `live ${ev ? "yes" : "NO"}, unreadForAdmin ${String(view["unreadForAdmin"])}`, answer: "-" }, [
      { step: "live event", ok: ev, saw: String(ev) },
      { step: "alert to the admin who works on it", ok: !!alert, saw: "no alert" },
    ]);
  });
  it("topic sent to a chosen admin (auto-sort): the new ticket raises no alert", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const strip = (t: Json) => { const { assignTo: _a, ...rest } = t; void _a; return rest; };
    const put = (to: string | null, rev: number) => owner.put("/admin/support/settings", { country: "SE", expectedRev: rev, topics: s["topics"].map((t: Json) => (t["code"] === "payment" && to ? { ...strip(t), assignTo: to } : strip(t))), replies: s["replies"] });
    const on = must(await put(se.id, s["rev"]), 200, "auto-sort on");
    const id = must(await riderSv.post("/support/tickets", { category: "payment", subject: "Proof", text: "Paid twice." }), 201, "open").body["ticketId"] as string;
    await sim.advance(65);
    const alert = await alertFor(se, "SE", id);
    must(await put(null, on.body["rev"]), 200, "auto-sort off");
    add({ route: "NEW ticket, topic auto-sorted to one admin", sent: "201", alert: alert ? "yes" : "NO (also not after 65 s)", admin: `list ${await listed(se, id)}`, answer: "-" }, [{ step: "alert to the chosen admin", ok: !!alert, saw: "no alert" }]);
  });
});

describe("8. support writes first", () => {
  it("admin Message to a rider: told? then the rider answers", async () => {
    await push.sweep();
    const [before, from] = [await unread(riderSv), pushed.length];
    const id = must(await se.post(`/admin/riders/${riderSv.id}/message`, { text: "Hello from support." }), 201, "message").body["ticketId"] as string;
    await push.sweep();
    const [after, sent] = [await unread(riderSv), pushed.length - from];
    const seen = (await riderSv.get("/support/tickets")).body["items"].some((t: Json) => t["ticketId"] === id) as boolean;
    const back = await riderSv.post(`/support/tickets/${id}/messages`, { text: "Thanks." });
    await sim.advance(65);
    const alert = await alertFor(se, "SE", id);
    const a = await answer(riderSv, id, se, "sv");
    add({ route: "support -> rider, first message (admin Message)", sent: `201; rider answers ${short(back)}`, alert: `rider's answer: ${alert ? "yes" : "NO (also not after 65 s)"}`, admin: `in the rider's list ${seen}`, answer: `first message: unread ${before}->${after}, push ${sent}; next answer: ${a.answer}` }, [
      { step: "in the rider's list", ok: seen, saw: String(seen) },
      { step: "rider told of the first message", ok: after === before + 1 && sent === 1, saw: `unread ${before}->${after}, push ${sent}`, contract: "chat.adminMessage.push: 'No push in this version'" },
      { step: "staff alerted of the rider's answer", ok: !!alert, saw: "no alert" },
      ...a.checks,
    ]);
  });
  it.each([["one driver", false], ["all drivers (bulk)", true]] as const)("Movera message to %s, the driver answers", async (label, bulk) => {
    await push.sweep();
    const [before, from] = [await unread(driver), pushed.length];
    let sendStatus = "";
    if (bulk) {
      const res = must(await owner.post("/admin/drivers/messages", { all: true, title: "Proof title", body: "Hello all." }), 202, "bulk");
      await sim.advance(10);
      const st = (await owner.get(`/admin/drivers/messages/${String(res.body["sendId"])}`)).body;
      sendStatus = `; bulk queued ${String(st["queued"])}, sent ${String(st["sent"])}, skipped ${String(st["skipped"])}`;
    } else must(await se.post(`/admin/drivers/${driver.id}/message`, { text: "Hello driver." }), 201, "message");
    await push.sweep();
    const got = pushed.slice(from);
    const mine = got.filter((m) => m.token === `stand-in-${driver.id}`);
    const toBlocked = got.filter((m) => m.token === `stand-in-${blocked.id}`).length;
    const after = await unread(driver);
    const t = (await driver.get("/support/tickets")).body["items"].find((x: Json) => x["origin"] === "movera" && x["status"] !== "closed") as Json;
    const seq = await seqNow();
    const back = await driver.post(`/support/tickets/${String(t["ticketId"])}/messages`, { text: "I have a question." });
    await sim.advance(65);
    const alert = await alertFor(se, "SE", t["ticketId"]);
    const ev = await heard("se", t["ticketId"], seq);
    const a = await answer(driver, t["ticketId"], se, "fr", undefined, "Message de Movera");
    add({ route: `support -> driver, Movera message to ${label}`, sent: `sent${sendStatus}; driver answers ${short(back)}`, alert: `driver's answer: ${alert ? "yes" : "NO (also not after 65 s)"}`, admin: `live ${ev ? "yes" : "NO"}`, answer: `first: unread ${before}->${after}, push ${mine.length} "${mine[0]?.title ?? "-"}"; next: ${a.answer}` }, [
      { step: "driver told", ok: after === before + 1 && mine.length === 1, saw: `unread ${before}->${after}, push ${mine.length}` },
      { step: "bulk leaves the suspended driver out", ok: !bulk || toBlocked === 0, saw: String(toBlocked) },
      { step: "live event of the answer", ok: ev, saw: String(ev) },
      { step: "staff alerted of the driver's answer", ok: !!alert, saw: "no alert" },
      ...a.checks,
    ]);
  });
  it.each(["rider", "driver"] as const)("trip case opened by staff, visible to the %s", async (who) => {
    const p = who === "rider" ? riderSv : driver;
    await push.sweep();
    const [before, from] = [await unread(p), pushed.length];
    const res = must(await se.post(`/admin/trips/${rideTrip}/case`, { about: who, category: "help", subject: "Proof", text: "About your ride.", visibleToPerson: true }), 201, "case");
    const id = res.body["ticketId"] as string;
    await push.sweep();
    const [after, sent] = [await unread(p), pushed.slice(from).filter((m) => m.token === `stand-in-${p.id}`)];
    const back = await p.post(`/support/tickets/${id}/messages`, { text: "My answer." });
    await sim.advance(65);
    const alert = await alertFor(se, "SE", id);
    add({ route: `support -> ${who}, case on a ride (visible)`, sent: `201; person answers ${short(back)}`, alert: `person's answer: ${alert ? "yes" : "NO (also not after 65 s)"}`, admin: `list ${await listed(se, id)}`, answer: `unread ${before}->${after}, push ${sent.length} "${sent[0]?.title ?? "-"}"` }, [
      { step: "person told", ok: after === before + 1 && sent.length === 1, saw: `unread ${before}->${after}, push ${sent.length}` },
      { step: "staff alerted of the answer", ok: !!alert, saw: "no alert" },
    ]);
  });
});

describe("9. support in the ride chat", () => {
  it("staff writes in the chat of a running ride: both see it live, in order", async () => {
    const { tripId } = await bookAndAccept(sim, riderSv, driver);
    await drive(driver, tripId, "driver_to_pickup");
    const [rs, ds] = [await riderSv.events(tripId), await driver.events(tripId)];
    must(await riderSv.post(`/trips/${tripId}/messages`, { text: "one" }), 201, "rider chat");
    await push.sweep();
    const from = pushed.length;
    const s = await se.post(`/trips/${tripId}/messages`, { text: "two from support" });
    const isIt = (e: { data: Json }) => e.data["kind"] === "message" && e.data["message"]?.["text"] === "two from support";
    const got = await Promise.all([rs, ds].map((x) => x.waitFor(isIt, 1500).then(() => true, () => false)));
    await push.sweep();
    const texts = ((await riderSv.get(`/trips/${tripId}/messages`)).body["items"] as Json[]).map((m) => m["from"]).join();
    await riderSv.command(tripId, "cancel", { reasonCode: "changed_plans" });
    add({ route: "support in the ride chat (running ride)", sent: short(s), alert: "-", admin: "-", answer: `live: rider ${got[0]}, driver ${got[1]}; order ${texts}; push ${pushed.length - from}` }, [
      { step: "staff can write", ok: s.status === 201, saw: short(s) },
      { step: "both get it live", ok: got.every(Boolean), saw: got.join() },
      { step: "right order", ok: texts.endsWith("rider,support"), saw: texts },
      { step: "push when the app is closed", ok: pushed.length - from > 0, saw: String(pushed.length - from), contract: "chat.appStorage: no stored notice, only the trip's live stream" },
    ]);
  });
});

describe("10. edges of the answer", () => {
  it("ride updates switched off: the answer is still pushed", async () => {
    await sim.db.updateTable("riders").set({ consents: JSON.stringify({ rideUpdates: false }) as never }).where("rider_id", "=", riderSv.id).execute();
    const id = must(await riderSv.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    const a = await answer(riderSv, id, se, "sv");
    add({ route: "rider with ride updates off", sent: "201", alert: "-", admin: "-", answer: a.answer }, a.checks);
  });
  it.each([["rider", "sv"], ["driver", "sv"]] as const)("%s without a chosen language in Sweden gets Swedish", async (who, lang) => {
    const p = who === "rider" ? riderSv : driver;
    await language(who, p.id, null);
    const id = must(await p.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    const a = await answer(p, id, se, lang);
    add({ route: `${who}, no language chosen, SE`, sent: "201", alert: "-", admin: "-", answer: a.answer }, a.checks);
  });
  it.each(["en", "sv", "fr"] as const)("driver whose language is %s", async (lang) => {
    await language("driver", driver.id, lang);
    const id = must(await driver.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    const a = await answer(driver, id, se, lang);
    add({ route: `driver, language ${lang}`, sent: "201", alert: "-", admin: "-", answer: a.answer }, a.checks);
  });
  it("another person's ticket stays closed to him; the comment after Solve reaches staff", async () => {
    const id = must(await riderSv.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    const other = await riderFr.post(`/support/tickets/${id}/messages`, { text: "x" });
    must(await se.post(`/admin/tickets/${id}/solve`, {}), 200, "solve");
    const fb = await riderSv.post(`/support/tickets/${id}/feedback`, { text: "Good help" });
    const seen = (await se.get(`/admin/tickets/${id}`)).body["feedback"]?.["text"];
    add({ route: "other person's ticket; comment after Solve", sent: `other ${short(other)}; comment ${short(fb)}`, alert: "-", admin: `comment seen: ${String(seen)}`, answer: "-" }, [
      { step: "other person refused", ok: other.status === 404, saw: short(other) },
      { step: "comment seen by staff", ok: seen === "Good help", saw: String(seen) },
    ]);
  });
});

/** What the rider or driver has on the ticket now: status, may he write, how many messages, unread bell, pushes since. */
async function personSees(p: Person, id: string, sincePush: number): Promise<{ text: string; status: string; messages: Json[]; pushes: number; total: number }> {
  await push.sweep();
  const total = await unread(p);
  const t = must(await p.get(`/support/tickets/${id}`), 200, "own ticket").body;
  const pushes = pushed.slice(sincePush).filter((m) => m.token === `stand-in-${p.id}` && String(m.data["deepLink"]).endsWith(id)).length;
  const messages = t["messages"] as Json[];
  return { text: `status ${String(t["status"])}, ${messages.length} messages (${messages.map((m) => (m["from"] === "support" ? `support:${String(m["supportName"] ?? "-")}` : m["from"])).join(", ")}), pushes ${pushes}`, status: t["status"], messages, pushes, total };
}

describe.each(["rider", "driver"] as const)("11. two staff members on one ticket of a %s", (who) => {
  let p: Person;
  let b: Admin;
  let id: string;
  const open = async (text = "Hello.") => must(await p.post("/support/tickets", { category: "help", subject: "Proof", text }), 201, "open").body["ticketId"] as string;
  const row = (route: string, sent: string, alert: string, admin: string, answer_: string, checks: Check[]) => add({ route: `${who}: ${route}`, sent, alert, admin, answer: `${who} sees: ${answer_}` }, checks);
  beforeAll(async () => {
    p = who === "rider" ? riderSv : driver;
    b = await sim.admin("support", ["Z001"]);
    await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", se.id).execute();
    await sim.db.updateTable("admins").set({ first_name: "Bo" }).where("admin_id", "=", b.id).execute();
    await sim.db.updateTable("admins").set({ first_name: "Olle" }).where("admin_id", "=", owner.id).execute();
  });

  it("A claims, answers and leaves; B picks it up with the full history and goes on", async () => {
    id = await open("Q1");
    await push.sweep();
    const from = pushed.length;
    must(await se.post(`/admin/tickets/${id}/claim`, {}), 200, "claim");
    const blockedB = await b.post(`/admin/tickets/${id}/reply`, { text: "B too early" });
    must(await se.post(`/admin/tickets/${id}/reply`, { text: "A1" }), 200, "reply A");
    const left = await se.post(`/admin/tickets/${id}/leave`, {});
    const sees1 = await personSees(p, id, from);
    must(await p.post(`/support/tickets/${id}/messages`, { text: "Q2" }), 201, "person");
    await sim.advance(35);
    const alertB = await alertFor(b, "SE", id);
    const claimed = await b.post(`/admin/tickets/${id}/claim`, {});
    const history = (must(await b.get(`/admin/tickets/${id}`), 200, "B reads").body["messages"] as Json[]).map((m) => `${String(m["from"])}:${String(m["text"])}${m["adminName"] ? `(${String(m["adminName"])})` : ""}`);
    const reply = await b.post(`/admin/tickets/${id}/reply`, { text: "B1" });
    const sees2 = await personSees(p, id, from);
    row("A claims, answers, leaves; B goes on", `B before leave ${short(blockedB)}; leave ${short(left)}; B claim ${short(claimed)}, answer ${short(reply)}`, `B after leave + new message: ${alertB ? "yes" : "NO"}`, `B's history: ${history.join(" > ")}`, sees2.text, [
      { step: "B cannot answer while A has it", ok: blockedB.status === 409, saw: short(blockedB) },
      { step: "leave works", ok: left.status === 200, saw: short(left) },
      { step: "the person notices nothing of the leave", ok: sees1.pushes === 1 && sees1.status === "pending", saw: sees1.text },
      { step: "B alerted", ok: !!alertB, saw: "no alert" },
      { step: "B sees the full history", ok: history.join() === [`${who}:Q1`, "support:A1(Anna)", `${who}:Q2`].join(), saw: history.join() },
      { step: "B can go on", ok: claimed.status === 200 && reply.status === 200, saw: short(reply) },
      { step: "person gets both answers with the right first names", ok: sees2.messages.filter((m) => m["from"] === "support").map((m) => m["supportName"]).join() === "Anna,Bo" && sees2.pushes === 2, saw: sees2.text },
    ]);
  });

  it("Hand to another person", async () => {
    await push.sweep();
    const from = pushed.length;
    const after = await seqNow();
    const none = await se.post(`/admin/tickets/${id}/assign`, { adminId: se.id, reason: "not mine" });
    const paris = await b.post(`/admin/tickets/${id}/assign`, { adminId: fr.id, reason: "wrong team" });
    const hand = await b.post(`/admin/tickets/${id}/assign`, { adminId: se.id, reason: "Speaks French" });
    await sim.advance(35);
    const told = await alertFor(se, "SE", id);
    const ev = await heard("se", id, after);
    const reply = await se.post(`/admin/tickets/${id}/reply`, { text: "A2" });
    const oldB = await b.post(`/admin/tickets/${id}/reply`, { text: "B late" });
    const sees = await personSees(p, id, from);
    row("B hands it to A", `hand ${short(hand)}; from a stranger ${short(none)}; to another country's agent ${short(paris)}`, `A told: ${told ? "yes" : "NO"} (live list refresh ${ev ? "yes" : "NO"})`, `A answers ${short(reply)}; B now ${short(oldB)}`, sees.text, [
      { step: "hand over works", ok: hand.status === 200, saw: short(hand) },
      { step: "only the holder can hand over", ok: none.status === 409, saw: short(none) },
      { step: "not to somebody who cannot see it", ok: paris.status === 400, saw: short(paris) },
      { step: "A is alerted that he got it", ok: !!told, saw: "no alert" },
      { step: "A can answer, B no longer", ok: reply.status === 200 && oldB.status === 409, saw: `${short(reply)} / ${short(oldB)}` },
      { step: "person gets the answer", ok: sees.pushes === 1, saw: sees.text },
    ]);
  });

  it("A goes away WITHOUT leaving; the person writes again; Super admin takes over", async () => {
    await push.sweep();
    const from = pushed.length;
    must(await p.post(`/support/tickets/${id}/messages`, { text: "Anybody there?" }), 201, "person");
    await sim.advance(65);
    const alerts = { A: !!(await alertFor(se, "SE", id)), B: !!(await alertFor(b, "SE", id)), owner: !!(await alertFor(owner, "SE", id)) };
    const reply = await b.post(`/admin/tickets/${id}/reply`, { text: "B helps" });
    const claim = await b.post(`/admin/tickets/${id}/claim`, {});
    const hand = await b.post(`/admin/tickets/${id}/assign`, { adminId: b.id, reason: "A is away" });
    // Two hours later: one jump, then the jobs that came due (in 5 s steps it takes minutes).
    sim.clock.now = new Date(sim.clock.now.getTime() + 2 * 3_600_000);
    await sim.advance(65);
    const later = { A: !!(await alertFor(se, "SE", id)), B: !!(await alertFor(b, "SE", id)), owner: !!(await alertFor(owner, "SE", id)) };
    const late = (await owner.get(`/admin/tickets/${id}`)).body;
    const seesWait = await personSees(p, id, from);
    const any = Object.values(alerts).some(Boolean) || Object.values(later).some(Boolean);
    const ownerClaim = await owner.post(`/admin/tickets/${id}/claim`, {});
    const ownerReply = await owner.post(`/admin/tickets/${id}/reply`, { text: "O1" });
    const aNow = await se.post(`/admin/tickets/${id}/reply`, { text: "A back" });
    const sees = await personSees(p, id, from);
    const on = (o: Record<string, boolean>) => Object.entries(o).map(([k, v]) => `${k} ${v ? "yes" : "NO"}`).join(", ");
    row("A away without leaving, new message", "201", `after 65 s: ${on(alerts)}; after 2 h: ${on(later)}`, `B answer ${short(reply)}, claim ${short(claim)}, hand over ${short(hand)}; still assigned to ${String(late["assignedTo"]?.["name"])}, waiting ${String(late["unreadForAdmin"])}`, seesWait.text, [
      { step: "somebody is alerted (also not after 2 h)", ok: any, saw: "nobody" },
      { step: "a colleague of the same zone can answer", ok: reply.status === 200 || claim.status === 200 || hand.status === 200, saw: `answer ${short(reply)}, claim ${short(claim)}, hand ${short(hand)}`, contract: "supportDesk.adminCommands.claim: 'a claim never runs out by itself' (owner 2026-11-02)" },
    ]);
    row("Super admin takes over from A", `take over ${short(ownerClaim)}`, "-", `Super admin answers ${short(ownerReply)}; A now ${short(aNow)}`, sees.text, [
      { step: "take over and answer", ok: ownerClaim.status === 200 && ownerReply.status === 200, saw: short(ownerClaim) },
      { step: "A no longer answers", ok: aNow.status === 409, saw: short(aNow) },
      { step: "person gets the answer", ok: sees.pushes === 1 && sees.messages.at(-1)?.["text"] === "O1", saw: sees.text },
    ]);
  });

  it("solve -> person writes -> reopen -> person writes; close -> person writes -> reopen -> person writes", async () => {
    for (const end of ["solve", "close"] as const) {
      await push.sweep();
      const from = pushed.length;
      const ended = end === "solve" ? await owner.post(`/admin/tickets/${id}/solve`, { note: "private" }) : await owner.post(`/admin/tickets/${id}/reply`, { text: "We close this.", status: "closed" });
      const sees1 = await personSees(p, id, from);
      const refused = await p.post(`/support/tickets/${id}/messages`, { text: "But..." });
      const mid = pushed.length;
      const byB = await b.post(`/admin/tickets/${id}/reopen`, { reason: "proof" });
      const reopened = byB.status === 200 ? byB : await owner.post(`/admin/tickets/${id}/reopen`, { reason: "proof" });
      const sees2 = await personSees(p, id, mid);
      const ok = await p.post(`/support/tickets/${id}/messages`, { text: `After ${end}` });
      await sim.advance(35);
      const holder = (await owner.get(`/admin/tickets/${id}`)).body["assignedTo"]?.["name"] as string | undefined;
      const alert = await alertFor(b, "SE", id);
      row(`${end}, then writes; reopen, then writes`, `${end} ${short(ended)}; writes ${short(refused)}; reopen by colleague B ${short(byB)}${byB === reopened ? "" : `, by the holder ${short(reopened)}`}; writes ${short(ok)}`, `after reopen + message: ${alert ? "yes" : "NO"} (still held by ${holder ?? "nobody"})`, `private note leaked: ${JSON.stringify(sees1.messages).includes("private")}`, `after ${end}: ${sees1.text}; after reopen: ${sees2.text}`, [
        { step: `refused after ${end}`, ok: refused.status === 409 && refused.body["reason"] === (end === "solve" ? "ticket_solved" : "ticket_closed"), saw: short(refused) },
        { step: "a colleague can reopen it", ok: byB.status === 200, saw: `${short(byB)}, still held by the one who closed it` },
        { step: "works after reopen", ok: ok.status === 201, saw: short(ok) },
        { step: "staff alerted after reopen + new message", ok: !!alert, saw: `no alert, held by ${holder ?? "nobody"}` },
        { step: `person told of the ${end}`, ok: sees1.pushes === 1, saw: `pushes ${sees1.pushes}`, contract: "no notice for solve in the contract" },
        { step: "person told of the reopen", ok: sees2.pushes === 1, saw: `pushes ${sees2.pushes}`, contract: "no notice for reopen in the contract" },
      ]);
      must(await owner.post(`/admin/tickets/${id}/claim`, {}), 200, "owner claims for the next round");
    }
  });

  it("NEW 5: the claimer's account is switched off, or his zones change", async () => {
    for (const how of ["account off", "zones changed"] as const) {
      const c = await sim.admin("support", ["Z001"]);
      const t = await open("Locked?");
      must(await c.post(`/admin/tickets/${t}/claim`, {}), 200, "claim");
      // Straight in the table: this server has no route that switches an admin off (it is a command line job).
      await sim.db.updateTable("admins").set(how === "account off" ? { active: false } : { zone_ids: ["FR-PC"] }).where("admin_id", "=", c.id).execute();
      must(await p.post(`/support/tickets/${t}/messages`, { text: "Hello?" }), 201, "person");
      await sim.advance(65);
      const [aB, aO] = [await alertFor(b, "SE", t), await alertFor(owner, "SE", t)];
      const reply = await b.post(`/admin/tickets/${t}/reply`, { text: "B" });
      const gone = await c.post(`/admin/tickets/${t}/reply`, { text: "C" });
      const held = (await owner.get(`/admin/tickets/${t}`)).body["assignedTo"]?.["adminId"] === c.id;
      row(`NEW 5, claimer: ${how}`, "201", `B ${aB ? "yes" : "NO"}, owner ${aO ? "yes" : "NO"}`, `still his: ${held}; he answers ${short(gone)}; B answers ${short(reply)}`, "nothing", [{ step: "ticket free again, or somebody alerted", ok: !held || !!aB || !!aO, saw: `still his ${held}, no alert, B ${short(reply)}` }]);
    }
  });
});

describe("12. Fable 1's new faults that are not above", () => {
  it("NEW 4: no zone and no country, the Super admin has a country chosen in the top bar", async () => {
    const t = await sim.db.selectFrom("support_tickets").select("ticket_id").where("zone_id", "is", null).where("country", "is", null).executeTakeFirstOrThrow();
    const seen: string[] = [];
    for (const c of ["", "&country=SE", "&country=FR", "&country=TN"]) {
      const res = must(await owner.get(`/admin/tickets?limit=200${c}`), 200, `list${c}`);
      if (res.body["items"].some((x: Json) => x["ticketId"] === t.ticket_id)) seen.push(c || "no filter");
    }
    add({ route: "NEW 4: ticket without zone and country, Super admin's country filter", sent: "-", alert: "in the SE alerts", admin: `found with: ${seen.join(", ")}; not with country SE, FR or TN`, answer: "-" }, [{ step: "found under some country", ok: seen.some((x) => x !== "no filter"), saw: `only with ${seen.join()}` }]);
  });
  it("NEW 6: support writes in the chat of a finished ride", async () => {
    await push.sweep();
    const from = pushed.length;
    const [u1, u2] = [await unread(riderSv), await unread(driver)];
    const res = await se.post(`/trips/${rideTrip}/messages`, { text: "After the ride." });
    await push.sweep();
    const r = (await riderSv.get(`/trips/${rideTrip}/messages`)).body;
    const d = (await driver.get(`/trips/${rideTrip}/messages`)).body;
    const told = pushed.length - from + (await unread(riderSv)) - u1 + (await unread(driver)) - u2;
    add({ route: "NEW 6: support in the chat of a FINISHED ride", sent: short(res), alert: "-", admin: "accepted, no warning", answer: `rider reads ${r["items"].length}, driver reads ${d["items"].length}, notices and pushes ${told}` }, [{ step: "refused, or somebody can read it", ok: res.status >= 400 || r["items"].length > 0 || d["items"].length > 0 || told > 0, saw: `${short(res)}, nobody can read it` }]);
  });
  it("smaller: only spaces; French ticket without zone gets the French time limits", async () => {
    const res = await riderSv.post("/support/tickets", { category: "help", subject: "   ", text: "   " });
    const fresh = must(await riderSv.post("/support/tickets", { category: "help", subject: "Proof", text: "Hello." }), 201, "open").body["ticketId"] as string;
    const more = await riderSv.post(`/support/tickets/${fresh}/messages`, { text: "   " });
    add({ route: "only spaces as a message", sent: `new ticket ${short(res)}; follow-up ${short(more)}`, alert: "-", admin: "-", answer: "-" }, [{ step: "refused", ok: res.status === 400 && more.status === 400, saw: `${short(res)} / ${short(more)}` }]);
  });
  it("smaller: time limits of a French ticket without zone", async () => {
    const s = (await owner.get("/admin/support/settings?country=FR")).body;
    const minutes = 7;
    const done = must(await owner.put("/admin/support/settings", { country: "FR", expectedRev: s["rev"], topics: s["topics"].map((t: Json) => (t["code"] === "help" ? { ...t, firstReplyMin: minutes } : t)), replies: s["replies"] }), 200, "FR settings");
    void done;
    const t = await sim.db.selectFrom("support_tickets").select(["ticket_id", "created_at"]).where("zone_id", "is", null).where("country", "=", "FR").where("category", "=", "help").executeTakeFirstOrThrow();
    const view = (await owner.get(`/admin/tickets/${t.ticket_id}`)).body;
    const got = (Date.parse(view["firstReplyDueAt"]) - t.created_at.getTime()) / 60_000;
    add({ route: "French ticket without zone: first-answer limit", sent: "-", alert: "-", admin: `France set to ${minutes} min, the ticket shows ${got} min`, answer: "-" }, [{ step: "the French limit", ok: got === minutes, saw: `${got} min` }]);
  });
});

/* ---- the table */
function verdict(r: Row): string {
  const bad = r.checks.filter((c) => !c.ok);
  if (bad.length === 0) return "OK";
  return bad.some((c) => !c.contract) ? "BUG" : "GAP";
}
function report() {
  const dir = process.env.PROOF_OUT;
  const cell = (s: string) => s.replace(/\|/g, "/").replace(/\n/g, " ");
  const table = ["| # | Route | Sent | Alert to staff | Seen in admin | Answer back | Result |", "|---|---|---|---|---|---|---|", ...rows.map((r, i) => `| ${i + 1} | ${[r.route, r.sent, r.alert, r.admin, r.answer].map(cell).join(" | ")} | ${verdict(r)} |`)].join("\n");
  const failing = rows.map((r, i) => ({ r, i })).filter(({ r }) => verdict(r) !== "OK").map(({ r, i }) => `- ${i + 1} ${r.route} (${verdict(r)}): ${r.checks.filter((c) => !c.ok).map((c) => `${c.step} -> ${c.saw}${c.contract ? ` [contract: ${c.contract}]` : ""}`).join("; ")}`).join("\n");
  const n = (v: string) => rows.filter((r) => verdict(r) === v).length;
  const text = `Routes ${rows.length}: OK ${n("OK")}, BUG ${n("BUG")}, GAP ${n("GAP")}\n\n${table}\n\n## What failed\n\n${failing}\n`;
  if (!dir) return void console.log(text);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/table.md`, text);
  writeFileSync(`${dir}/steps.jsonl`, "");
  for (const r of rows) appendFileSync(`${dir}/steps.jsonl`, `${JSON.stringify({ ...r, verdict: verdict(r) })}\n`);
}
