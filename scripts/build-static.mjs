// Downloads TransLink's static GTFS and turns it into:
//   public/data/stops.geojson   – every stop (point) with the bus routes that serve it
//   public/data/routes.geojson  – one line per route + direction (most-used shape)
//   data/lookup.json            – trip/route/stop lookups the server uses to label vehicles
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const GTFS_URL = "https://gtfs-static.translink.ca/gtfs/google_transit.zip";
const root = new URL("..", import.meta.url).pathname;
const tmp = join(root, "data", "gtfs");
mkdirSync(tmp, { recursive: true });
mkdirSync(join(root, "public", "data"), { recursive: true });

console.log("Downloading GTFS…");
const res = await fetch(GTFS_URL);
if (!res.ok) throw new Error(`GTFS download failed: ${res.status}`);
const zip = join(root, "data", "gtfs.zip");
writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
rmSync(tmp, { recursive: true, force: true });
execFileSync("unzip", ["-oq", zip, "routes.txt", "trips.txt", "stops.txt", "shapes.txt",
  "stop_times.txt", "calendar.txt", "calendar_dates.txt", "-d", tmp]);

// Minimal CSV reader (handles quoted fields).
function readCsv(name) {
  const lines = readFileSync(join(tmp, name), "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
  const split = (line) => {
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ",") { out.push(cur); cur = ""; } else cur += c;
    }
    out.push(cur); return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map((l) => Object.fromEntries(split(l).map((v, i) => [head[i], v])));
}

const round = (n) => Math.round(n * 1e5) / 1e5;
const routeName = (r) => (r.route_short_name || r.route_long_name).replace(/^0+(?=\d)/, "");

const routes = Object.fromEntries(readCsv("routes.txt").map((r) => [r.route_id, {
  name: routeName(r),
  long: r.route_long_name,
  type: Number(r.route_type),
  color: r.route_color ? `#${r.route_color}` : null,
}]));

const trips = readCsv("trips.txt");
const tripLookup = {};
const shapeUse = {}; // `${route}|${dir}` -> { shape_id: count }
for (const t of trips) {
  tripLookup[t.trip_id] = [t.route_id, t.trip_headsign, t.shape_id];
  const k = `${t.route_id}|${t.direction_id}`;
  (shapeUse[k] ??= {})[t.shape_id] = (shapeUse[k][t.shape_id] ?? 0) + 1;
}

console.log("Building route lines…");
const shapes = {};
for (const s of readCsv("shapes.txt")) (shapes[s.shape_id] ??= []).push([+s.shape_pt_sequence, round(+s.shape_pt_lon), round(+s.shape_pt_lat)]);
for (const id in shapes) shapes[id] = shapes[id].sort((a, b) => a[0] - b[0]).map(([, x, y]) => [x, y]);
const routeFeatures = [];
for (const [k, uses] of Object.entries(shapeUse)) {
  const [route_id] = k.split("|");
  const shapeId = Object.entries(uses).sort((a, b) => b[1] - a[1])[0][0];
  const pts = shapes[shapeId]; if (!pts) continue;
  const r = routes[route_id];
  routeFeatures.push({
    type: "Feature",
    properties: { routeId: route_id, route: r.name, long: r.long, rapid: r.type !== 3 && r.type !== 715, color: r.color ?? "#8a8f98" },
    geometry: { type: "LineString", coordinates: pts },
  });
}
// Draw rapid lines on top.
routeFeatures.sort((a, b) => a.properties.rapid - b.properties.rapid);

const stops = readCsv("stops.txt");
const allCalendar = readCsv("calendar.txt");

