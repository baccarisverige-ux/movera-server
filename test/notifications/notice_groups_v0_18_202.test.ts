import { readdirSync, readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { contractJson } from "../../src/contract/contract.js";
import { splitSql } from "../../src/db/splitSql.js";
import { notify } from "../../src/notifications/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.202 (contract.json#driverNoticeGroups, fixtures/notice_groups.json; owner 2026-12-04 driver "Meddelanden" tab,
 * Fable decisions): the server sets Notification.group / important from the contract's one table, filters the list by
 * group / excludeGroup, answers GET /notifications/unread-counts, and backfills the old rows.
 */
type Entry = { kind: string; group: string; important: boolean };
const TABLE = contractJson<{ groups: string[]; kinds: Entry[] }>("fixtures/notice_groups.json");

/** Every kind the server writes to a DRIVER (bell rows), found by reading src (see the source scan below). */
const DRIVER_BELL_KINDS = [
  "fleet_invitation", "fleet_membership", "document_approved", "document_rejected", "document_expiring", "document_expired", "vehicle_approved", "vehicle_rejected", "vehicle_blocked",
  "reservation_new", "reservation_popup", "reservation_reminder", "reservation_go_online", "reservation_lost", "reservation_changed",
  "reservation_change_ask", "reservation_unassigned", "reservation_not_started", "reservation_assigned", "reservation_offered",
  "reservation_leave_now", "reservation_late_risk", "reservation_taken_back", "reservation_driver_found", "reservation_no_driver",
  "reservation_no_driver_found", "heading_not_to_rider", "trip_taken_back", "next_trip_cancelled", "driver_pay_changed",
  "driver_refund_taken", "driver_trip_update", "route_change", "set_offline", "finish_sign_up", "driver_pay_movera", "support_reply",
  "signed_in_elsewhere", "phone_changed", "email_changed", "review_warning", "ride_check", "movera_message",
  // v0.18.226 (contract.json#payoutHold.bankChange): the bank change notice.
  "bank_changed",
];
/**
 * Kinds added to the table after migration 0156's backfill: no row of them is older than notify() setting the group, so
 * the (applied, never edited) backfill does not list them. v0.18.226: bank_changed (payoutHold.bankChange).
 * v0.18.332: bank_approved and bank_refused (driverBankDetails.review).
 */
const AFTER_BACKFILL = ["bank_changed", "bank_approved", "bank_refused"];
/** Push only (bell false): never in the list or the counts, so they need no group. */
// v0.18.220 (contract.json#silentWhileOnline.push): + still_online, the one push to a driver who went silent while online.
// v0.18.246 (bookedRide.cancelledByBlock): + reservation_rider_blocked, to the rider, push only.
const PUSH_ONLY = ["new_offer", "call_ringing", "biometric_invite", "still_online", "reservation_rider_blocked"];
/** Rider-only kinds (rider notices never get a group). */
// Fable security H3 (contract.json#cardPayments.holdRenewal): card_confirm_needed, the rider is asked to confirm a renewed hold.
// v0.18.228 (contract.json#debtWallet.notices): card_debt_paid_by_credit, Movera credit paid a card debt.
const RIDER_ONLY = ["refund", "receipt", "wallet_credit", "card_confirm_needed", "card_debt_paid_by_credit", "card_debt_paid", "card_debt_try_failed", "card_debt_try_stopped", "card_debt_try_needs_you"];

let database: TestDatabase;
let app: Awaited<ReturnType<typeof testWorld>>;
const clock = { now: new Date("2026-12-04T08:00:00Z") };
let driver: { headers: Record<string, string>; id: string };
let rider: { headers: Record<string, string>; id: string };
const subject = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const d = await signIn(app, TEST_PHONES[0]!, "driver");
  driver = { headers: d.headers, id: subject(d.token) };
  const r = await signIn(app, TEST_PHONES[1]!, "rider");
  rider = { headers: r.headers, id: subject(r.token) };
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

let tick = 0;
const at = () => new Date(clock.now.getTime() + ++tick * 1000);
const send = (kind: string, extra: { audience?: "rider" | "driver"; bell?: boolean; subjectId?: string } = {}) =>
  notify(database.db, { audience: extra.audience ?? "driver", subjectId: extra.subjectId ?? (extra.audience === "rider" ? rider.id : driver.id), kind, title: kind, body: kind, ...(extra.bell === false ? { bell: false } : {}) }, at());
const list = async (query: string, who = driver.headers) => {
  const res = await call(app, "GET", `/notifications${query}`, who);
  return res;
};
const counts = async (who = driver.headers) => {
  const res = await call(app, "GET", "/notifications/unread-counts", who);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};

async function resetRows() {
  await database.db.deleteFrom("notifications").execute();
}

