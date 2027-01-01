import { clearSelection, getSelection, subscribe, toggleRoute } from "./selection.js";
import type { SelectedStop } from "./selection.js";
import type { PointFeature, StopProps } from "./types.js";

/** Space to keep between the selected stop and the edges of the visible map, in pixels. */
const STOP_MARGIN = 72;
/** Phones show this many routes in one row, and split more over two. */
const SINGLE_ROW_ROUTES = 5;

export interface StopPanel {
  /** Shown only while a route is selected. The panel never changes what's inside it. */
  detail: HTMLElement;
  /** How much of the map the open panel covers, in the shape MapLibre's `padding` options take. */
  coveredPadding(): { top: number; right: number; bottom: number; left: number };
}

/** Reads a stop from stops.geojson, either straight from the file or rendered by MapLibre. */
export function stopFromFeature({ geometry, properties }: PointFeature<StopProps>): SelectedStop {
  const { id, code, name, routes } = properties;
  return {
    id,
    code,
    name,
    coordinates: geometry.coordinates,
    routes: typeof routes === "string" ? JSON.parse(routes) : routes,
  };
}

/** The sheet (phones) or card (desktop) for the selected stop, and its marker on the map. */
export function createStopPanel(map: any): StopPanel {
  const el = (id: string) => document.getElementById(id)!;
  const panel = el("stop-panel");
  const name = el("stop-name");
  const routes = el("stop-routes");
  const detail = el("stop-detail");
  const hint = el("stop-hint");

  const markerData = (stop: SelectedStop | null) => ({
    type: "FeatureCollection",
    features: stop ? [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: stop.coordinates } }] : [],
  });
  map.addSource("selected-stop", { type: "geojson", data: markerData(null) });
  map.addLayer({
    id: "selected-stop",
    type: "circle",
    source: "selected-stop",
    paint: {
      "circle-radius": 8,
      "circle-color": "#ffcd00",
      "circle-stroke-color": "#003865",
      "circle-stroke-width": 4,
    },
  });

  function coveredPadding() {
    const padding = { top: 0, right: 0, bottom: 0, left: 0 };
    if (panel.hidden) return padding;
    const { clientWidth, clientHeight } = map.getContainer();
    if (panel.offsetWidth >= clientWidth) padding.bottom = clientHeight - panel.offsetTop;
    else padding.right = clientWidth - panel.offsetLeft;
    return padding;
  }

  // Pans just enough to bring the stop out from under the panel
  let activePan = 0;
  function revealStop(stop: SelectedStop): void {
    if (map.isMoving() && !activePan) return; // whoever is moving the map decides where it ends up
    const { clientWidth, clientHeight } = map.getContainer();
    const { right, bottom } = coveredPadding();
    const { x, y } = map.project(stop.coordinates);
    const overshoot = (at: number, max: number) => Math.min(at - STOP_MARGIN, Math.max(0, at - (max - STOP_MARGIN)));
    const dx = overshoot(x, clientWidth - right);
    const dy = overshoot(y, clientHeight - bottom);
    if (dx || dy) {
      const id = ++activePan;
      map.panBy([dx, dy], {}, { mover: "stop-panel" });
      map.once("moveend", () => {
        if (activePan === id) activePan = 0;
      });
    }
  }

  function showStop(stop: SelectedStop): void {
    const hasBuses = stop.routes.length > 0;
    name.textContent = stop.name;
    el("stop-code").textContent = stop.code ? `Stop ${stop.code}` : "";
    routes.hidden = !hasBuses;
    const count = stop.routes.length;
    routes.style.setProperty("--columns", String(count > SINGLE_ROW_ROUTES ? Math.ceil(count / 2) : count));
    routes.replaceChildren(
      ...stop.routes.map((route) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "route-chip";
        chip.textContent = route;
        chip.addEventListener("click", () => toggleRoute(route));
        return chip;
      }),
    );
    el("stop-empty").hidden = hasBuses;
    hint.textContent = `Text ${stop.code} to 33333 for next departures`;
    panel.hidden = false;
    el("stop-body").scrollTop = 0;
    routes.scrollLeft = 0;
    name.focus({ preventScroll: true });
  }

  subscribe(({ stop, route }, previous) => {
    if (stop !== previous.stop) {
      map.getSource("selected-stop").setData(markerData(stop));
      if (stop) {
        showStop(stop);
        revealStop(stop);
      } else {
        if (panel.contains(document.activeElement)) map.getCanvas().focus({ preventScroll: true });
        panel.hidden = true;
      }
    }
    for (const chip of routes.children) {
      const selected = chip.textContent === route;
      chip.setAttribute("aria-pressed", String(selected));
      if (selected) chip.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    detail.hidden = route === null;
    hint.hidden = route !== null || !stop?.code || !stop.routes.length;
  });

  el("stop-close").addEventListener("click", clearSelection);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") clearSelection();
  });

  // When the sheet grows over a stop that was in view above it, moves the stop back into view.
  // A stop the user has panned away from stays where it is.
  function keepStopAbove(previousHeight: number): void {
    const { stop } = getSelection();
    const { bottom } = coveredPadding();
    if (!stop || !previousHeight || bottom <= previousHeight) return;
    if (activePan) {
      revealStop(stop);
      return;
    }
    const { clientWidth, clientHeight } = map.getContainer();
    const { x, y } = map.project(stop.coordinates);
    const wasInView = x >= 0 && x <= clientWidth && y >= 0 && y <= clientHeight - previousHeight;
    if (wasInView && y > clientHeight - bottom - STOP_MARGIN) revealStop(stop);
  }

  let height = 0;
  new ResizeObserver(() => {
    const previousHeight = height;
    height = panel.offsetHeight;
    // Lets the stylesheet lift the legend and map attribution above the sheet
    document.documentElement.style.setProperty("--stop-panel-height", `${height}px`);
    keepStopAbove(previousHeight);
  }).observe(panel);

  return { detail, coveredPadding };
}
