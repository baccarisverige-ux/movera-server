/**
 * Contract v0.18.196 (contract.json#sentry.allow; Fable round 4 design change 2026-12-02): what reaches Sentry is built
 * from an ALLOWLIST, deny by default. The same rules in the admin panel (this file), the server relay and both apps
 * (Dart port: sentry_allow.dart). The regex scrubber (sentryRules / sentryScrub) is only a second layer on the few
 * strings that are allowed.
 * - exception: the type (an identifier) + stack frames (file, function, line, column, in_app; no variables or source
 *   lines); the message only when it is one of ALLOWED_MESSAGES, else "[message removed]"; mechanism type + handled.
 * - message / logentry: the same rule as an exception message.
 * - breadcrumbs: category, type, level, timestamp; data only for navigation (from / to as route templates) and http
 *   (method, status_code, url as a path template with ids replaced); never message, console arguments or other data.
 * - contexts: os / browser / runtime name + version, device model + family + simulator, app version + build +
 *   in_foreground; every value a short safe token. extra: none. tags: role only. user: { id } only.
 * - transactions and spans: never (tracing is off; the hooks drop them as a backstop).
 */
import { scrubText } from "./sentryScrub.js";

export const ALLOWED_MESSAGES: readonly string[] = [
  "[message removed]",
  "Null check operator used on a null value",
  "Unexpected null value.",
  "Bad state: No element",
  "Bad state: Too many elements",
  "Bad state: Stream has already been listened to.",
  "setState() called after dispose()",
  "Connection closed before full header was received",
  "Connection refused",
  "Connection reset by peer",
  "Connection timed out",
  "Software caused connection abort",
  "Failed host lookup",
  "Failed to fetch",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
  "Network request failed",
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
  "Request timed out",
  // v0.18.201 (contract.json#sentryTest): the admin test event and the five handled network-error kinds.
  "Movera Sentry test",
  "Network error: timeout",
  "Network error: connection",
  "Network error: tls",
  "Network error: server",
  "Network error: other",
  // v0.18.221 (contract.json#sentryTest.netErrors.held): the driver app's count of network errors held while in the
  // background, in three fixed bands.
  "Network errors held in background: 1-9",
  "Network errors held in background: 10-99",
  "Network errors held in background: 100+",
];
export const REMOVED = "[message removed]";
const TYPE = /^[A-Za-z_$][\w$.<>]{0,80}$/;
/** A frame part: starts like an identifier or a path, no spaces (after "async " / "new " and "<anonymous closure>"), no @ or %. */
const FRAME = /^[A-Za-z_$<./\\][\w$<>./\\:-]{0,199}$/;
const CATEGORY = /^[a-z][a-z0-9_.-]{0,40}$/;
const LEVELS = new Set(["fatal", "error", "warning", "log", "info", "debug"]);
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROLES = new Set(["rider", "driver", "admin"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Context values by kind: names from fixed lists; versions start with a digit; models hold a digit; no spaces anywhere else. */
const NAMES = new Set(["iOS", "iPadOS", "Android", "macOS", "Mac OS X", "Windows", "Linux", "Chrome OS", "Chrome", "Chrome Mobile", "Chrome Mobile iOS", "Firefox", "Safari", "Mobile Safari", "Edge", "Opera", "Samsung Internet", "Dart", "Flutter", "node"]);
const FAMILIES = new Set(["iPhone", "iPad", "Android", "Mac", "Desktop", "Pixel", "Samsung", "Huawei", "Xiaomi", "OnePlus"]);
const ARCHS = new Set(["arm64", "arm64e", "arm64-v8a", "armeabi-v7a", "armv7", "x86", "x86_64"]);
const VERSION = /^\d{1,6}(?:\.\d{1,6}){1,3}(?:[+-][\w.]{1,20})?$|^\d{1,6}$/;
const MODEL = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9,_.-]{1,40}$/;
const RELEASE = /^(?:movera-(?:rider|driver|admin)@)?(?:\d{1,6}(?:\.\d{1,6}){1,3}(?:[+-][\w.]{1,20})?|dev|(?=[0-9a-f]*[a-f])[0-9a-f]{7,40})$/;

/** A message is kept only when it is exactly one of the safe fixed texts. */
export const safeMessage = (m: unknown): string => (typeof m === "string" && ALLOWED_MESSAGES.includes(m.trim()) ? m.trim() : REMOVED);
export const safeType = (t: unknown): string => (typeof t === "string" && TYPE.test(t) ? t : "Error");
/** One context / release value by its kind; undefined = dropped. */
export function safeToken(v: unknown, kind: "name" | "version" | "model" | "family" | "arch" | "release" = "release"): string | undefined {
  if (typeof v !== "string") return undefined;
  const ok =
    kind === "name" ? NAMES.has(v)
    : kind === "family" ? FAMILIES.has(v)
    : kind === "arch" ? ARCHS.has(v)
    : kind === "version" ? VERSION.test(v)
    : kind === "model" ? MODEL.test(v)
    : RELEASE.test(v);
  return ok && scrubText(v) === v ? v : undefined;
}
/** "iOS 18.1" = name + version (both checked); used for the relay's os / device lines. */
export function safeNameVersion(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  if (safeToken(v, "model") || safeToken(v, "name")) return v;
  const i = v.lastIndexOf(" ");
  return i > 0 && safeToken(v.slice(0, i), "name") && safeToken(v.slice(i + 1), "version") ? v : undefined;
}
export const frameText = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const cut = v.split("?")[0]!.split("#")[0]!.replace(/<anonymous closure>/g, "<closure>").replace(/^(?:async|new) /, "");
  return FRAME.test(cut) ? cut : "[frame]";
};