describe("the contract table covers every kind the server sends to a driver", () => {
  it("each driver bell kind resolves to a valid group (an unmapped kind fails here)", async () => {
    const { noticeGroupOf } = await import("../../src/notifications/groups.js");
    for (const kind of DRIVER_BELL_KINDS) {
      const g = noticeGroupOf("driver", kind);
      expect(g.group, kind).not.toBeNull();
      expect(TABLE.groups).toContain(g.group);
    }
    for (const kind of RIDER_ONLY) expect(noticeGroupOf("rider", kind)).toEqual({ group: null, important: false });
    expect(noticeGroupOf("rider", "support_reply")).toEqual({ group: null, important: false });
  });
  it("exact kinds win over wildcards; important follows the table", async () => {
    const { noticeGroupOf } = await import("../../src/notifications/groups.js");
    expect(noticeGroupOf("driver", "document_rejected")).toEqual({ group: "account", important: true });
    expect(noticeGroupOf("driver", "document_approved")).toEqual({ group: "account", important: false });
    expect(noticeGroupOf("driver", "reservation_lost")).toEqual({ group: "trips", important: true });
    expect(noticeGroupOf("driver", "reservation_new")).toEqual({ group: "trips", important: false });
    expect(noticeGroupOf("driver", "movera_message")).toEqual({ group: "messages", important: true });
    // Owner 2026-12-05: a support answer is important (bell + sound).
    expect(noticeGroupOf("driver", "support_reply")).toEqual({ group: "messages", important: true });
    expect(noticeGroupOf("driver", "surge_started")).toEqual({ group: null, important: false });
  });
  it("source scan: every literal kind given to notify() in src is a known driver, rider or push-only kind", () => {
    const known = new Set([...DRIVER_BELL_KINDS, ...PUSH_ONLY, ...RIDER_ONLY]);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    const src = new URL("../../src", import.meta.url).pathname;
    walk(src);
    const found = new Set<string>();
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/notify\([^;]*?kind: "([a-z_]+)"/gs)) found.add(m[1]!);
      for (const m of text.matchAll(/(?:KIND|_KIND|kind)\s*=\s*"([a-z][a-z_]+)"/g)) if (/notif|push|notice/i.test(f.slice(src.length)) || text.includes("notify(")) found.add(m[1]!);
    }
    const reservationKinds = /type PushKind = ([^;]+);/.exec(readFileSync(new URL("../../src/reservations/service.ts", import.meta.url), "utf8"))![1]!.match(/"([a-z_]+)"/g)!.map((s) => s.slice(1, -1));
    expect(reservationKinds).toHaveLength(17);
    for (const k of reservationKinds) expect(DRIVER_BELL_KINDS, k).toContain(k);
    const unknown = [...found].filter((k) => !known.has(k));
    expect(unknown).toEqual([]);
  });
});

describe("notify() stores group and important", () => {
  it("driver_trip_update → trips/true, fleet_invitation → account/false, support_reply → messages; rider rows get none", async () => {
    await resetRows();
    for (const k of ["driver_trip_update", "fleet_invitation", "support_reply"]) await send(k);
    await send("support_reply", { audience: "rider" });
    const rows = await database.db.selectFrom("notifications").select(["audience", "kind", "notice_group", "important"]).orderBy("created_at").execute();
    expect(rows).toEqual([
      { audience: "driver", kind: "driver_trip_update", notice_group: "trips", important: true },
      { audience: "driver", kind: "fleet_invitation", notice_group: "account", important: false },
      { audience: "driver", kind: "support_reply", notice_group: "messages", important: true },
      { audience: "rider", kind: "support_reply", notice_group: null, important: false },
    ]);
  });
  it("the list shows group and important; the rider's fields stay as they were", async () => {
    const items = (await list("")).json().items;
    expect(items.map((n: { kind: string; group?: string; important?: boolean }) => [n.kind, n.group, n.important])).toEqual([
      ["support_reply", "messages", true], ["fleet_invitation", "account", false], ["driver_trip_update", "trips", true],
    ]);
    const r = (await list("", rider.headers)).json().items[0];
    expect(Object.keys(r).sort()).toEqual(["at", "audience", "body", "kind", "notificationId", "read", "title"]);
    expect(typeof r.read).toBe("boolean");
    expect(r.at).toMatch(/Z$/);
  });
});

