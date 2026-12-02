/** v0.18.189 (contract.json#biometricSignIn, migrations/0148_biometric_devices.sql): phones with biometric sign-in on. */
import type { Generated } from "kysely";

export interface BiometricDevicesTable {
  id: string;
  actor: "rider" | "driver";
  subject_id: string;
  device_id: string;
  platform: "ios" | "android";
  kind: "face" | "fingerprint" | "iris" | "unknown";
  token_sha256: string;
  prev_token_sha256: string | null;
  rotated_at: Date | null;
  prev_token_used: Generated<boolean>;
  session_id: string | null;
  last_sms_at: Date;
  created_at: Generated<Date>;
  last_used_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

/** v0.18.195 (contract.json#biometricSignIn.status / invitePush): what a phone reported; when the one-time push went. */
export interface BiometricStatusTable {
  actor: "rider" | "driver";
  subject_id: string;
  device_id: string;
  platform: "ios" | "android";
  capable: boolean;
  declined: boolean;
  reported_at: Date;
  invite_sent_at: Date | null;
}