// ---- Scheduled SkyTrain / SeaBus / WCE --------------------------------------------
// TransLink publishes no live positions for these, so the page places them from the
// timetable. public/data/rail.json holds each trip's stop times plus where each stop
// sits along the line, so the browser can work out a scheduled position at any moment.
console.log("Building scheduled rail/ferry trips…");
const railRouteIds = new Set(Object.keys(routes).filter((id) => [1, 2, 4].includes(routes[id].type)));
const railTrips = new Map(trips.filter((t) => railRouteIds.has(t.route_id)).map((t) => [t.trip_id, t]));
const stopById = Object.fromEntries(stops.map((s) => [s.stop_id, s]));
const toSecs = (s) => { const [h, m, x] = s.trim().split(":").map(Number); return h * 3600 + m * 60 + x; };

// Bus route number of each trip, leaving out trips from schedules that have already ended.
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
const yesterday = ymd(new Date(Date.now() - 864e5)); // a day of slack for time zones and after-midnight trips
const ended = new Set(allCalendar.filter((c) => c.end_date < yesterday).map((c) => c.service_id));
const busTrips = new Map(trips.filter((t) => !railRouteIds.has(t.route_id) && !ended.has(t.service_id)).map((t) => [t.trip_id, routes[t.route_id].name]));

// stop_times.txt is ~90 MB, so scan it line by line, keeping rail rows and the bus routes at each stop.
const railStopTimes = {}; // trip_id -> [[seq, stop_id, arr, dep]]
const stopRoutes = {}; // stop_id -> Set of bus route numbers
{
  const lines = readFileSync(join(tmp, "stop_times.txt"), "utf8").split(/\r?\n/);
  const head = lines[0].replace(/^﻿/, "").split(",");
  const [iTrip, iArr, iDep, iStop, iSeq] = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"].map((h) => head.indexOf(h));
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const tripId = line.slice(0, line.indexOf(","));
    const bus = busTrips.get(tripId);
    if (!bus && !railTrips.has(tripId)) continue;
    const c = line.split(",");
    if (bus) { (stopRoutes[c[iStop]] ??= new Set()).add(bus); continue; }
    (railStopTimes[tripId] ??= []).push([+c[iSeq], c[iStop], toSecs(c[iArr]), toSecs(c[iDep])]);
  }
}

console.log("Building stops…");
// 2, 10, 99, then RapidBus (R1, R2), then NightBus (N8, N10).
const routeGroup = (name) => (/^\d/.test(name) ? 0 : name.startsWith("R") ? 1 : 2);
const byRoute = (a, b) => routeGroup(a) - routeGroup(b) || a.localeCompare(b, "en", { numeric: true });
const stopLookup = {};
const stopFeatures = [];
for (const s of stops) {
  stopLookup[s.stop_id] = s.stop_name;
  if (s.location_type && s.location_type !== "0") continue; // skip parent stations / entrances
  stopFeatures.push({
    type: "Feature",
    properties: { id: s.stop_id, name: s.stop_name, code: s.stop_code, routes: [...(stopRoutes[s.stop_id] ?? [])].sort(byRoute) },
    geometry: { type: "Point", coordinates: [round(+s.stop_lon), round(+s.stop_lat)] },
  });
}

// Planar metres, good enough at Vancouver's latitude.
const KX = 111320 * Math.cos((49.25 * Math.PI) / 180), KY = 110540;
const railShapes = {}; // shape_id -> { c: coords, d: cumulative metres }
function railShape(id) {
  if (railShapes[id]) return railShapes[id];
  const c = shapes[id]; const d = [0];
  for (let i = 1; i < c.length; i++) d.push(d[i - 1] + Math.hypot((c[i][0] - c[i - 1][0]) * KX, (c[i][1] - c[i - 1][1]) * KY));
  return (railShapes[id] = { c, d: d.map(Math.round) });
}
// Distance along the shape of the point nearest to (lon, lat), searching forward from segment `from`.
function project(shape, lon, lat, from) {
  let best = Infinity, bestD = 0, bestI = from;
  for (let i = from; i < shape.c.length - 1; i++) {
    const [ax, ay] = shape.c[i], [bx, by] = shape.c[i + 1];
    const dx = (bx - ax) * KX, dy = (by - ay) * KY, px = (lon - ax) * KX, py = (lat - ay) * KY;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
    const dist = (px - t * dx) ** 2 + (py - t * dy) ** 2;
    if (dist < best) { best = dist; bestI = i; bestD = shape.d[i] + t * (shape.d[i + 1] - shape.d[i]); }
  }
  return [Math.round(bestD), bestI];
}

