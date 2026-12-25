// The real apps' request cadences, per phone state (global plan step 60, T1 part 2). ONE table: the fake phones in
// phones.mjs read only this, and test/tools/loadtest_phones.test.ts checks the measured counts against it (G0: tool
// counts = request budgets within 10 %). Every number cites the app code on origin/main:
//   rider  = movera-rider-app  023c4520 (2026-12-24)     driver = Movera-driver-app 0ea50d8f (2026-12-24)
// Until 2026-12-25 the table was the apps of 2026-11-10 (Rules audits AUDIT-R09.md §3.1, GM3-DRIVER.md §3.2). The apps
// changed since: fewer polls (contract.json#loadCut 0.18.145, the badge and the messages poll gone), and more reads of
// the cars on the map (Home every 15 s, was 45) and of the pickup time on Choose ride (new). appSource.mjs now checks
// every period against the apps' source. A PR that changes a number says why.
//
// Entry fields: id (counter key), method, path(ctx) → path under /api/v1, every (seconds), source (file:line), constant (where the app writes `every`),
// dynamic (optional: the app takes the period from the answer, clamped), batch (optional: one tick sends several GETs),
// timer (optional: entries with the same timer are ONE app timer whose request changes with the state),
// immediate (optional: the app also asks at once when the state starts; otherwise the first tick is one period later,
// as Dart's Timer.periodic). Budgets are steady-state rates: a stay of T seconds is off by up to every/(2T).

/** Requests every periodic timer sends, per state. Timers with the same id keep running across a state change. */
// The apps ask again some seconds after the ANSWER on
// Home and Choose ride; the phones here keep a fixed grid, so they never ask less often than the app.
const LOAD_CUT = "contract.json#loadCut (0.18.145)";
const RIDER_WATCH_HOME = { id: "GET /rider/trips/active", timer: "rider_trip_watch", method: "GET", path: () => "/rider/trips/active", every: 60, constant: { file: "lib/features/ride_booking/application/rider_trip_watch.dart", line: 36, name: "this.streamUpEvery" }, source: `rider lib/features/ride_booking/application/rider_trip_watch.dart:36 (60 s while /rider/config/stream is connected, ${LOAD_CUT}; 8 s only while it is down)` };
const RIDER_PRESENCE = { id: "GET /rider/nearby-vehicles (presence)", method: "GET", path: (c) => `/rider/nearby-vehicles?lat=${c.lat.toFixed(5)}&lng=${c.lng.toFixed(5)}`, every: 15, immediate: true, constant: { file: "lib/features/home/application/home_presence.dart", line: 46, name: "defaultEvery" }, source: "rider lib/features/home/application/home_presence.dart:46 (15 s since 2026-12-10, was 45 s; asks at once when Home shows)" };
const RIDER_NEARBY = {
  id: "GET /rider/nearby-vehicles (choose)",
  method: "GET",
  path: (c) => `/rider/nearby-vehicles?lat=${c.lat.toFixed(5)}&lng=${c.lng.toFixed(5)}`,
  every: 5,
  immediate: true,
  // The app asks again after the server's refreshSeconds, clamped 5–30 s; the contract default is 5.
  dynamic: { field: "refreshSeconds", min: 5, max: 30 },
  constant: { file: "lib/features/ride_selection/data/nearby_cars_repository.dart", line: 17, name: "minRefresh" },
  source: "rider lib/features/ride_selection/data/nearby_cars_repository.dart:17 (clamp 5–30 s) + server answer refreshSeconds = contracts/contract.json#riderNearby.refreshSeconds 5",
};
const RIDER_PICKUP_ETA = {
  id: "GET /rider/pickup-eta",
  method: "GET",
  path: (c) => `/rider/pickup-eta?lat=${c.lat.toFixed(5)}&lng=${c.lng.toFixed(5)}`,
  every: 5,
  immediate: true,
  dynamic: { field: "pollAfterSeconds", min: 5, max: 60 },
  constant: { file: "lib/features/ride_selection/domain/live_pickup_eta.dart", line: 39, name: "minPoll" },
  source: "rider lib/features/ride_selection/domain/live_pickup_eta.dart:39 (Choose ride, application/live_eta_poller.dart; the next ask follows the answer's pollAfterSeconds, 5–60 s; contract.json#livePickupEta)",
};
const RIDER_SEARCH_CHECK = { id: "GET /trips/{id} (search check)", method: "GET", path: (c) => `/trips/${c.tripId}`, every: 15, constant: { file: "lib/features/finding_driver/application/finding_driver_controller.dart", line: 108, name: "this.serverCheckEvery" }, source: "rider lib/features/finding_driver/application/finding_driver_controller.dart:108 (after 3 min, every 15 s; app path is the /rides/{id} alias)" };