/** The only path segments kept in a template (contract.json#sentry.allow.breadcrumbs); every other segment is :x. */
export const ROUTE_WORDS: ReadonlySet<string> = new Set(["account", "admin", "alerts", "api", "arrived", "auth", "autocomplete", "bonus", "calls", "cancel", "car", "cars", "chat", "config", "content", "crashes", "dashboard", "devices", "dispatch", "documents", "driver", "drivers", "earnings", "end", "errors", "events", "finance", "finish", "fleet", "games", "geocode", "growth", "health", "healthz", "help", "history", "home", "invite", "legal", "live", "locations", "login", "map", "me", "menu", "messages", "notifications", "offer", "offers", "offline", "onboarding", "online", "otp", "path", "payments", "payouts", "pickup", "places", "pricing", "privacy", "profile", "promotion", "promotions", "push", "quote", "quotes", "radar", "rating", "refresh", "reports", "reservations", "reverse-geocode", "rider", "riders", "route", "routes", "safety", "search", "sentry", "settings", "share", "sign-in", "sign-out", "signup", "sos", "start", "status", "stream", "support", "team", "telemetry", "terms", "ticket", "tickets", "traces", "trip", "trips", "upgrade", "upgrade-quote", "v1", "vehicles", "wallet", "zone", "zones"]);

