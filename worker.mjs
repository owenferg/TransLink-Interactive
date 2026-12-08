// Cloudflare Worker: serves static assets from public/ and proxies TransLink's
// GTFS-Realtime feeds (/api/vehicles, /api/alerts) with the API key kept as a secret.
import GtfsRealtimeBindings from "gtfs-realtime-bindings";

const { FeedMessage, Alert } = GtfsRealtimeBindings.transit_realtime;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const VEHICLE_CACHE_MS = 15_000;
const ALERT_CACHE_MS = 60_000;

let staticPromise = null;
function loadStatic(env) {
  if (!staticPromise) {
    staticPromise = Promise.all([
      env.ASSETS.fetch("https://assets.local/data/lookup.json").then((r) => r.json()),
      env.ASSETS.fetch("https://assets.local/data/shapes.json").then((r) => r.json()),
    ]).then(([lookup, shapes]) => ({ lookup, shapes }));
  }
  return staticPromise;
}

function bearingOnShape(shapes, shapeId, lon, lat) {
  const pts = shapes[shapeId];
  if (!pts || pts.length < 2) return null;
  const k = Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  let bearing = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0] * k;
    const ay = pts[i][1];
    const bx = pts[i + 1][0] * k;
    const by = pts[i + 1][1];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (!len2) continue;
    const t = Math.max(0, Math.min(1, ((lon * k - ax) * dx + (lat - ay) * dy) / len2));
    const px = ax + t * dx - lon * k;
    const py = ay + t * dy - lat;
    const d = px * px + py * py;
    if (d < best) {
      best = d;
      bearing = (Math.atan2(dx, dy) * 180) / Math.PI;
    }
  }
  return bearing == null ? null : Math.round((bearing + 360) % 360);
}

async function getFeed(name, key) {
  const res = await fetch(`https://gtfsapi.translink.ca/v3/${name}?apikey=${key}`, {
    headers: { "User-Agent": UA },
  });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
}

let vehicleCache = { at: 0, body: null };
async function vehicles(env) {
  if (vehicleCache.body && Date.now() - vehicleCache.at < VEHICLE_CACHE_MS) return vehicleCache.body;
  const [{ lookup, shapes }, pos, upd] = await Promise.all([
    loadStatic(env),
    getFeed("gtfsposition", env.TRANSLINK_API_KEY),
    getFeed("gtfsrealtime", env.TRANSLINK_API_KEY),
  ]);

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
        headsign: headsign.split(" ")[0].replace(/^0+/, "") === route?.name ? headsign.replace(/^\S+\s+/, "") : headsign,
        vehicle: v.vehicle?.label ?? v.vehicle?.id ?? "",
        nextStop: lookup.stops[v.stopId] ?? "",
        delayMin: delay == null ? null : Math.round(delay / 60),
        ageSec: v.timestamp ? now - Number(v.timestamp) : null,
        bearing: bearingOnShape(shapes, shapeId, v.position.longitude, v.position.latitude),
      },
      geometry: { type: "Point", coordinates: [v.position.longitude, v.position.latitude] },
    });
  }

  vehicleCache = { at: Date.now(), body: JSON.stringify({ type: "FeatureCollection", updated: now, features }) };
  return vehicleCache.body;
}

let alertCache = { at: 0, body: null };
async function railAlerts(env) {
  if (alertCache.body && Date.now() - alertCache.at < ALERT_CACHE_MS) return alertCache.body;
  const [{ lookup }, feed] = await Promise.all([loadStatic(env), getFeed("gtfsalerts", env.TRANSLINK_API_KEY)]);
  const { Effect, Cause } = Alert;
  const nowSec = Date.now() / 1000;
  const text = (t) => t?.translation?.[0]?.text?.trim() ?? "";
  const alerts = [];
  for (const e of feed.entity) {
    const a = e.alert;
    const active =
      !a.activePeriod?.length ||
      a.activePeriod.some((p) => (!Number(p.start) || Number(p.start) <= nowSec) && (!Number(p.end) || nowSec <= Number(p.end)));
    const routeIds = [
      ...new Set((a.informedEntity ?? []).map((i) => i.routeId).filter((id) => [1, 2, 4].includes(lookup.routes[id]?.type))),
    ];
    if (!active || !routeIds.length) continue;
    alerts.push({
      routeIds,
      effect: Effect[a.effect] ?? "UNKNOWN_EFFECT",
      cause: Cause[a.cause] ?? "UNKNOWN_CAUSE",
      header: text(a.headerText),
    });
  }
  alertCache = { at: Date.now(), body: JSON.stringify(alerts) };
  return alertCache.body;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/vehicles") {
        return new Response(await vehicles(env), {
          headers: {
            "Content-Type": "application/geo+json",
            "Cache-Control": "public, max-age=15",
          },
        });
      }
      if (url.pathname === "/api/alerts") {
        return new Response(await railAlerts(env), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=60",
          },
        });
      }
      return env.ASSETS.fetch(request);
    } catch (err) {
      return new Response(`Upstream error: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
    }
  },
};