const patterns = [], patternIndex = {}, railTripRows = [], railStopNames = {};
for (const [tripId, st] of Object.entries(railStopTimes)) {
  const t = railTrips.get(tripId);
  if (!shapes[t.shape_id]) continue;
  st.sort((a, b) => a[0] - b[0]);
  const key = `${t.shape_id}|${st.map((s) => s[1]).join(",")}`;
  if (patternIndex[key] == null) {
    const shape = railShape(t.shape_id);
    let seg = 0;
    const d = st.map(([, stopId]) => { const s = stopById[stopId]; const [dist, i] = project(shape, +s.stop_lon, +s.stop_lat, seg); seg = i; return dist; });
    patternIndex[key] = patterns.push({ route: t.route_id, shape: t.shape_id, stops: st.map((s) => s[1]), d }) - 1;
  }
  for (const [, stopId] of st) railStopNames[stopId] = stopById[stopId].stop_name;
  railTripRows.push([patternIndex[key], t.service_id, t.trip_headsign, st.flatMap(([, , a, dep]) => [a, dep])]);
}

// Which rail service_ids run on each date (calendar.txt + calendar_dates.txt exceptions).
const railServiceIds = new Set(railTripRows.map((r) => r[1]));
const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const calendar = allCalendar.filter((c) => railServiceIds.has(c.service_id));
const exceptions = {};
for (const e of readCsv("calendar_dates.txt")) if (railServiceIds.has(e.service_id)) (exceptions[e.date] ??= []).push(e);
const services = {};
// The feed doesn't always include feed_info.txt, so take its date range from the calendar.
const feedStart = allCalendar.map((c) => c.start_date).sort()[0];
const feedEnd = allCalendar.map((c) => c.end_date).sort().at(-1);
const parseYmd = (s) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
for (let d = parseYmd(feedStart); d <= parseYmd(feedEnd); d.setUTCDate(d.getUTCDate() + 1)) {
  const date = ymd(d), on = new Set();
  for (const c of calendar) if (c[days[d.getUTCDay()]] === "1" && c.start_date <= date && date <= c.end_date) on.add(c.service_id);
  for (const e of exceptions[date] ?? []) e.exception_type === "1" ? on.add(e.service_id) : on.delete(e.service_id);
  services[date] = [...on];
}

const lines = Object.fromEntries([...railRouteIds].map((id) => [id, { name: routes[id].long || routes[id].name, color: routes[id].color }]));
writeFileSync(join(root, "public", "data", "rail.json"), JSON.stringify({ lines, shapes: railShapes, patterns, trips: railTripRows, services, stopNames: railStopNames }));
console.log(`  ${railTripRows.length} rail/ferry trips, ${patterns.length} stop patterns, ${Object.keys(railShapes).length} shapes`);

writeFileSync(join(root, "public", "data", "routes.geojson"), JSON.stringify({ type: "FeatureCollection", features: routeFeatures }));
writeFileSync(join(root, "public", "data", "stops.geojson"), JSON.stringify({ type: "FeatureCollection", features: stopFeatures }));
writeFileSync(join(root, "data", "lookup.json"), JSON.stringify({ routes, trips: tripLookup, stops: stopLookup }));
writeFileSync(join(root, "data", "shapes.json"), JSON.stringify(shapes)); // used by the server to orient buses
rmSync(tmp, { recursive: true, force: true });
console.log(`Done: ${routeFeatures.length} route lines, ${stopFeatures.length} stops, ${trips.length} trips (${feedStart} to ${feedEnd}).`);
