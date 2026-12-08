// Tiny server: serves public/ and a /api/vehicles endpoint that merges
// TransLink's GTFS-Realtime vehicle positions + trip updates into GeoJSON.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, extname, normalize } from "node:path";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;
const PORT = Number(process.env.PORT ?? 5173);
const KEY = process.env.TRANSLINK_API_KEY;
const CACHE_MS = 15_000;
const root = new URL(".", import.meta.url).pathname;
const pub = join(root, "public");

if (!KEY) { console.error("Missing TRANSLINK_API_KEY (put it in .env)"); process.exit(1); }
const lookupPath = join(root, "data", "lookup.json");
if (!existsSync(lookupPath)) { console.error("Run `npm run build-static` first."); process.exit(1); }
const lookup = JSON.parse(readFileSync(lookupPath, "utf8"));
const shapes = JSON.parse(readFileSync(join(root, "data", "shapes.json"), "utf8"));

// Direction (degrees clockwise from north) of the trip's route line where the bus is,
// found by snapping the bus to the nearest segment of its shape.
function bearingOnShape(shapeId, lon, lat) {
  const pts = shapes[shapeId];
  if (!pts || pts.length < 2) return null;
  const k = Math.cos((lat * Math.PI) / 180); // squash longitude so distances are roughly metric
  let best = Infinity, bearing = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0] * k, ay = pts[i][1], bx = pts[i + 1][0] * k, by = pts[i + 1][1];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (!len2) continue;
    const t = Math.max(0, Math.min(1, ((lon * k - ax) * dx + (lat - ay) * dy) / len2));
    const px = ax + t * dx - lon * k, py = ay + t * dy - lat, d = px * px + py * py;
    if (d < best) { best = d; bearing = (Math.atan2(dx, dy) * 180) / Math.PI; }
  }
  return bearing == null ? null : Math.round((bearing + 360) % 360);
}

// TransLink's gateway rejects default script user-agents with a 403.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
async function getFeed(name) {
  const res = await fetch(`https://gtfsapi.translink.ca/v3/${name}?apikey=${KEY}`, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
}

let cache = { at: 0, body: null };
async function vehicles() {
  if (cache.body && Date.now() - cache.at < CACHE_MS) return cache.body;
  const [pos, upd] = await Promise.all([getFeed("gtfsposition"), getFeed("gtfsrealtime")]);

  const delayByTrip = {};
  for (const e of upd.entity) {
    const stu = e.tripUpdate?.stopTimeUpdate?.[0];
    const d = stu?.arrival?.delay ?? stu?.departure?.delay;
    if (e.tripUpdate?.trip?.tripId && d != null) delayByTrip[e.tripUpdate.trip.tripId] = d;
  }

  const now = Number(pos.header.timestamp);
  const features = [];
  for (const e of pos.entity) {
    const v = e.vehicle;
    if (!v?.position) continue;
    const tripId = v.trip?.tripId;
    const [routeId, headsign, shapeId] = lookup.trips[tripId] ?? [v.trip?.routeId, ""];
    const route = lookup.routes[routeId];
    const delay = delayByTrip[tripId];
    features.push({
      type: "Feature",
      properties: {
        route: route?.name ?? "?",
        // "99 UBC B-Line" → "UBC B-Line", but keep e.g. "562 Walnut Grove" on interlined route 509.
        headsign: headsign.split(" ")[0].replace(/^0+/, "") === route?.name ? headsign.replace(/^\S+\s+/, "") : headsign,
        vehicle: v.vehicle?.label ?? v.vehicle?.id ?? "",
        nextStop: lookup.stops[v.stopId] ?? "",
        delayMin: delay == null ? null : Math.round(delay / 60),
        ageSec: v.timestamp ? now - Number(v.timestamp) : null,
        bearing: bearingOnShape(shapeId, v.position.longitude, v.position.latitude),
      },
      geometry: { type: "Point", coordinates: [v.position.longitude, v.position.latitude] },
    });
  }
  cache = { at: Date.now(), body: JSON.stringify({ type: "FeatureCollection", updated: now, features }) };
  return cache.body;
}

// Active alerts for SkyTrain / SeaBus / WCE (the only realtime info TransLink gives for them).
let alertCache = { at: 0, body: null };
async function railAlerts() {
  if (alertCache.body && Date.now() - alertCache.at < 60_000) return alertCache.body;
  const feed = await getFeed("gtfsalerts");
  const { Effect, Cause } = GtfsRealtimeBindings.transit_realtime.Alert;
  const nowSec = Date.now() / 1000;
  const text = (t) => t?.translation?.[0]?.text?.trim() ?? "";
  const alerts = [];
  for (const e of feed.entity) {
    const a = e.alert;
    const active = !a.activePeriod?.length || a.activePeriod.some((p) => (!Number(p.start) || Number(p.start) <= nowSec) && (!Number(p.end) || nowSec <= Number(p.end)));
    const routeIds = [...new Set((a.informedEntity ?? []).map((i) => i.routeId).filter((id) => [1, 2, 4].includes(lookup.routes[id]?.type)))];
    if (!active || !routeIds.length) continue;
    alerts.push({ routeIds, effect: Effect[a.effect] ?? "UNKNOWN_EFFECT", cause: Cause[a.cause] ?? "UNKNOWN_CAUSE", header: text(a.headerText) });
  }
  alertCache = { at: Date.now(), body: JSON.stringify(alerts) };
  return alertCache.body;
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".geojson": "application/geo+json" };

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/api/vehicles") {
      res.writeHead(200, { "Content-Type": "application/geo+json", "Cache-Control": "no-store" });
      return res.end(await vehicles());
    }
    if (url.pathname === "/api/alerts") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(await railAlerts());
    }
    const file = normalize(join(pub, url.pathname === "/" ? "index.html" : url.pathname));
    if (!file.startsWith(pub)) { res.writeHead(403); return res.end(); }
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch (err) {
    const notFound = err.code === "ENOENT";
    if (!notFound) console.error(err.message);
    res.writeHead(notFound ? 404 : 502); res.end(notFound ? "Not found" : "Upstream error");
  }
}).listen(PORT, () => console.log(`TransLink-Interactive → http://localhost:${PORT}`));
