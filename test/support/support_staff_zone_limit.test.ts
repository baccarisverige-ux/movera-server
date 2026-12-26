import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { refreshWaiting } from "../../src/support/desk.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "./seed.js";

/**
 * The server alone keeps staff to the support conversations of their own zones (contract.json#supportDesk): the list with
 * its filters, orders, totals and counts, one conversation, the facts beside it, every command on it, the alerts and the
 * live events. A conversation without a zone belongs to the team of its country.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
/** Role support, Z001 only. */
let one: Admin;
let colleague: Admin;

type Place = "one" | "two";
type Name = "rider" | "driver" | "ride" | "held" | "movera" | "his" | "ended";
const ids = {} as Record<Place, Record<Name, string>>;
/** Without a zone: of the admin's own country, and of another one. */
let swedish: string;
let french: string;
const riders: Rider[] = [];
let driver: Driver;
const trips = {} as Record<Place, string>;
const ZONE: Record<Place, string> = { one: "Z001", two: "Z002" };
const WORDS: Record<Place | "FR", string> = { one: "words of zone one", two: "words of zone two", FR: "words from France" };

let nr = 0;
/** One conversation with one unanswered message of the person, saved as the app's call saves it. */
async function write(who: Rider | Driver, text: string, set: { zone_id: string | null; country: string; trip_id?: string; origin?: "movera"; opened_by?: "admin"; visible_to_person?: true; assigned_admin_id?: string; status?: "resolved"; solved_by?: string; solved_at?: Date }): Promise<string> {
  await sim.advance(2);
  const side = who === driver ? "driver" : "rider";
  const at = sim.clock.now;
  const id = `tkt_zone_${String(++nr).padStart(2, "0")}`;
  await sim.db.insertInto("support_tickets").values({ ticket_id: id, opened_by: side, rider_id: side === "rider" ? who.id : null, driver_id: side === "driver" ? who.id : null, trip_id: null, category: "help", subject: text, priority: "normal", created_at: at, updated_at: at, last_message_at: at, ...set }).execute();
  await sim.db.insertInto("ticket_messages").values({ message_id: `tmg_zone_${nr}`, ticket_id: id, sender: side, admin_id: null, text, at }).execute();
  await refreshWaiting(sim.db, id);
  return id;
}
const stored = () => Promise.all([sim.db.selectFrom("support_tickets").selectAll().orderBy("ticket_id").execute(), sim.db.selectFrom("ticket_messages").select(["message_id"]).orderBy("n").execute()]);
const list = async (who: Admin, query = "") => {
  const res = await who.get(`/admin/tickets?limit=100${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const idsOf = (body: Json) => (body["items"] as Json[]).map((t) => t["ticketId"] as string).sort();
const mine = () => [...Object.values(ids.one), swedish];
const foreign = () => [...Object.values(ids.two), french];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  riders.push(await sim.rider(0), await sim.rider(1));
  driver = await sim.driver(1);
  owner = await sim.owner();
  one = await sim.admin("support", ["Z001"]);
  colleague = await sim.admin("support");
  for (const place of ["one", "two"] as const) {
    const zone = { zone_id: ZONE[place], country: "SE" };
    const at = {} as Record<Name, string>;
    trips[place] = await insertTrip(sim.db, riders[0]!.id, { status: "completed", driverId: driver.id });
    await sim.db.updateTable("trips").set({ zone_id: ZONE[place] }).where("trip_id", "=", trips[place]).execute();
    at.rider = await write(riders[0]!, WORDS[place], zone);
    at.driver = await write(driver, WORDS[place], zone);
    at.ride = await write(riders[0]!, WORDS[place], { ...zone, trip_id: trips[place] });
    at.held = await write(riders[1]!, WORDS[place], zone);
    at.movera = await write(driver, WORDS[place], { ...zone, origin: "movera", opened_by: "admin", visible_to_person: true });
    // From before his zones were changed: one he has himself, and one he ended.
    at.his = await write(riders[1]!, WORDS[place], { ...zone, assigned_admin_id: one.id });
    at.ended = await write(riders[0]!, WORDS[place], { ...zone, status: "resolved", solved_by: one.id, solved_at: sim.clock.now });
    expect((await colleague.post(`/admin/tickets/${at.held}/claim`, {})).status).toBe(200);
    ids[place] = at;
  }
  swedish = await write(riders[1]!, WORDS.one, { zone_id: null, country: "SE" });
  french = await write(riders[1]!, WORDS.FR, { zone_id: null, country: "FR" });
}, 60_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("GET /admin/tickets: only his own zones", () => {
  it("his own zone and his country's zone-less one come as before; a Super admin gets all", async () => {
    expect(idsOf(await list(one))).toEqual(mine().sort());
    expect(idsOf(await list(owner))).toEqual([...mine(), ...foreign()].sort());
  });

  it.each([
    "&order=waiting", "&order=newest", "&status=open", "&status=open&status=pending", "&status=resolved&status=closed", "&stage=new", "&stage=ongoing", "&stage=closed", "&personKind=rider", "&personKind=driver",
    "&order=newest&personKind=rider&stage=new&counts=true", "&assignedTo=none", "&origin=person", "&origin=movera", "&priority=normal", "&country=SE", "&zoneId=Z001",
  ])("with %s: what a Super admin gets there, less the other zone and the other country", async (query) => {
    const all = idsOf(await list(owner, query));
    expect(all.filter((id) => mine().includes(id)).length).toBeGreaterThan(0);
    const his = await list(one, query);
    expect(idsOf(his)).toEqual(all.filter((id) => mine().includes(id)));
    expect(JSON.stringify(his)).not.toContain(WORDS.two);
    expect(JSON.stringify(his)).not.toContain(WORDS.FR);
  });

  it("asked by the ride, the person, the holder, the id or the words of the other zone: nothing of it", async () => {
    const asked = [`&tripId=${trips.two}`, `&q=${trips.two}`, `&q=${ids.two.rider}`, `&q=${encodeURIComponent(WORDS.two)}`, `&q=${encodeURIComponent(WORDS.FR)}`];
    for (const query of asked) {
      expect((await list(one, `${query}&total=true`)), query).toMatchObject({ items: [], total: 0 });
      expect(idsOf(await list(owner, query)).length, query).toBeGreaterThan(0);
    }
    for (const query of [`&riderId=${riders[0]!.id}`, `&driverId=${driver.id}`, `&assignedTo=${colleague.id}`]) {
      const his = idsOf(await list(one, query));
      expect(his.length, query).toBeGreaterThan(0);
      expect(his.filter((id) => foreign().includes(id)), query).toEqual([]);
    }
  });

  it("his own ones: the one he has in his zone, not the one he still has in the other zone", async () => {
    expect(idsOf(await list(one, "&assignedTo=me"))).toEqual([ids.one.his]);
    expect(idsOf(await list(owner, `&assignedTo=${one.id}`))).toEqual([ids.one.his, ids.two.his].sort());
  });

  it("the other zone or the other country as a filter is refused or empty", async () => {
    const zone = await one.get("/admin/tickets?zoneId=Z002");
    expect([zone.status, zone.body["reason"]]).toEqual([403, "zone_out_of_scope"]);
    const france = await one.get("/admin/tickets?country=FR&total=true&counts=true");
    expect(france.status === 403 ? [] : france.body["items"]).toEqual([]);
  });

  it("the total, and the counts with the unread ones, count only his", async () => {
    const his = await list(one, "&total=true&counts=true");
    expect(his["total"]).toBe(mine().length);
    // Riders: rider, ride and the zone-less one are new, held and his are ongoing, one has ended. Drivers: driver and movera.
    expect(his["counts"]).toMatchObject({ rider: { unread: 5, new: 3, ongoing: 2, closed: 1 }, driver: { unread: 2, new: 2, ongoing: 0, closed: 0 } });
    const all = await list(owner, "&total=true&counts=true");
    expect(all["total"]).toBe(mine().length + foreign().length);
    expect(all["counts"]).toMatchObject({ rider: { unread: 10, closed: 2 }, driver: { unread: 4 } });
  });

  it.each(["waiting", "newest"])("page after page (%s): the other zone never comes", async (order) => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = (await one.get(`/admin/tickets?limit=2&order=${order}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).body;
      seen.push(...(page["items"] as Json[]).map((t) => t["ticketId"] as string));
      cursor = page["nextCursor"] as string | null;
    } while (cursor);
    expect(seen.sort()).toEqual(mine().sort());
  });
});

