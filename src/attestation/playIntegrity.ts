import { GoogleSignInError, type FetchLike } from "../push/fcm.js";

/** What a checker says. `why` is a short word for the log: never a token, a key id or a person. */
export type ProofOutcome = { ok: true } | { ok: false; why: string };

/**
 * Android: a Google Play Integrity token (classic request, nonce = the value our server expects), decoded by Google with
 * our service account. Moved here from draft #303 (src/auth/deviceCheck.ts), so both jobs use one checker.
 */

/** The decoded verdict as Google gives it (tokenPayloadExternal), only the parts read here. */
export type IntegrityPayload = {
  requestDetails?: { requestPackageName?: string; nonce?: string; timestampMillis?: string | number };
  appIntegrity?: { appRecognitionVerdict?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
};

const unpad = (value: string) => value.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** Every condition must hold: our package, our signed value (`binding`), fresh, an app Google knows, a real phone. */
export function judgeIntegrity(payload: IntegrityPayload, packages: readonly string[], binding: Buffer, now: Date, maxAgeSeconds: number): ProofOutcome {
  const req = payload.requestDetails ?? {};
  if (typeof req.requestPackageName !== "string" || !packages.includes(req.requestPackageName)) return { ok: false, why: "package" };
  if (typeof req.nonce !== "string" || unpad(req.nonce) !== binding.toString("base64url")) return { ok: false, why: "nonce" };
  const at = Number(req.timestampMillis);
  if (!Number.isFinite(at) || now.getTime() - at > maxAgeSeconds * 1000 || at - now.getTime() > 60_000) return { ok: false, why: "age" };
  if (payload.appIntegrity?.appRecognitionVerdict !== "PLAY_RECOGNIZED") return { ok: false, why: "app_verdict" };
  if (!(payload.deviceIntegrity?.deviceRecognitionVerdict ?? []).includes("MEETS_DEVICE_INTEGRITY")) return { ok: false, why: "device_verdict" };
  return { ok: true };
}

export const PLAY_INTEGRITY_SCOPE = "https://www.googleapis.com/auth/playintegrity";

type Tokens = { get(): Promise<string>; invalidate?(): void };

/**
 * The access token, or why there is none. Google refuses our key, or it cannot sign = google_auth: asking again does not
 * help. No network, a 5xx, or no answer before the signal = Google's own trouble.
 */
async function signIn(tokens: Tokens, signal: AbortSignal | undefined): Promise<{ access: string } | { ok: false; why: string }> {
  try {
    const late = new Promise<never>((_done, fail) => signal?.addEventListener("abort", () => fail(new Error("too late")), { once: true }));
    return { access: await Promise.race([tokens.get(), late]) };
  } catch (error) {
    const status = error instanceof GoogleSignInError ? error.status : 0;
    if (status === 429) return { ok: false, why: "google_429" };
    return { ok: false, why: status === "key" || (status >= 400 && status < 500) ? "google_auth" : "google_5xx" };
  }
}

export type PlayIntegrityVerifier = { verify(input: { token: string; binding: Buffer; signal?: AbortSignal | undefined }): Promise<ProofOutcome> };

export function playIntegrityVerifier(options: { tokens: Tokens; packages: readonly string[]; fetchFn: FetchLike; maxAgeSeconds: number; clock?: () => Date }): PlayIntegrityVerifier {
  return {
    async verify({ token, binding, signal }) {
      if (token.length > 16384) return { ok: false, why: "shape" };
      // The token says which package asked; Google decodes it under that package name. Ask under each allowed one only
      // if needed: the first allowed package whose decode works and passes decides.
      // The access token is kept until a minute before it expires (GoogleAccessTokens); one Google refuses
      // earlier (revoked, clock skew) is dropped and asked for again ONCE per check.
      let signedIn = await signIn(options.tokens, signal);
      if (!("access" in signedIn)) return signedIn;
      let { access } = signedIn;
      let renewed = false;
      let refused = false;
      const decode = (pkg: string) =>
        options.fetchFn(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(pkg)}:decodeIntegrityToken`, {
          method: "POST",
          headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
          body: JSON.stringify({ integrity_token: token }),
          ...(signal ? { signal } : {}),
        });
      for (const pkg of options.packages) {
        let res = await decode(pkg);
        if (res.status === 401 && !renewed && options.tokens.invalidate) {
          renewed = true;
          await res.text();
          options.tokens.invalidate();
          signedIn = await signIn(options.tokens, signal);
          if (!("access" in signedIn)) return signedIn;
          ({ access } = signedIn);
          res = await decode(pkg);
        }
        const text = await res.text();
        // Google's own trouble is told apart from a token it refuses (log + breaker).
        if (res.status === 429) return { ok: false, why: "google_429" };
        if (res.status >= 500) return { ok: false, why: "google_5xx" };
        // One package may not be linked to our project yet (the change of the app id): the next one is still asked.
        if (res.status === 401 || res.status === 403) refused = true;
        if (res.status !== 200) continue;
        const payload = (JSON.parse(text) as { tokenPayloadExternal?: IntegrityPayload }).tokenPayloadExternal ?? {};
        return judgeIntegrity(payload, options.packages, binding, options.clock?.() ?? new Date(), options.maxAgeSeconds);
      }
      return { ok: false, why: refused ? "google_auth" : "decode" };
    },
  };
}
