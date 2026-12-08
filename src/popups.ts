import type {
  AlertState,
  RapidRouteProps,
  StopProps,
  TrainProps,
  VehicleProps,
} from "./types.js";

function delayText(d: number | string | null): string {
  if (d == null || d === "null") return "No prediction";
  const n = Number(d);
  if (n === 0) return "On time";
  return n > 0 ? `${n} min late` : `${-n} min early`;
}

function badgeStyle(hex?: string): string {
  const bg = hex || "#005daa";
  const fg = bg.toLowerCase() === "#ffcd00" ? "#1a2836" : "#fff";
  return `background:${bg};color:${fg}`;
}

export function createPopupBuilders(getAlerts: () => AlertState) {
  const alertLines = (routeId: string, limit: number): string =>
    (getAlerts().disrupted.get(routeId) ?? [])
      .slice(0, limit)
      .map((h) => `<div class="pop-alert">⚠ ${h}</div>`)
      .join("");

  return {
    vehicles: (p: VehicleProps): string =>
      `<div class="pop-head"><span class="badge">${p.route}</span><span>${p.headsign}</span></div>` +
      `<div>${delayText(p.delayMin)}</div>` +
      (p.nextStop ? `<div>Next: ${p.nextStop}</div>` : "") +
      `<div class="pop-meta">Bus ${p.vehicle}, seen ${p.ageSec}s ago</div>`,

    stops: (p: StopProps): string =>
      `<div class="pop-head"><span class="badge">#${p.code}</span><span>${p.name}</span></div>` +
      `<div class="pop-meta">Text ${p.code} to 33333 for next departures</div>`,

    trains: (p: TrainProps): string =>
      `<div class="pop-head"><span class="badge" style="${badgeStyle(p.color)}">${p.line}</span><span>${p.headsign}</span></div>` +
      `<div>Next: ${p.next} at ${p.nextTime}</div>` +
      `<div class="pop-meta">Scheduled position from timetable (not live)</div>` +
      alertLines(p.routeId, 1),

    "rapid-routes": (p: RapidRouteProps): string => {
      const noticeCount = getAlerts().notices.get(p.routeId) ?? 0;
      return (
        `<div class="pop-head"><span class="badge" style="${badgeStyle(p.color)}">${p.long || p.route}</span></div>` +
        alertLines(p.routeId, 3) +
        (noticeCount ? `<div class="pop-meta">+ ${noticeCount} other notices (elevators, fares, etc.)</div>` : "")
      );
    },
  };
}