describe("one conversation: 403 zone_out_of_scope outside his zones", () => {
  const OUT = [403, "zone_out_of_scope"];

  it.each(["", "/context", "/context/reports"])("GET /admin/tickets/{ticketId}%s", async (path) => {
    for (const id of foreign()) {
      const res = await one.get(`/admin/tickets/${id}${path}`);
      expect([res.status, res.body["reason"]], id).toEqual(OUT);
      expect(JSON.stringify(res.body)).not.toMatch(/words/);
      expect((await owner.get(`/admin/tickets/${id}${path}`)).status, id).toBe(200);
    }
    for (const id of [ids.one.rider, ids.one.driver, ids.one.ride, ids.one.movera, ids.one.his, ids.one.ended, swedish]) expect((await one.get(`/admin/tickets/${id}${path}`)).status, id).toBe(200);
    // Of his own zone, but a colleague has it: another rule (0.18.308).
    expect((await one.get(`/admin/tickets/${ids.one.held}${path}`)).body["reason"]).toBe("ticket_held_by_other");
  });

  it("every command is refused, and nothing changes", async () => {
    const commands: [string, Json][] = [
      ["reply", { text: "Hej" }], ["reply", { text: "Hej", status: "closed" }], ["claim", {}], ["leave", {}], ["note", { note: "For us" }], ["assign", { adminId: one.id, reason: "Mine" }], ["assign", { adminId: colleague.id, reason: "Yours" }], ["assign", { adminId: null, reason: "Free" }],
      ["topic", { category: "account" }], ["waiting", { waiting: true }], ["solve", {}], ["finish", {}], ["finish", { text: "Hej" }], ["reopen", { reason: "Again" }], ["case", { reason: "Safety" }], ["close", {}],
    ];
    const before = await stored();
    for (const id of foreign()) {
      for (const [verb, body] of commands) {
        const res = await one.post(`/admin/tickets/${id}/${verb}`, body);
        expect([res.status, res.body["reason"]], `${verb} ${id}`).toEqual(OUT);
      }
    }
    expect(await stored()).toEqual(before);
  });

  it("a conversation of the other zone is not handed to him either", async () => {
    const res = await owner.post(`/admin/tickets/${ids.two.rider}/assign`, { adminId: one.id, reason: "Please" });
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect((await sim.db.selectFrom("support_tickets").select("assigned_admin_id").where("ticket_id", "=", ids.two.rider).executeTakeFirstOrThrow()).assigned_admin_id).toBeNull();
  });
});