describe("GET /notifications group / excludeGroup", () => {
  beforeAll(async () => {
    await resetRows();
    for (const k of ["route_change", "support_reply", "payout_sent", "fleet_invitation", "support_reply", "new_unknown_kind"]) await send(k);
  });
  it("?group=messages: only those rows", async () => {
    const items = (await list("?group=messages")).json().items;
    expect(items.map((n: { kind: string }) => n.kind)).toEqual(["support_reply", "support_reply"]);
  });
  it("?group=trips&group=money: both groups", async () => {
    expect((await list("?group=trips&group=money")).json().items.map((n: { kind: string }) => n.kind)).toEqual(["payout_sent", "route_change"]);
  });
  it("?excludeGroup=messages: everything else, rows without a group too", async () => {
    const items = (await list("?excludeGroup=messages")).json().items;
    expect(items.map((n: { kind: string }) => n.kind)).toEqual(["new_unknown_kind", "fleet_invitation", "payout_sent", "route_change"]);
  });
  it("both → 400 group_and_exclude; an unknown group → 400", async () => {
    const both = await list("?group=trips&excludeGroup=messages");
    expect(both.statusCode).toBe(400);
    expect(both.json().reason).toBe("group_and_exclude");
    expect((await list("?group=bonus")).statusCode).toBe(400);
  });
  it("the cursor pages inside a filter without skipping or repeating", async () => {
    await resetRows();
    const want: string[] = [];
    for (let n = 0; n < 7; n++) {
      want.push(await send("support_reply"));
      await send("route_change");
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: { notificationId: string }[]; nextCursor: string | null } = (await list(`?group=messages&limit=3${cursor ? `&cursor=${cursor}` : ""}`)).json();
      seen.push(...page.items.map((n: { notificationId: string }) => n.notificationId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([...want].reverse());
  });
});

describe("GET /notifications/unread-counts", () => {
  beforeAll(async () => {
    await resetRows();
    await send("driver_trip_update"); // trips, important
    await send("route_change"); // trips
    await send("payout_sent"); // money
    await send("signed_in_elsewhere"); // account, important
    await send("support_reply"); // messages
    await send("support_reply"); // messages
    await send("brand_new_kind"); // no group
    await send("new_offer", { bell: false }); // push only: nowhere
    await send("surge_started"); // hidden on the driver: nowhere
    await send("trip_message"); // hidden on the driver: nowhere
  });
  it("total, important, each group and ungrouped for a seeded driver", async () => {
    expect(await counts()).toEqual({ total: 7, important: 4, byGroup: { trips: 2, money: 1, account: 1, messages: 2 }, ungrouped: 1 });
  });
  it("the badge and the list agree: hidden kinds and push-only rows are in neither", async () => {
    const items = (await list("?unreadOnly=true")).json().items;
    expect(items).toHaveLength(7);
    expect(items.map((n: { kind: string }) => n.kind)).not.toContain("surge_started");
    expect(items.map((n: { kind: string }) => n.kind)).not.toContain("trip_message");
  });
  it("marking one read lowers exactly the right numbers", async () => {
    const row = await database.db.selectFrom("notifications").select("notification_id").where("kind", "=", "driver_trip_update").executeTakeFirstOrThrow();
    expect((await call(app, "POST", `/notifications/${row.notification_id}/read`, driver.headers)).statusCode).toBe(200);
    expect(await counts()).toEqual({ total: 6, important: 3, byGroup: { trips: 1, money: 1, account: 1, messages: 2 }, ungrouped: 1 });
  });
  it("a rider gets a valid answer (no groups, everything ungrouped)", async () => {
    await send("refund", { audience: "rider" });
    expect(await counts(rider.headers)).toEqual({ total: 1, important: 0, byGroup: { trips: 0, money: 0, account: 0, messages: 0 }, ungrouped: 1 });
  });
});

describe("backfill (migration 0156)", () => {
  const backfillSql = () => readFileSync(new URL("../../migrations/0156_notification_groups_backfill.sql", import.meta.url), "utf8");
  const run = async () => {
    for (const s of splitSql(backfillSql())) await sql.raw(s).execute(database.db);
  };
  it("the SQL mapping is the contract table, entry for entry", () => {
    const rows = [...backfillSql().matchAll(/\('([a-z_*]+)', '([a-z]+)', (true|false)\)/g)].map((m) => ({ kind: m[1], group: m[2], important: m[3] === "true" }));
    // Fable 2026-12-05: old support_reply rows stay important false; only new ones (notify) are important.
    expect(rows).toEqual(TABLE.kinds.filter((k) => !AFTER_BACKFILL.includes(k.kind)).map((k) => (k.kind === "support_reply" ? { ...k, important: false } : k)));
  });
  it("old rows get the table's group and important; ungrouped 0; running it again changes nothing", async () => {
    await resetRows();
    for (const k of DRIVER_BELL_KINDS.filter((x) => !AFTER_BACKFILL.includes(x))) await send(k);
    await send("support_reply", { audience: "rider" });
    await database.db.updateTable("notifications").set({ notice_group: null, important: false }).execute();
    await run();
    const { noticeGroupOf } = await import("../../src/notifications/groups.js");
    const rows = await database.db.selectFrom("notifications").select(["audience", "kind", "notice_group", "important"]).execute();
    for (const r of rows) {
      const want = noticeGroupOf(r.audience, r.kind);
      const important = r.kind === "support_reply" ? false : want.important;
      expect([r.kind, r.notice_group, r.important]).toEqual([r.kind, want.group, important]);
    }
    expect((await counts()).ungrouped).toBe(0);
    // An old support answer stays not important; a new one is.
    expect((await database.db.selectFrom("notifications").select("important").where("kind", "=", "support_reply").where("audience", "=", "driver").executeTakeFirstOrThrow()).important).toBe(false);
    const before = JSON.stringify(rows);
    await run();
    expect(JSON.stringify(await database.db.selectFrom("notifications").select(["audience", "kind", "notice_group", "important"]).execute())).toBe(before);
  });
});