const DRIVER_GPS = { id: "POST /driver/location", method: "POST", path: () => "/driver/location", every: 10, immediate: true, body: "location", constant: { file: "lib/core/live/live_driver_services.dart", line: 984, name: "defaultEvery" }, source: "driver lib/core/live/live_driver_services.dart:984 (10 s), :1121 Timer.periodic, one at once at start" };
// Read only online and in or near an airport. Kept for every online driver: the most the app can send.
const DRIVER_AIRPORT = { id: "GET /driver/airport-queue", method: "GET", path: () => "/driver/airport-queue", every: 60, immediate: true, constant: { file: "lib/core/airport/airport_queue.dart", line: 73, name: "every" }, source: `driver lib/core/airport/airport_queue.dart:73 (60 s, was 20 s, ${LOAD_CUT}), :154 Timer.periodic, one at once at start` };
const DRIVER_BADGES = { id: "GET /driver/home-badges", method: "GET", path: () => "/driver/home-badges", every: 60, immediate: true, constant: { file: "lib/presentation/driver/documents/onboarding_refresh.dart", line: 11, name: "onboardingRefreshEvery" }, source: `driver lib/presentation/driver/documents/onboarding_refresh.dart:11 (60 s; one request instead of four, ${LOAD_CUT}) + lib/presentation/driver/home/home_account.dart:105 (only while Home is visible)` };
const DRIVER_SURGE = { id: "GET /driver/surge-map", method: "GET", path: () => "/driver/surge-map", every: 60, immediate: true, constant: { file: "lib/core/surge/surge_map.dart", line: 227, name: "this.every" }, source: "driver lib/core/surge/surge_map.dart:227 (every 60 s), :284 Timer.periodic, one at once when Home shows online" };
const routeTo = (to) => ({
  id: `GET /routes/driving (${to})`,
  method: "GET",
  path: (c) => `/routes/driving/${c.lng.toFixed(5)},${c.lat.toFixed(5)};${c.toLng.toFixed(5)},${c.toLat.toFixed(5)}`,
  every: 90,
  immediate: true,
  constant: { file: "lib/core/navigation/navigation_controller.dart", line: 226, name: "silentRefreshInterval" },
  source: "driver lib/core/navigation/navigation_controller.dart:226 (silentRefreshInterval 90 s), :484-496 (a new destination is routed at once)",
});
const DRIVER_ROUTE = routeTo("to pickup");
const DRIVER_ROUTE_DROPOFF = routeTo("to drop-off");

// LOADTEST_LIVE_SHARE=1 (set in the environment of phone-load.mjs) = every rider and driver on a ride shares: one PUT live-location
// per side every sendEverySeconds (8, the default) and the trip stream opened with ?live=true.
export const LIVE_SHARE = globalThis.process?.env?.LOADTEST_LIVE_SHARE === "1";
const RIDER_LIVE_SHARE = { id: "PUT /trips/{id}/live-location (rider)", method: "PUT", path: (c) => `/trips/${c.tripId}/live-location`, every: 8, immediate: true, body: "liveShare", constant: { file: "lib/features/active_ride/application/live_location_share.dart", line: 34, name: "this.every" }, source: "rider lib/features/active_ride/application/live_location_share.dart:34 (sendEverySeconds 8; one at once at start)" };
const DRIVER_LIVE_SHARE = { id: "PUT /trips/{id}/live-location (driver)", method: "PUT", path: (c) => `/trips/${c.tripId}/live-location`, every: 8, immediate: true, body: "liveShare", constant: { file: "lib/core/live/live_location_share.dart", line: 104, name: "this.every" }, source: "driver lib/core/live/live_location_share.dart:104 (sendEverySeconds 8; one at once at start)" };
/** The two sharing timers, also when sharing is off (appSource.mjs compares them always). */
export const LIVE_SHARE_TIMERS = Object.freeze({ rider: RIDER_LIVE_SHARE, driver: DRIVER_LIVE_SHARE });
const share = (list, extra) => (LIVE_SHARE ? [...list, extra] : list);

export const CADENCES = Object.freeze({
  // A ride on screen: the trip stream carries everything. The booked-ride banner read is sent only by a rider who also has
  // a booked ride (rider_trip_watch.dart, _hasBooked), and these riders have none; the unread badge polls no more.
  rider: {
    home: [RIDER_WATCH_HOME, RIDER_PRESENCE],
    choose: [RIDER_WATCH_HOME, RIDER_NEARBY, RIDER_PICKUP_ETA],
    finding: [],
    finding_late: [RIDER_SEARCH_CHECK],
    waiting: share([], RIDER_LIVE_SHARE),
    arrived: share([], RIDER_LIVE_SHARE),
    in_trip: [],
    receipt: [],
  },
  driver: {
    offline_home: [DRIVER_BADGES],
    online_idle: [DRIVER_GPS, DRIVER_AIRPORT, DRIVER_BADGES, DRIVER_SURGE],
    to_pickup: share([DRIVER_GPS, DRIVER_AIRPORT, DRIVER_ROUTE], DRIVER_LIVE_SHARE),
    // GM3 §3.2 has no own "arrived" column: the trip screen stays open, so the to-pickup timers keep running.
    at_pickup: share([DRIVER_GPS, DRIVER_AIRPORT, DRIVER_ROUTE], DRIVER_LIVE_SHARE),
    on_trip: [DRIVER_GPS, DRIVER_AIRPORT, DRIVER_ROUTE_DROPOFF],
  },
});

