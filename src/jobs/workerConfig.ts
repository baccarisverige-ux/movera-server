import { timerLanes, type TimerHandler, type TimerLane, type TimerWorkerOptions } from "./timers.js";
import { RESTART_ONCE_KINDS } from "./parkedKinds.js";
import { maintenanceHandlers, NIGHTLY, SWEEP_IDEMPOTENCY_KEYS } from "./maintenance.js";
import { HOUSEKEEPING_KINDS } from "./housekeeping.js";
import { PAYOUT_CLOSE, PAYOUT_DRIVER } from "./payouts.js";
import { CARD_SWEEP } from "./cardSweep.js";
import { PAY_REQUEST_SCAN } from "../drivers/payRequest.js";
import { RIDE_CHECK_SCAN, rideCheckScanHandler } from "../safety/rideCheckServer.js";
import { pricingHandlers } from "../pricing/surge.js";
import { ALERT_SWEEP, alertSweepHandler, raiseParkedAlert } from "../alerts/detector.js";
import { dispatchHandlers, ROUND, WITHDRAW } from "../dispatch/runtime.js";
import { RADAR_ZONE_REPEAT, radarZoneRepeatHandler } from "../dispatch/tools.js";
import { NEAR_DROPOFF, PICKUP_GEOFENCE, rideHandlers } from "../trips/ride.js";
import { callHandlers } from "../calls/service.js";
import { etaHandler, TRIP_ETA } from "../trips/eta.js";
import type { Router } from "../maps/routing.js";
import { MOVERA_SEND, moveraSendHandler } from "../support/moveraMessage.js";
import { SUPPORT_AI, supportAiHandler } from "../support/ai/job.js";
import { SUPPORT_CHORES, supportChoresHandler } from "../support/chores.js";
import { SOS_SMS_LEFT, sosSmsLeftHandler } from "../safety/sosContactsSms.js";

export { RESTART_ONCE_KINDS, LOUD_PARKED_KINDS } from "./parkedKinds.js";

/** Trip GPS work (ETA, ride check, near drop-off, v0.18.93 the pickup arrival / waiting clock): its own lane, never on the general lanes (stress H1). */
export const TRIP_LANE_KINDS: readonly string[] = [TRIP_ETA, RIDE_CHECK_SCAN, NEAR_DROPOFF, PICKUP_GEOFENCE];

/**
 * B1.7 (stage S4 wave B1; owner W1 Q71 "Cleaning on its own lane, after a test proves it delays SOS escalation?" = "Yes,
 * after the proof", 2026-11-11; proof: test/jobs/housekeeping_lane.test.ts). Every clean-up and bookkeeping run: the 12
 * housekeeping jobs (0.14b), the hourly sweep and the nightly run, and (S4 0.14a) the payout timer and each driver's
 * payout step. They run only on the housekeeping lane; every other kind (incident_escalate, alert_sweep, booked rides,
 * calls, …) never waits behind them.
 */
export const HOUSEKEEPING_LANE_KINDS: readonly string[] = [...HOUSEKEEPING_KINDS, SWEEP_IDEMPOTENCY_KEYS, NIGHTLY, PAYOUT_CLOSE, PAYOUT_DRIVER, PAY_REQUEST_SCAN, MOVERA_SEND, CARD_SWEEP, SUPPORT_CHORES];

/** 0.18.323 (contract.json#supportDesk.aiFirst.job): the support AI's calls, each up to some seconds long, on loops of their own. */
export const AI_LANE_KINDS: readonly string[] = [SUPPORT_AI];
const AI_LANES = 2;

/**
 * The timer worker's handlers and lanes (S08 A1/A2, moved out of main.ts with no behaviour change).
 * Job 1 (fast dispatch): one lane only for dispatch rounds and withdrawals, the others for any timer (TIMER_LANES).
 * The real-router TRIP_ETA and RIDE_CHECK_SCAN handlers are set last on purpose, over the straight-line trip_eta that
 * dispatchHandlers carries.
 * B1.6b: `parked` = a parked trip or safety timer runs once more, and parking any timer raises the alert naming it at once.
 * B1.7: housekeeping on its own `housekeepingLanes` loops (HOUSEKEEPING_LANES, default 1), never on the general lanes.
 */
export function buildWorkerConfig(router: Router, o: { timerLanes: number; dispatchLanes: number; housekeepingLanes?: number; tripLanes?: number }, traffic?: Router): { handlers: Record<string, TimerHandler>; lanes: TimerLane[]; parked: Pick<TimerWorkerOptions, "restartOnce" | "onParked"> } {
  const handlers: Record<string, TimerHandler> = {
    ...maintenanceHandlers, ...dispatchHandlers, [RADAR_ZONE_REPEAT]: radarZoneRepeatHandler, ...rideHandlers, ...callHandlers, ...pricingHandlers,
    [ALERT_SWEEP]: alertSweepHandler, [MOVERA_SEND]: moveraSendHandler, [SUPPORT_CHORES]: supportChoresHandler, [SUPPORT_AI]: supportAiHandler,
    // R1: on the general lanes, never behind housekeeping (a safety SMS).
    [SOS_SMS_LEFT]: sosSmsLeftHandler,
  };
  handlers[TRIP_ETA] = etaHandler(router, traffic);
  handlers[RIDE_CHECK_SCAN] = rideCheckScanHandler(router);
  const lanes = timerLanes({ dispatchKinds: [ROUND, WITHDRAW], tripKinds: [...TRIP_LANE_KINDS], timerLanes: o.timerLanes, dispatchLanes: o.dispatchLanes, housekeepingKinds: [...HOUSEKEEPING_LANE_KINDS], housekeepingLanes: o.housekeepingLanes ?? 1, tripLanes: o.tripLanes ?? 1, ownKinds: [...AI_LANE_KINDS], ownLanes: AI_LANES });
  return { handlers, lanes, parked: { restartOnce: RESTART_ONCE_KINDS, onParked: raiseParkedAlert } };
}