describe("what tells him about conversations", () => {
  it("the alerts of waiting conversations: only his", async () => {
    await sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
    const tickets = async (who: Admin) => {
      const book = await who.get("/admin/alerts/book?country=SE");
      expect(book.status, JSON.stringify(book.body)).toBe(200);
      return (book.body["alerts"] as Json[]).filter((a) => a["kind"] === "ticket_open").map((a) => a["ref"]["ticketId"] as string).sort();
    };
    const waits = (id: string) => id !== ids.one.ended && id !== ids.two.ended;
    expect(await tickets(one)).toEqual(mine().filter(waits).sort());
    expect(await tickets(owner)).toEqual([...mine(), ...Object.values(ids.two)].filter(waits).sort());
    expect((await one.get("/admin/alerts/book?country=FR")).status).toBe(403);
  });

  it("the live events: only his", async () => {
    // One change on each, so each has an event with its zone of now.
    await sim.db.updateTable("support_tickets").set({ priority: "high" }).execute();
    const newest = Number((await sim.db.selectFrom("admin_live_events").select((eb) => eb.fn.max("sequence").as("n")).executeTakeFirstOrThrow()).n);
    const heard = async (who: Admin) => {
      const res = await who.get(`/admin/events?after=${newest - mine().length - foreign().length}&limit=200`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return [...new Set((res.body["items"] as Json[]).filter((e) => e["type"] === "ticket.changed").map((e) => e["entityId"] as string))].sort();
    };
    expect(await heard(one)).toEqual(mine().sort());
    expect(await heard(owner)).toEqual([...mine(), ...foreign()].sort());
  });
});
