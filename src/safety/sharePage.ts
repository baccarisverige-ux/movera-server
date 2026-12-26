import { countryLanguage, isLang, type Lang } from "../notifications/noticeLanguage.js";
import { CAR_SVG, CITY_SVG, INFO_SVG, PIN_SVG, TARGET_SVG } from "./shareArt.js";
import { clockTime, SHARE, type PublicShare, type PublicShareRoute, type PublicStopped, type Step } from "./tripShare.js";

/**
 * Contract v0.18.116 §94 (contract.json#shareTrip.routes.publicPage and ridePage): the page behind a shared trip link, in
 * the look of the app's ride page (the approved film share-trip-page-6, share-trip-stopped-1), rendered by the server from
 * the same allow-list as the JSON. Everything the page says is in the HTML: without script it is complete and reloads
 * itself; the one script (by nonce, SCRIPT below) only renews it without a flash and hands the map frame its places. No
 * Open Graph / preview tags and a fixed title, so a messaging app's link preview never carries trip data. Every value is
 * escaped: the plate and the car model are typed by drivers. Every word is in contract.json#shareTrip.texts.
 */

export type SharePage =
  | { kind: "live"; view: PublicShare | PublicShareRoute; step: Step; done: number | null; timeZone: string }
  | { kind: "stopped"; view: PublicStopped; timeZone: string }
  | { kind: "searching"; refreshSeconds: number }
  | { kind: "ended" }
  | { kind: "not_found" }
  | { kind: "too_many" };

/** contract.json#shareTrip.language: the viewer's Accept-Language (first of sv / fr / en), else the zone's country, else en. */
export function pageLanguage(acceptLanguage: string | undefined, country: string | null): Lang {
  for (const part of (acceptLanguage ?? "").split(",")) {
    const two = part.split(";")[0]!.trim().slice(0, 2).toLowerCase();
    if (isLang(two)) return two;
  }
  return countryLanguage(country) ?? "en";
}

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE =
  "*{box-sizing:border-box}html{height:100%;-webkit-text-size-adjust:100%}body{margin:0;min-height:100%;font:15px/1.3 Inter,-apple-system,system-ui,Segoe UI,Roboto,sans-serif;background:#fff;color:#1B1C20}" +
  "main{position:relative;display:flex;flex-direction:column;max-width:480px;min-height:100vh;min-height:100dvh;margin:0 auto}" +
  ".map{position:relative;flex:1 0 38vh;min-height:220px;background:#F3F5F8;overflow:hidden}.map iframe{position:absolute;inset:0;width:100%;height:100%;border:0}" +
  ".pill{position:absolute;z-index:2;display:flex;align-items:center;background:#fff;border-radius:20px;box-shadow:0 3px 10px #1b1c201a}" +
  ".logo{left:14px;top:14px;height:34px;padding:0 13px 0 11px;gap:6px;font-size:15px;font-weight:500}" +
  ".note{right:14px;top:18px;min-height:26px;max-width:calc(100% - 148px);padding:4px 11px 4px 8px;gap:5px;font-size:12px;line-height:1.2;color:#3E4550}.note svg{flex:none}" +
  ".go{position:absolute;z-index:2;right:14px;bottom:42px;width:44px;height:44px;border-radius:22px;background:#fff;box-shadow:0 3px 10px #1b1c2022;display:flex;align-items:center;justify-content:center}" +
  ".sheet{position:relative;z-index:3;margin-top:-26px;padding:9px 20px calc(20px + env(safe-area-inset-bottom));border-radius:26px 26px 0 0;background:linear-gradient(#EFF6FF,#fff 140px);box-shadow:0 -2px 10px #1b1c2014}" +
  ".sheet:before{content:'';display:block;width:36px;height:4px;margin:0 auto 17px;border-radius:2px;background:#D3D6DE}" +
  "h1{margin:0;font-size:22px;line-height:27px;font-weight:700;letter-spacing:-.6px;overflow-wrap:anywhere}.sub{margin:3px 0 0;min-height:19px;font-size:15px;line-height:19px;color:#5D626C;overflow-wrap:anywhere}.sub b{font-weight:500;color:#1B1C20}" +
  ".steps{display:flex;gap:4px;margin:13px 0 0;padding:0;list-style:none}.steps li{flex:1 1 0;min-width:0;font-size:12px;line-height:15px;text-align:center;color:#98A1AE;-webkit-hyphens:auto;hyphens:auto;overflow-wrap:break-word}.steps span{display:block;margin:0 -5px}" +
  ".steps i{display:block;height:4px;margin-bottom:6px;border-radius:2px;background:#E3E5EA;overflow:hidden}.steps i:before{content:'';display:block;height:4px;width:var(--w);border-radius:2px;background:#55ABFF}" +
  ".steps .done{color:#161A22}.steps .now{color:#1668D6;font-weight:700}.steps .off{color:#C2410C;font-weight:700}.steps .off i:before{background:#F0883E}" +
  ".card{margin-top:18px;border-radius:20px;background:#fff;box-shadow:0 0 0 1px #F0F1F4,0 4px 12px #1b1c2014;overflow:hidden}" +
  ".town{position:relative;height:100px;background:linear-gradient(#EEF4FE,#FBFCFF);overflow:hidden}.roll{position:absolute;left:0;bottom:0;display:flex;width:200%;height:108px}.roll svg{flex:none;width:50%;height:108px}" +
  ".car{position:absolute;left:50%;bottom:3px;width:78px;margin-left:-39px}.car svg{display:block;width:100%}" +
  ".row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:9px 12px 12px;padding:5px 6px 5px 14px;border-radius:12px;background:#EAF2FE;font-size:14.5px}.row span{min-width:0;overflow-wrap:anywhere}" +
  ".plate{flex:none;max-width:55%;padding:3px 12px;border:1.5px solid #1B1C20;border-radius:8px;background:#fff;font-size:16px;font-weight:700;letter-spacing:1.3px;overflow-wrap:anywhere}" +
  ".small{margin:17px 2px 0;font-size:11.5px;line-height:16px;color:#737984}.only{padding-bottom:40px}" +
  "@keyframes roll{to{transform:translateX(-50%)}}@keyframes hop{50%{transform:translateY(-2px) rotate(1deg)}}" +
  "@media (prefers-reduced-motion:no-preference){.moves .roll{animation:roll 14s linear infinite}.moves .car{animation:hop .7s ease-in-out infinite}}";

