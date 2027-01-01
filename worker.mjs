// Cloudflare Worker: serves static assets from public/ and proxies TransLink's
// GTFS-Realtime feeds (/api/vehicles, /api/alerts) with the API key kept as a secret.
import GtfsRealtimeBindings from "gtfs-realtime-bindings";

const { FeedMessage, Alert, TripDescriptor, TripUpdate } = GtfsRealtimeBindings.transit_realtime;
const TRIP_CANCELED = TripDescriptor.ScheduleRelationship.CANCELED;
const STOP_SKIPPED = TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED;
const STOP_NO_DATA = TripUpdate.StopTimeUpdate.ScheduleRelationship.NO_DATA;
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

const cleanHeadsign = (headsign, routeName) =>
  headsign && headsign.split(" ")[0].replace(/^0+/, "") === routeName
    ? headsign.replace(/^\S+\s+/, "")
    : headsign ?? "";

const vehicleLabel = (vd) => vd?.label || vd?.id || "";

function parseArrivalsParams(url) {
  const stop = (url.searchParams.get("stop") ?? "").trim();
  const route = (url.searchParams.get("route") ?? "").trim();
  if (!stop || !route || stop.length > 32 || route.length > 64 || !/^[A-Za-z0-9_-]+$/.test(stop)) {
    return null;
  }
  return { stop, route };
}

let realtimeCache = { at: 0, data: null };
let realtimeInflight = null;
async function realtime(env) {
  if (realtimeCache.data && Date.now() - realtimeCache.at < VEHICLE_CACHE_MS) return realtimeCache.data;
  if (realtimeInflight) return realtimeInflight;
  realtimeInflight = (async () => {
    const [{ lookup, shapes }, pos, upd] = await Promise.all([
      loadStatic(env),
      getFeed("gtfsposition", env.TRANSLINK_API_KEY),
      getFeed("gtfsrealtime", env.TRANSLINK_API_KEY),
    ]);
    const posNow = Number(pos.header.timestamp) || Math.floor(Date.now() / 1000);
    const updNow = Number(upd.header.timestamp) || posNow;

    const posByTrip = new Map();
    for (const e of pos.entity) {
      const v = e.vehicle;
      if (!v?.position) continue;
      const tripId = v.trip?.tripId || "";
      if (!tripId) continue;
      posByTrip.set(tripId, {
        vehicle: vehicleLabel(v.vehicle) || null,
        currentStopSequence: Object.hasOwn(v, "currentStopSequence") ? v.currentStopSequence : null,
        stopId: v.stopId || "",
      });
    }

    const delayByTrip = {};
    const arrivalsByKey = new Map();
    for (const e of upd.entity) {
      const tu = e.tripUpdate;
      if (!tu) continue;
      const tripId = tu.trip?.tripId || "";
      const stus = tu.stopTimeUpdate ?? [];
      if (tripId && stus.length) {
        const firstStu = stus[0];
        const d =
          firstStu?.arrival && Object.hasOwn(firstStu.arrival, "delay")
            ? firstStu.arrival.delay
            : firstStu?.departure && Object.hasOwn(firstStu.departure, "delay")
              ? firstStu.departure.delay
              : null;
        if (d != null) delayByTrip[tripId] = d;
      }

      if (!tripId || tu.trip?.scheduleRelationship === TRIP_CANCELED) continue;
      const [routeId, rawHeadsign] = lookup.trips[tripId] ?? [tu.trip?.routeId, ""];
      const routeName = lookup.routes[routeId]?.name;
      if (!routeName) continue;

      const live = posByTrip.get(tripId) ?? null;
      const liveStopIdx = live?.stopId ? stus.findIndex((s) => s.stopId === live.stopId) : -1;
      const headsign = cleanHeadsign(rawHeadsign, routeName);

      for (let i = 0; i < stus.length; i++) {
        const stu = stus[i];
        if (!stu.stopId) continue;
        const ssr = stu.scheduleRelationship;
        if (ssr === STOP_SKIPPED || ssr === STOP_NO_DATA) continue;
        if (live) {
          if (live.currentStopSequence != null && Object.hasOwn(stu, "stopSequence") && stu.stopSequence < live.currentStopSequence) {
            continue;
          }
          if (liveStopIdx > 0 && i < liveStopIdx) continue;
        }
        const arr = stu.arrival;
        const dep = stu.departure;
        const time =
          (arr && Object.hasOwn(arr, "time") ? Number(arr.time) : 0) ||
          (dep && Object.hasOwn(dep, "time") ? Number(dep.time) : 0);
        if (!time || !Number.isFinite(time) || time < updNow) continue;
        const delaySec =
          arr && Object.hasOwn(arr, "delay")
            ? arr.delay
            : dep && Object.hasOwn(dep, "delay")
              ? dep.delay
              : null;
        const key = `${stu.stopId}\0${routeName}`;
        let list = arrivalsByKey.get(key);
        if (!list) {
          list = [];
          arrivalsByKey.set(key, list);
        }
        list.push({
          tripId,
          vehicle: live?.vehicle ?? null,
          headsign,
          time,
          delaySec,
          delayMin: delaySec == null ? null : Math.round(delaySec / 60),
        });
      }
    }
    for (const list of arrivalsByKey.values()) {
      list.sort((a, b) => a.time - b.time || a.tripId.localeCompare(b.tripId));
    }

    const features = [];
    for (const e of pos.entity) {
      const v = e.vehicle;
      if (!v?.position) continue;
      const tripId = v.trip?.tripId || "";
      const [routeId, headsign, shapeId] = lookup.trips[tripId] ?? [v.trip?.routeId, ""];
      const route = lookup.routes[routeId];
      const delay = delayByTrip[tripId];
      features.push({
        type: "Feature",
        properties: {
          route: route?.name ?? "?",
          headsign: cleanHeadsign(headsign, route?.name),
          vehicle: vehicleLabel(v.vehicle),
          tripId: tripId || null,
          nextStop: lookup.stops[v.stopId] ?? "",
          delayMin: delay == null ? null : Math.round(delay / 60),
          ageSec: v.timestamp ? posNow - Number(v.timestamp) : null,
          bearing: bearingOnShape(shapes, shapeId, v.position.longitude, v.position.latitude),
        },
        geometry: { type: "Point", coordinates: [v.position.longitude, v.position.latitude] },
      });
    }

    const data = {
      vehiclesBody: JSON.stringify({ type: "FeatureCollection", updated: posNow, features }),
      updated: updNow,
      arrivalsByKey,
    };
    realtimeCache = { at: Date.now(), data };
    return data;
  })().finally(() => {
    realtimeInflight = null;
  });
  return realtimeInflight;
}

async function vehicles(env) {
  return (await realtime(env)).vehiclesBody;
}

async function arrivals(env, stop, route) {
  const data = await realtime(env);
  const nowSec = Math.max(data.updated, Math.floor(Date.now() / 1000));
  const list = (data.arrivalsByKey.get(`${stop}\0${route}`) ?? []).filter((a) => a.time >= nowSec).slice(0, 10);
  return JSON.stringify({ stop, route, updated: data.updated, arrivals: list });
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
      if (url.pathname === "/api/arrivals") {
        const params = parseArrivalsParams(url);
        if (!params) {
          return new Response(JSON.stringify({ error: "Missing or invalid stop or route parameter" }), {
            status: 400,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          });
        }
        return new Response(await arrivals(env, params.stop, params.route), {
          headers: {
            "Content-Type": "application/json",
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
