import type {
  AlertState,
  LngLat,
  PointFeature,
  RailData,
  RailShape,
  RailTripRow,
  TrainProps,
} from "./types.js";

const vanFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Vancouver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function vancouverTime(ms: number): { date: string; secs: number } {
  const parts = Object.fromEntries(vanFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    date: parts.year + parts.month + parts.day,
    secs: +parts.hour * 3600 + +parts.minute * 60 + +parts.second + (ms % 1000) / 1000,
  };
}

function formatClock(secs: number): string {
  const s = Math.round(secs) % 86400;
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

function pointAlong(shape: RailShape, dist: number): { coords: LngLat; bearing: number } {
  const d = shape.d;
  let lo = 0;
  let hi = d.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (d[mid] <= dist) lo = mid;
    else hi = mid;
  }
  const a = shape.c[lo];
  const b = shape.c[hi];
  const f = d[hi] > d[lo] ? Math.min(1, Math.max(0, (dist - d[lo]) / (d[hi] - d[lo]))) : 0;
  const k = Math.cos((a[1] * Math.PI) / 180);
  return {
    coords: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f],
    bearing: ((Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI + 360) % 360,
  };
}

interface ActiveTrip {
  trip: RailTripRow;
  offset: number;
}

export function createTrainTracker(rail: RailData, getAlerts: () => AlertState) {
  let syncMs = 0;
  let syncSecs = 0;
  let activeTrips: ActiveTrip[] = [];

  // Cache the ~80 trips active around now (rebuilt every 30 s) so we can animate at 60 fps cheaply.
  function syncActive(nowMs: number): void {
    const today = vancouverTime(nowMs);
    const yesterday = vancouverTime(nowMs - 864e5);
    syncMs = nowMs;
    syncSecs = today.secs;
    activeTrips = [];

    // After midnight, yesterday's late trips are still running (times past 24:00).
    for (const [date, offset] of [[today.date, 0], [yesterday.date, 86400]] as const) {
      const running = new Set(rail.services[date] ?? []);
      const t = today.secs + offset;
      for (const trip of rail.trips) {
        const times = trip[3];
        if (running.has(trip[1]) && times[0] <= t + 60 && times[times.length - 1] >= t - 5) {
          activeTrips.push({ trip, offset });
        }
      }
    }
  }

  return function scheduledTrains(): PointFeature<TrainProps>[] {
    const nowMs = Date.now();
    const elapsed = (nowMs - syncMs) / 1000;
    if (!syncMs || elapsed >= 30 || elapsed < 0) syncActive(nowMs);

    const curSecs = syncSecs + (nowMs - syncMs) / 1000;
    const { disrupted } = getAlerts();
    const features: PointFeature<TrainProps>[] = [];

    for (const { trip, offset } of activeTrips) {
      const [pi, , headsign, times] = trip;
      const t = curSecs + offset;
      if (t < times[0] || t > times[times.length - 1]) continue;

      const pat = rail.patterns[pi];
      let dist = 0;
      let next = 0;
      for (let k = 0; k < pat.d.length; k++) {
        const arr = times[2 * k];
        const dep = times[2 * k + 1];
        if (t < arr) {
          const prevDep = times[2 * k - 1];
          const f = (t - prevDep) / Math.max(1, arr - prevDep);
          dist = pat.d[k - 1] + f * (pat.d[k] - pat.d[k - 1]);
          next = k;
          break;
        }
        if (t <= dep) {
          dist = pat.d[k];
          next = k;
          break;
        }
      }

      const line = rail.lines[pat.route];
      const { coords, bearing } = pointAlong(rail.shapes[pat.shape], dist);
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: coords },
        properties: {
          routeId: pat.route,
          line: line.name,
          color: line.color,
          bearing: Math.round(bearing * 10) / 10,
          headsign: headsign.replace(/^.*?\bTo\b/, "to"),
          next: rail.stopNames[pat.stops[next]],
          nextTime: formatClock(times[2 * next]),
          disrupted: disrupted.has(pat.route),
        },
      });
    }

    return features;
  };
}