/**
 * The page's own script. It asks for this same page every data-every seconds (never while the page is hidden), changes only
 * the parts that are new, and loads the page anew when its kind changes (ended, stopped, a new car). A read that fails
 * leaves the page as it is. The map frame is walled off (sandbox without allow-same-origin): it is handed the shown places
 * by message and can read nothing here.
 */
const SCRIPT =
  "(function(){var d=document,b=d.body,every=+b.dataset.every*1000,f=null,ready=false,due=0;" +
  "function map(){return b.dataset.map}" +
  "function tell(){if(f&&ready)f.contentWindow.postMessage({movera:'map',lang:d.documentElement.lang,map:JSON.parse(map())},'*')}" +
  "function frame(){if(f||!map())return;f=d.createElement('iframe');f.setAttribute('sandbox','allow-scripts allow-popups allow-popups-to-escape-sandbox');f.setAttribute('referrerpolicy','no-referrer');f.setAttribute('aria-hidden','true');f.tabIndex=-1;f.src='/share-map';d.querySelector('.map').prepend(f)}" +
  "addEventListener('message',function(e){if(f&&e.source===f.contentWindow&&e.data==='movera-map-ready'){ready=true;tell()}});" +
  "function ask(){due=Date.now()+every;if(d.hidden)return;fetch(location.href,{cache:'no-store',credentials:'omit'}).then(function(r){if(r.status!==200&&r.status!==410&&r.status!==404)return;return r.text().then(function(t){" +
  "var n=new DOMParser().parseFromString(t,'text/html');if(!n.body.dataset.kind||n.body.dataset.kind!==b.dataset.kind){location.reload();return}" +
  "n.querySelectorAll('[data-part]').forEach(function(p){var o=d.querySelector('[data-part=\"'+p.dataset.part+'\"]');if(o&&o.outerHTML!==p.outerHTML)o.replaceWith(d.importNode(p,true))});" +
  "if(n.body.dataset.map!==map()){if(n.body.dataset.map)b.dataset.map=n.body.dataset.map;frame();tell()}})}).catch(function(){})}" +
  "frame();due=Date.now()+every;setInterval(function(){if(!d.hidden&&Date.now()>=due)ask()},1000)})()";

const STEPS: ReadonlyArray<[Step, string]> = [["on_the_way", "stepOnTheWay"], ["at_pickup", "stepAtPickup"], ["on_trip", "stepOnTrip"], ["arriving", "stepArriving"]];
/** The running step's bar where the page has no honest number for it (the film's own share). */
const RUNNING = 0.37;