/** A path as a template: no scheme, host, query or fragment; a segment not in ROUTE_WORDS = :x. */
export function pathTemplate(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const path = raw.replace(/^[a-z]+:\/\/[^/]+/i, "").split("?")[0]!.split("#")[0]!;
  return path
    .split("/")
    .slice(0, 12)
    .map((s) => (s === "" || ROUTE_WORDS.has(s) ? s : ":x"))
    .join("/");
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
type Kind = "name" | "version" | "model" | "family" | "arch";
const pick = (src: Obj | undefined, keys: Record<string, Kind | "bool">): Obj | undefined => {
  if (!src) return undefined;
  const out: Obj = {};
  for (const [k, kind] of Object.entries(keys)) {
    const v = src[k];
    if (kind === "bool") {
      if (typeof v === "boolean") out[k] = v;
    } else {
      const s = safeToken(v, kind);
      if (s !== undefined) out[k] = s;
    }
  }
  return Object.keys(out).length ? out : undefined;
};

export function allowBreadcrumb(raw: unknown): Obj | null {
  const c = obj(raw);
  if (!c) return null;
  const out: Obj = {};
  if (typeof c["category"] === "string" && CATEGORY.test(c["category"])) out["category"] = c["category"];
  if (typeof c["type"] === "string" && CATEGORY.test(c["type"])) out["type"] = c["type"];
  if (typeof c["level"] === "string" && LEVELS.has(c["level"])) out["level"] = c["level"];
  if (typeof c["timestamp"] === "number") out["timestamp"] = c["timestamp"];
  const data = obj(c["data"]);
  const cat = String(out["category"] ?? out["type"] ?? "");
  if (data && cat === "navigation") {
    const d: Obj = {};
    for (const k of ["from", "to"]) {
      const t = pathTemplate(data[k]);
      if (t !== undefined) d[k] = t;
    }
    if (Object.keys(d).length) out["data"] = d;
  } else if (data && (cat === "http" || cat === "fetch" || cat === "xhr")) {
    const d: Obj = {};
    const method = typeof data["method"] === "string" ? data["method"].toUpperCase() : "";
    if (METHODS.has(method)) d["method"] = method;
    if (Number.isInteger(data["status_code"])) d["status_code"] = data["status_code"];
    const t = pathTemplate(data["url"]);
    if (t !== undefined) d["url"] = t;
    if (Object.keys(d).length) out["data"] = d;
  }
  return out;
}

function allowFrames(raw: unknown): Obj[] {
  const frames = Array.isArray(raw) ? raw.slice(-60) : [];
  return frames.map((f) => {
    const o = obj(f) ?? {};
    const out: Obj = {};
    for (const k of ["filename", "abs_path", "function", "module", "package"]) {
      const v = frameText(o[k]);
      if (v !== undefined) out[k] = v;
    }
    for (const k of ["lineno", "colno"]) if (Number.isInteger(o[k])) out[k] = o[k];
    if (typeof o["in_app"] === "boolean") out["in_app"] = o["in_app"];
    return out;
  });
}

/** The event Sentry receives, rebuilt from the allowlist (beforeSend). Returns a new object; nothing else is copied. */
export function allowEvent(raw: Obj, role: string, userId?: string | null): Obj {
  const out: Obj = {};
  for (const k of ["event_id", "timestamp", "platform", "level", "environment", "sdk", "debug_meta", "type"]) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  for (const k of ["release", "dist"]) if (safeToken(raw[k]) !== undefined) out[k] = raw[k];
  if (out["type"] === "transaction") return {};
  const values = obj(raw["exception"])?.["values"];
  if (Array.isArray(values)) {
    out["exception"] = {
      values: values.slice(0, 10).map((v) => {
        const e = obj(v) ?? {};
        const mech = obj(e["mechanism"]);
        return {
          type: safeType(e["type"]),
          value: safeMessage(e["value"]),
          ...(mech ? { mechanism: { type: safeType(mech["type"]), ...(typeof mech["handled"] === "boolean" ? { handled: mech["handled"] } : {}) } } : {}),
          ...(obj(e["stacktrace"]) ? { stacktrace: { frames: allowFrames(obj(e["stacktrace"])!["frames"]) } } : {}),
        };
      }),
    };
  }
  if (raw["message"] !== undefined || raw["logentry"] !== undefined) {
    const m = typeof raw["message"] === "string" ? raw["message"] : obj(raw["logentry"])?.["message"];
    out["message"] = safeMessage(m);
  }
  if (Array.isArray(raw["breadcrumbs"])) out["breadcrumbs"] = raw["breadcrumbs"].slice(-50).map(allowBreadcrumb).filter((c) => c !== null);
  const ctx = obj(raw["contexts"]);
  const contexts: Obj = {};
  const os = pick(obj(ctx?.["os"]), { name: "name", version: "version", build: "model" });
  const browser = pick(obj(ctx?.["browser"]), { name: "name", version: "version" });
  const runtime = pick(obj(ctx?.["runtime"]), { name: "name", version: "version" });
  const device = pick(obj(ctx?.["device"]), { model: "model", family: "family", simulator: "bool", arch: "arch" });
  const app = pick(obj(ctx?.["app"]), { app_version: "version", app_build: "version", in_foreground: "bool" });
  for (const [k, v] of Object.entries({ os, browser, runtime, device, app })) if (v) contexts[k] = v;
  if (Object.keys(contexts).length) out["contexts"] = contexts;
  if (ROLES.has(role)) out["tags"] = { role };
  const id = userId === undefined ? obj(raw["user"])?.["id"] : userId;
  if (typeof id === "string" && ID.test(id)) out["user"] = { id };
  return out;
}