/** Requests the apps send on an event (not on a timer). Checked as requests per event, not per minute. */
export const REACTIONS = Object.freeze({
  rider: {
    rider_trip_changed: {
      // Per trip event of the rider (the server sends one for every trip event, streams.ts:128-133, no filter): the booked
      // list, and on Home also the active trip. On a ride screen without a booked ride there is no second read.
      requests: (state) => [
        { id: "reaction GET /rider/trips?kind=scheduled", method: "GET", path: "/rider/trips?kind=scheduled&limit=100" },
        ...(state === "home" || state === "choose" ? [{ id: "reaction GET /rider/trips/active", method: "GET", path: "/rider/trips/active" }] : []),
      ],
      perEvent: 2, // the most: Home; the exact number per state is requests(state)
      minGapSeconds: 0,
      source: "rider lib/features/ride_booking/application/rider_trip_watch.dart onConfigEvent (kind rider_trip_changed → _refreshList() + check()); lib/features/reservations/data/api_reservation_repository.dart:33 (booked list ?kind=scheduled&limit=100)",
    },
  },
  driver: {
    driver_reservations_changed: {
      requests: () => [
        { id: "reaction GET /driver/reservations?scope=open", method: "GET", path: "/driver/reservations?scope=open" },
        { id: "reaction GET /driver/reservations?scope=accepted", method: "GET", path: "/driver/reservations?scope=accepted" },
      ],
      perEvent: 2,
      minGapSeconds: 2,
      source: "driver lib/core/live/reservations_refresh.dart:11 (at most once per 2 s), lib/core/live/live_reservations.dart:19-35 (open + accepted)",
    },
  },
});

/**
 * Requests on entering a state / signing in (once). The phones' own flow requests (with bodies) are in phones.mjs:
 * rider POST /quotes on Choose ride (select_ride_quotes.dart:7, R09 P6; the expiry re-quote is not simulated),
 * POST /trips, cancel; driver accept / decline, head-to-pickup, arrive, board, start, complete.
 */
export const ON_ENTER = Object.freeze({
  rider: {
    signed_in: [{ id: "GET /rider/config", method: "GET", path: "/rider/config", source: "rider lib/core/config/api_rider_config_repository.dart:72 (path), :275-284 (config read with the stream, R09 P14)" }],
  },
  driver: {
    signed_in: [{ id: "GET /driver/config", method: "GET", path: "/driver/config", source: "driver lib/core/live/live_driver_config.dart:246 (every (re)connect, GM3 §2.3)" }],
    online_idle: [{ id: "GET /driver/offers", method: "GET", path: "/driver/offers", source: "driver lib/core/live/live_driver_services.dart:611-616 (offer list with the offer stream)" }],
    to_pickup: [{ id: "GET /trips/{id} (trip screen opens)", method: "GET", path: (c) => `/trips/${c.tripId}`, source: "driver lib/core/live/live_trip_commands.dart:251-252 (begin: read the trip, then head-to-pickup)" }],
  },
});

/** Streams each state keeps open (SSE). */
export const STREAMS = Object.freeze({
  rider: { config: "/rider/config/stream (always while signed in, R09 §2)", trip: "/trips/{id}/events (finding … receipt, rider lib/features/active_ride ride_completed.dart:137)" },
  driver: { config: "/driver/config/stream (signed in, live_driver_config.dart:206-337)", offers: "/driver/offers/stream (online and on a trip, GM3 §2.3)", trip: "/trips/{id}/events (a trip is open, api_driver_realtime.dart)" },
});

/** Requests per minute one phone sends in `state` from its timers (the request budget of that state). */
export function budgetPerMinute(app, state) {
  const out = {};
  for (const e of CADENCES[app][state] ?? []) out[e.id] = (60 / e.every) * (e.batch ? e.batch.length : 1);
  return out;
}

/** The whole table as rows (for the report and the step-60 proof). */
export function cadenceRows() {
  const rows = [];
  for (const [app, states] of Object.entries(CADENCES)) for (const [state, entries] of Object.entries(states)) for (const e of entries) rows.push({ app, state, id: e.id, everySeconds: e.every, perMinute: Number(((60 / e.every) * (e.batch ? e.batch.length : 1)).toFixed(2)), source: e.source });
  return rows;
}