export function renderSharePage(lang: Lang, page: SharePage, o: { nonce: string | null; map: boolean }): string {
  const t = SHARE.texts[lang];
  const e = escapeHtml;
  const say = (key: string, values: Record<string, string> = {}) => e(Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, value), t[key] ?? ""));

  /** The four steps; `now` = the running one, `off` = the ride stopped in it. */
  const steps = (now: Step, share: number, off = false) => {
    const at = STEPS.findIndex(([step]) => step === now);
    return `<ol class="steps" data-part="steps">${STEPS.map(([, key], i) => {
      const width = i < at ? 100 : i === at ? Math.round(Math.max(0.08, share) * 100) : 0;
      return `<li class="${i < at ? "done" : i > at ? "" : off ? "off" : "now"}"${i === at ? ' aria-current="step"' : ""}><i style="--w:${width}%"></i><span>${say(i === at && off ? "stepStopped" : key)}</span></li>`;
    }).join("")}</ol>`;
  };
  const card = (car: PublicShare["car"], moves: boolean) => {
    const model = [car.make, car.model].filter((part) => part !== "").join(" ");
    return (
      `<section class="card${moves ? " moves" : ""}" data-part="car"><div class="town"><div class="roll">${CITY_SVG}${CITY_SVG}</div><div class="car">${CAR_SVG}</div></div>` +
      `<div class="row"><span>${e([model, car.color].filter((part) => part !== "").join(" · "))}</span>${car.plate === "" ? "" : `<b class="plate">${e(car.plate)}</b>`}</div></section>`
    );
  };
  const sheet = (title: string, sub: string, rest: string) => `<div class="sheet"><div data-part="title"><h1>${title}</h1><p class="sub">${sub}</p></div>${rest}</div>`;
  const small = (at: string, zone: string, key: string) => `<p class="small" data-part="small">${say("updated", { time: clockTime(new Date(at), zone) })}. ${say(key)}</p>`;
  const top = (position: PublicShare["position"], button: boolean, street = false) => {
    const link = position ? SHARE.public.positionLink.replace("{lat}", String(position.lat)).replace("{lng}", String(position.lng)) : "";
    return (
      `<div class="map"><div class="pill logo">${PIN_SVG}Movera</div>` +
      // Hidden by rule (before the rider is in, a queued trip) or no fresh spot: no sentence about a place and no button.
      // Nor beside the stop's real street address (contract.json#shareTrip.ridePage.stopAddress).
      `<div data-part="note">${position && !street ? `<div class="pill note">${INFO_SVG}<span>${say("notExact")}</span></div>` : ""}</div>` +
      `<div data-part="go">${position && button ? `<a class="go" rel="noopener noreferrer" target="_blank" aria-label="${say("openInMaps")}" title="${say("openInMaps")}" href="${e(link)}">${TARGET_SVG}</a>` : ""}</div></div>`
    );
  };

  let body: string;
  let places: object | null = null;
  if (page.kind === "live") {
    const v = page.view;
    const title = say(v.phase === SHARE.public.queuedPhase ? "queued" : page.step === "on_the_way" ? "toPickup" : page.step === "at_pickup" ? "titleAtPickup" : page.step === "arriving" ? "titleArriving" : "titleOnTrip");
    const sub = v.eta ? `${say("arriving", { min: String(v.eta.minutes) })} · ${say("around", { time: v.eta.arriveAround })}` : page.step === "at_pickup" ? say("subAtPickup") : "";
    const routed = "route" in v;
    places = { route: routed ? v.route : null, pickup: routed ? v.pickup : null, dropoff: routed ? v.dropoff : null, position: v.position, stopped: false };
    body =
      top(v.position, true) +
      sheet(title, sub, steps(page.step, page.step === "on_trip" && page.done !== null ? page.done : RUNNING) + card(v.car, page.step !== "at_pickup") + small(v.updatedAt, page.timeZone, routed ? "endsWhenOver" : "privacy"));
  } else if (page.kind === "stopped") {
    const v = page.view;
    const clock = e(clockTime(new Date(v.stoppedAt), page.timeZone));
    const known = v.address !== null || v.position !== null;
    places = { route: v.route, pickup: v.pickup, dropoff: v.dropoff, position: v.position, stopped: true };
    body =
      top(v.position, false, v.address !== null) +
      sheet(say(known ? "stoppedTitle" : "stoppedNoPlace"), v.address !== null ? `<b>${e(v.address)}</b> · ${clock}` : known ? `${say("stoppedNoPlace")} · ${clock}` : clock, steps("on_trip", RUNNING, true) + card(v.car, false) + small(v.updatedAt, page.timeZone, "endsSoon"));
  } else {
    const key = page.kind === "searching" ? "searching" : page.kind === "ended" ? "ended" : page.kind === "not_found" ? "notFound" : "tooMany";
    body = `<div class="map"><div class="pill logo">${PIN_SVG}Movera</div></div><div class="sheet only"><h1>${say(key)}</h1></div>`;
  }
  const seconds = page.kind === "live" || page.kind === "stopped" ? page.view.refreshSeconds : page.kind === "searching" ? page.refreshSeconds : null;
  const data = seconds === null ? "" : ` data-kind="${page.kind}" data-every="${seconds}"${o.map && places !== null ? ` data-map="${e(JSON.stringify(places))}"` : ""}`;
  return (
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
    `<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">` +
    (seconds !== null ? `<noscript><meta http-equiv="refresh" content="${seconds}"></noscript>` : "") +
    `<title>Movera · ${say("title")}</title><style>${STYLE}</style></head><body${data}><main>${body}</main>` +
    (seconds !== null && o.nonce !== null ? `<script nonce="${o.nonce}">${SCRIPT}</script>` : "") +
    "</body></html>"
  );
}
