import type { ColumnType } from "kysely";
import { contract } from "../contract/contract.js";
import type { Database } from "../db/schema.js";

/**
 * "Verify your identity" (owner 2026-12-22, job 33 package 2; contract.json#driverOnboarding.identityCheck, v0.18.237). Every
 * name the apps see lives in THIS file only; test/identity/identity_line.test.ts holds it against the contract copy.
 */

/** What POST /driver/identity/sessions/{id}/finish answers. ready = a scan for a person to look at; it is NOT approved. */
export type IdentityResult = "ready" | "retry" | "sent_to_support";

/** The turns of the ring; the server picks the order. `front` = looking straight ahead, allowed anywhere, never asked. */
export const STEPS = ["right", "left", "up", "down"] as const;
export type Step = (typeof STEPS)[number];
export type FrameLabel = Step | "front";
export const FRAME_LABELS: readonly string[] = [...STEPS, "front"];

/** Why a check waits for a person. */
export type ReviewReason = "scan_ready" | "three_failures" | "no_attestation";

export const CHALLENGE_SECONDS = 60;
export const FRAMES = { min: 4, max: 6, maxBytes: 200 * 1024 } as const;
export const ATTESTATION_MAX_BYTES = 16 * 1024;

/** The document a person approves after the check (contract.json#driverOnboarding.infoSession), and the photo it may send to review. */
export const INFO_SESSION = "info_session";
export const PROFILE_PHOTO = "profile_photo";

/** The third failure goes to support. */
export const MAX_FAILURES = 3;
/** Checks one driver may start in 24 hours (each one costs money with a real provider). */
export const MAX_STARTS_PER_DAY = 10;

/** The sign-up line: apps from here know info_session_needed, and from CHECKING_SINCE info_session_checking (older apps never get them). */
const LINE = (contract as unknown as { driverOnboarding: { identityCheck: { since: string; line: { checkingSince: string } } } }).driverOnboarding.identityCheck;
export const LINE_SINCE = LINE.since;
export const CHECKING_SINCE = LINE.line.checkingSince;

/** Error reasons (ApiError.reason). */
export const REASON = {
  off: "identity_check_off",
  noProvider: "identity_provider_missing",
  noAnswer: "identity_no_answer",
  alreadyDone: "identity_already_approved",
  withSupport: "identity_sent_to_support",
  waiting: "identity_waiting_for_review",
  used: "identity_session_used",
  expired: "identity_session_expired",
  frames: "identity_frames_invalid",
  closed: "identity_session_closed",
  tooMany: "identity_too_many_checks",
  notFound: "identity_session_not_found",
} as const;

export type SessionStarted = { sessionId: string; provider: string; providerSessionId: string; steps: Step[]; expiresAt: string; triesLeft: number };
export type SessionFinished = { sessionId: string; result: IdentityResult; triesLeft: number; profilePhoto?: "in_review" };
export type IdentitySetting = { country: string; enabled: boolean; providerConnected: boolean; updatedAt: string | null; updatedBy: string | null };
export type IdentityReview = { sessionId: string; driverId: string; country: string | null; reason: ReviewReason; at: string };

/** The tables of migrations 0220 and 0221 (kept here, not in db/schema, while the feature is behind its switch). */
export interface IdentityTables {
  /** counter: a bigint, so the database gives it as text. */
  identity_app_keys: { key_id: string; driver_id: string; public_key: string; counter: ColumnType<string, number, number>; created_at: Date; used_at: Date };
  identity_check_settings: { country: string; enabled: boolean; updated_at: Date; updated_by: string };
  identity_sessions: {
    session_id: string;
    driver_id: string;
    provider: string;
    provider_session_id: string;
    steps: Step[];
    expires_at: Date;
    result: ColumnType<IdentityResult | null, IdentityResult | null | undefined, IdentityResult | null>;
    review_reason: ColumnType<ReviewReason | null, ReviewReason | null | undefined, ReviewReason | null>;
    photo_to_review: ColumnType<boolean, boolean | undefined, boolean>;
    created_at: Date;
    judging_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
    finished_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  };
}
export type IdentityDatabase = Database & IdentityTables;
