import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/** An ended conversation is not handed to a colleague: the same refusal as for take and waiting (409 ticket_not_open). */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;

async function open(who: Rider | Driver): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: "My bag is in the car." });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
const act = (who: Admin, id: string, verb: string, body: Json = {}) => who.post(`/admin/tickets/${id}/${verb}`, body);
async function ok(who: Admin, id: string, verb: string, body: Json = {}): Promise<Json> {
  const res = await act(who, id, verb, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const hand = (who: Admin, id: string, to: Admin) => act(who, id, "assign", { adminId: to.id, reason: "Knows the case" });
/** Everything a hand-over writes: the ticket, its messages, the log. */
const kept = async (id: string) => ({
  row: await sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow(),
  messages: await sim.db.selectFrom("ticket_messages").selectAll().where("ticket_id", "=", id).orderBy("n").execute(),
  log: await sim.db.selectFrom("admin_audit").select(["audit_id", "action"]).where("target_id", "=", id).orderBy("audit_id").execute(),
});

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  await sim.db.updateTable("admins").set({ first_name: "Bo" }).where("admin_id", "=", bo.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(120);
});

const ENDS: [string, string, Json][] = [
  ["finished", "finish", { text: "We found it." }],
  ["solved", "solve", {}],
  ["closed", "reply", { text: "We found it.", status: "closed" }],
];

describe("an ended conversation is not handed over", () => {
  for (const [name, verb, body] of ENDS) {
    for (const person of ["rider", "driver"] as const) {
      it(`${name}, of a ${person}: refused for who took part and for a Super admin; no holder, no line, no log row, the person reads the same`, async () => {
        const who = person === "rider" ? rider : driver;
        const id = await open(who);
        await ok(anna, id, "claim");
        await ok(anna, id, verb, body);
        await sim.advance(60);
        // The person's own opening is written on the ticket (read up to here), so it comes first.
        const read = (await who.get(`/support/tickets/${id}`)).body;
        const before = await kept(id);
        for (const staff of [anna, owner]) {
          const res = await hand(staff, id, bo);
          expect([res.status, res.body["code"], res.body["reason"]]).toEqual([409, "invalid_transition", "ticket_not_open"]);
        }
        expect(await kept(id)).toEqual(before);
        expect(before.row.assigned_admin_id).toBeNull();
        expect((await who.get(`/support/tickets/${id}`)).body).toEqual(read);
      });
    }
  }

  it("open again, it is handed over as before, with the joined line", async () => {
    const id = await open(rider);
    await ok(anna, id, "finish", { text: "We found it." });
    await ok(anna, id, "reopen", { reason: "Not found after all" });
    expect(await ok(anna, id, "assign", { adminId: bo.id, reason: "Knows the case" })).toMatchObject({ assignedTo: { adminId: bo.id } });
    expect((await kept(id)).messages.at(-1)).toMatchObject({ admin_id: bo.id, auto: "support_joined" });
  });

  it("one that waits for the person is handed over as before", async () => {
    const id = await open(driver);
    await ok(anna, id, "reply", { text: "Which car was it?" });
    expect((await kept(id)).row.status).toBe("pending");
    expect((await hand(anna, id, bo)).status).toBe(200);
  });

  it("given to nobody, an ended conversation stays without a holder and without a new line", async () => {
    const id = await open(rider);
    await ok(anna, id, "finish", { text: "We found it." });
    const before = await kept(id);
    await ok(anna, id, "assign", { adminId: null, reason: "Free" });
    const after = await kept(id);
    expect([after.row.assigned_admin_id, after.row.status, after.messages]).toEqual([null, "resolved", before.messages]);
  });
});
