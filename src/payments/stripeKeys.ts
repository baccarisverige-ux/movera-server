/**
 * Contract v0.18.136 stripeFees.keys + stripeFees.status (DRAFT; live mode, owner 2026-11-21 "Yes, build live mode now
 * (Recommended)"). A leaf module (env.ts imports it): the server's Stripe mode from its env, never a key in the answer.
 */
export type StripeMode = "test" | "live";
export type StripeOffReason = "no_keys" | "keys_incomplete" | "mixed_keys" | "bad_webhook_secret" | "test_keys_in_production" | "live_keys_outside_production";
/** contract.json#stripeFees.status: StripeStatus. Never a key or any part of one. */
export type StripeKeyStatus = { mode: StripeMode } | { mode: "off"; reason: StripeOffReason };
export type StripeEnv = { MOVERA_ENV?: "development" | "staging" | "production" | undefined; STRIPE_SECRET_KEY?: string | undefined; STRIPE_PUBLISHABLE_KEY?: string | undefined; STRIPE_WEBHOOK_SECRET?: string | undefined };

const keyMode = (key: string, kind: "sk" | "pk"): StripeMode | null => (key.startsWith(`${kind}_test_`) ? "test" : key.startsWith(`${kind}_live_`) ? "live" : null);
/** Fable 2 M9: the secret may be a restricted key (rk_test_ / rk_live_), Stripe's advice for a server. */
const secretMode = (key: string): StripeMode | null => keyMode(key, "sk") ?? (key.startsWith("rk_test_") ? "test" : key.startsWith("rk_live_") ? "live" : null);

/**
 * Fable step 7 G1 (contract.json#cardPayments.webhooks.rotation): a webhook secret setting is one secret, or two
 * (new, old) while Stripe rolls it, comma-separated; EVERY item must be "whsec_" + something. An empty item, a third
 * item or anything else = not usable (never a dead verifier kept in the list).
 */
export const WEBHOOK_SECRETS_MAX = 2;
export function webhookSecretsOk(value: string | undefined): boolean {
  if (!value) return false;
  const items = value.split(",").map((s) => s.trim());
  return items.length >= 1 && items.length <= WEBHOOK_SECRETS_MAX && items.every((s) => s.startsWith("whsec_") && s.length > "whsec_".length);
}

/** contract.json#stripeFees.keys: the server's Stripe mode from its env (MOVERA_ENV missing = production, as env.ts). */
export function stripeKeyStatus(env: StripeEnv): StripeKeyStatus {
  const secret = env.STRIPE_SECRET_KEY ?? "", publishable = env.STRIPE_PUBLISHABLE_KEY ?? "", hook = env.STRIPE_WEBHOOK_SECRET ?? "";
  const off = (reason: StripeOffReason): StripeKeyStatus => ({ mode: "off", reason });
  if (!secret && !publishable && !hook) return off("no_keys");
  if (!secret || !publishable || !hook) return off("keys_incomplete");
  const mode = secretMode(secret);
  if (mode === null || keyMode(publishable, "pk") !== mode) return off("mixed_keys");
  if (!webhookSecretsOk(hook)) return off("bad_webhook_secret");
  // Test keys are refused in production (MOVERA_ENV missing counts as production for that, as env.ts); live keys only
  // with an EXPLICIT MOVERA_ENV=production (Fable 2 M9: a missing MOVERA_ENV never allows live keys).
  if ((env.MOVERA_ENV ?? "production") === "production" && mode === "test") return off("test_keys_in_production");
  if (env.MOVERA_ENV !== "production" && mode === "live") return off("live_keys_outside_production");
  return { mode };
}

/**
 * What this server copy started with (buildApp sets it), for the admin status and the system_health alert of the
 * sweep, which runs in the same process. Unset (a tool, a test without buildApp) = no_keys: no alert.
 */
let serverStatus: StripeKeyStatus = { mode: "off", reason: "no_keys" };
export function setServerStripeStatus(status: StripeKeyStatus): void {
  serverStatus = status;
}
export const serverStripeStatus = (): StripeKeyStatus => serverStatus;
