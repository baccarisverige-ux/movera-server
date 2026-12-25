import { CAR_SVG } from "./shareArt.js";

/**
 * The map frame of the shared trip page (contract.json#shareTrip.ridePage.map). The page puts it in a sandbox without
 * allow-same-origin, so the map company's script can read nothing of the page around it, and this address holds no link:
 * proven in a real browser before it was built (the secret link never reaches the map company). It holds no trip data: the
 * page hands it what to draw, already moved and cut by the server. It asks the company for nothing before that.
 */
export const MAP_FRAME_CSP = (nonce: string): string =>
  `default-src 'none'; script-src 'nonce-${nonce}' 'strict-dynamic' https:; style-src 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: https://*.googleapis.com https://*.gstatic.com https://*.google.com; ` +
  "connect-src https://*.googleapis.com https://*.gstatic.com https://*.google.com data: blob:; font-src https://fonts.gstatic.com; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const STYLE =
  "html,body,#m{height:100%;margin:0;background:#F3F5F8}.p{position:absolute;transform:translate(-50%,-50%)}.p svg{display:block}" +
  ".pin{width:36px;height:36px;border-radius:50%;background:#2F4FD626;display:flex;align-items:center;justify-content:center}.pin b{width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#2F4FD6}.end b{background:#fff;box-shadow:0 1px 3px #1b1c2033}.end i{width:12px;height:12px;border-radius:4px;background:#2D6CDF;box-shadow:inset 0 0 0 4px #2D6CDF,inset 0 0 0 8px #fff}" +
  ".car{width:46px;height:46px;border-radius:50%;background:#2D6CDF1f;display:flex;align-items:center;justify-content:center}.car b{width:33px;height:33px;border-radius:50%;background:#fff;box-shadow:0 2px 6px #1b1c2038;display:flex;align-items:center;justify-content:center}.car svg{width:25px}.stop{background:#F0883E4d}" +
  "@keyframes pulse{50%{box-shadow:0 0 0 7px #2D6CDF14}}@media (prefers-reduced-motion:no-preference){.car:not(.stop){animation:pulse 1.6s ease-in-out infinite}}";

const PERSON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="#fff"><circle cx="12" cy="8" r="4.500"/><path d="M3.500 21c0-5 4-7.500 8.500-7.500s8.500 2.500 8.500 7.500z"/></svg>';

/** A calm light map: no shops, no transit, soft roads (the film's colours). */
const LIGHT = [
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "poi.park", elementType: "geometry", stylers: [{ visibility: "on" }, { color: "#dcefdc" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { elementType: "geometry", stylers: [{ color: "#f7f8fa" }] },
  { elementType: "labels.icon", stylers: [{ visibility: "off" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#5b6474" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#ffffff" }] },
  { featureType: "road", elementType: "geometry", stylers: [{ color: "#d9dde4" }] },
  { featureType: "road.arterial", elementType: "geometry", stylers: [{ color: "#cfd4dd" }] },
  { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#bfc6d2" }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#bfe3f7" }] },
];

/** __KEY__ is this server's browser key (letters, digits, - and _ only: env.ts). */
const SCRIPT = `(function(){
var last=null,map=null,asked=false,lines=[],marks={},fitted="",moved=false;
function decode(s){var o=[],i=0,a=0,g=0;function n(){var r=0,h=0,c;do{c=s.charCodeAt(i++)-63;r|=(c&31)<<h;h+=5}while(c>=32);return r&1?~(r>>1):r>>1}while(i<s.length){a+=n();g+=n();o.push({lat:a/1e5,lng:g/1e5})}return o}
/* A refused key: the plain light area, never the map company's own error box. */
window.gm_authFailure=function(){map=null;last=null;lines=[];marks={};document.getElementById("m").remove()};
function load(lang){asked=true;window.moveraMap=start;var s=document.createElement("script");s.async=true;s.src="https://maps.googleapis.com/maps/api/js?key=__KEY__&v=quarterly&loading=async&auth_referrer_policy=origin&callback=moveraMap&language="+encodeURIComponent(lang);document.head.appendChild(s)}
function start(){map=new google.maps.Map(document.getElementById("m"),{center:{lat:0,lng:0},zoom:14,disableDefaultUI:true,clickableIcons:false,gestureHandling:"greedy",backgroundColor:"#F3F5F8",styles:__LIGHT__});map.addListener("dragstart",function(){moved=true});draw()}
function mark(name,at,cls,html){var m=marks[name];if(!at){if(m){m.setMap(null);delete marks[name]}return}
if(!m){m=new google.maps.OverlayView();m.onAdd=function(){this.el=document.createElement("div");this.getPanes().overlayMouseTarget.appendChild(this.el);this.dress()};m.dress=function(){if(this.el&&this.el.className!==this.cls){this.el.className=this.cls;this.el.innerHTML=this.html}};m.draw=function(){var q=this.getProjection().fromLatLngToDivPixel(new google.maps.LatLng(this.at));if(q){this.el.style.left=q.x+"px";this.el.style.top=q.y+"px"}};m.onRemove=function(){this.el.remove();this.el=null};marks[name]=m;m.at=at;m.cls=cls;m.html=html;m.setMap(map);return}
m.at=at;m.cls=cls;m.html=html;m.dress();if(m.el)m.draw()}
function split(line,at){if(!at)return 0;var k=Math.cos(at.lat*Math.PI/180),best=1/0,where=null;for(var i=1;i<line.length;i++){var a=line[i-1],b=line[i],x=(b.lng-a.lng)*k,y=b.lat-a.lat,l=x*x+y*y,t=l?Math.max(0,Math.min(1,((at.lng-a.lng)*k*x+(at.lat-a.lat)*y)/l)):0,p={lat:a.lat+y*t,lng:a.lng+(b.lng-a.lng)*t},dx=(at.lng-p.lng)*k,dy=at.lat-p.lat,q=dx*dx+dy*dy;if(q<best){best=q;where={i:i,p:p}}}return where}
function draw(){if(!map||!last||!document.getElementById("m"))return;var m=last,at=m.position,line=m.route?decode(m.route):[];lines.forEach(function(l){l.setMap(null)});lines=[];
function add(path,color,w,z){if(path.length>1)lines.push(new google.maps.Polyline({map:map,path:path,strokeColor:color,strokeOpacity:1,strokeWeight:w,zIndex:z,clickable:false}))}
if(line.length>1){var s=split(line,at);if(s){var done=line.slice(0,s.i).concat([s.p]),rest=[s.p].concat(line.slice(s.i));add(rest,m.stopped?"#DDE2E8":"#B9E0BB",6,1);add(done,"#1C2A20",8,2);add(done,"#55B25A",5,3)}else add(line,m.stopped?"#DDE2E8":"#B9E0BB",6,1)}
mark("pickup",m.pickup,"p pin",'<b>__PERSON__</b>');mark("dropoff",m.dropoff,"p pin end","<b><i></i></b>");mark("car",at,"p car"+(m.stopped?" stop":""),'<b>__CAR__</b>');
var all=line.slice();[m.pickup,m.dropoff,at].forEach(function(p){if(p)all.push(p)});if(!all.length)return;var key=m.route||(all.length===1?JSON.stringify(all[0]):"x");if(moved||key===fitted)return;fitted=key;
if(all.length===1){map.setCenter(all[0]);map.setZoom(15);return}var b=new google.maps.LatLngBounds();all.forEach(function(p){b.extend(p)});map.fitBounds(b,{top:62,bottom:52,left:34,right:34})}
addEventListener("message",function(e){if(e.source!==parent||e.origin!==location.origin||!e.data||e.data.movera!=="map")return;last=e.data.map;var any=last.position||last.pickup||last.dropoff||last.route;if(!asked&&any)load(e.data.lang);draw()});
parent.postMessage("movera-map-ready",location.origin)})()`
  .replace("__LIGHT__", JSON.stringify(LIGHT))
  .replace("__PERSON__", PERSON)
  .replace("__CAR__", CAR_SVG);

export function renderMapFrame(key: string, nonce: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">` +
    `<title>Movera</title><style>${STYLE}</style></head><body><div id="m"></div><script nonce="${nonce}">${SCRIPT.replace("__KEY__", key)}</script></body></html>`
  );
}
