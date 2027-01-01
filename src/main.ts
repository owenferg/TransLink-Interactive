import { createArrivalsView } from "./arrivals.js";
import { createBusFollower } from "./follow.js";
import { createBusHighlight, SELECTED_VEHICLE_LAYER } from "./highlight.js";
import { registerBusIcons, registerTrainIcons } from "./icons.js";
import { createLocateControl } from "./locate.js";
import { createPopupBuilders } from "./popups.js";
import { clearSelection, selectStop } from "./selection.js";
import { createStopPanel, stopFromFeature } from "./stop-panel.js";
import { createTextLink } from "./text-link.js";
import { createTrainTracker } from "./trains.js";
import type {
  AlertState,
  FeatureCollection,
  LngLat,
  PointFeature,
  RailAlert,
  RailData,
  StopProps,
  VehicleProps,
} from "./types.js";

declare const maplibregl: any;

const DISRUPT_EFFECTS = new Set(["NO_SERVICE", "SIGNIFICANT_DELAYS", "DETOUR"]);
const REFRESH_MS = 20_000;
const GLIDE_MS = 2_000;
const glideEase = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/positron",
  // Opens fitted to the whole network, Horseshoe Bay/Bowen Island to the WCE in Mission
  bounds: [
    [-123.43, 49.0],
    [-122.3, 49.48],
  ],
  fitBoundsOptions: { padding: 20 },
  // Metro Vancouver, from Bowen Island to Maple Ridge/Langley and the US border to Lions Bay
  maxBounds: [
    [-123.45, 48.95],
    [-122.15, 49.55],
  ],
});

// Zoomed out, city and neighbourhood names sit above everything, so the buses, trains and boats
// don't cover them. Zoomed in, the vehicles move on top of the names. Between ZOOMED_OUT and ZOOMED_IN
// a copy of each vehicle layer underneath the names fades out while the original on top fades in.
// The names always sit above the route lines and stops, with a wide, soft halo zoomed out that
// tightens to Positron's own 1px halo zoomed in. Very zoomed in, the big city and town names fade away,
// leaving the neighbourhood names.
const ZOOMED_OUT = 11.5;
const ZOOMED_IN = 12.5;
const PLACE_LABEL_LAYERS = ["label_other", "label_village", "label_town", "label_city", "label_city_capital"];
const CITY_LABEL_LAYERS = ["label_town", "label_city", "label_city_capital"];
const CITY_FADE_START = 13;
const CITY_FADE_END = 14;
const VEHICLE_LAYERS = ["trains", "vehicles"];
const UNDER = "-under";

const byZoom = (from: number, fromValue: unknown, to: number, toValue: unknown) =>
  ["interpolate", ["linear"], ["zoom"], from, fromValue, to, toValue];

function layerLabels(): void {
  const labels = PLACE_LABEL_LAYERS.filter((id) => map.getLayer(id));
  for (const id of labels) {
    map.moveLayer(id, VEHICLE_LAYERS[0]);
    map.setPaintProperty(id, "text-halo-width", byZoom(ZOOMED_OUT, 6, ZOOMED_IN, 1));
    map.setPaintProperty(id, "text-halo-blur", byZoom(ZOOMED_OUT, 4, ZOOMED_IN, 1));
    map.setPaintProperty(id, "text-halo-color", byZoom(ZOOMED_OUT, "rgba(255,255,255,0.85)", ZOOMED_IN, "#fff"));
    if (CITY_LABEL_LAYERS.includes(id)) {
      map.setPaintProperty(id, "text-opacity", byZoom(CITY_FADE_START, 1, CITY_FADE_END, 0));
      // Hidden past the fade, so the invisible names don't keep street names from being placed
      map.setLayerZoomRange(id, map.getLayer(id)!.minzoom ?? 0, CITY_FADE_END);
    }
  }

  // Vehicle icons ignore placement, so the two copies never hide each other or the names
  const styleLayers = map.getStyle().layers;
  for (const id of VEHICLE_LAYERS) {
    const layer = styleLayers.find((l: { id: string }) => l.id === id);
    map.addLayer(
      { ...layer, id: id + UNDER, maxzoom: ZOOMED_IN, paint: { ...layer.paint, "icon-opacity": byZoom(ZOOMED_OUT, 1, ZOOMED_IN, 0) } },
      labels[0],
    );
    map.setLayerZoomRange(id, ZOOMED_OUT, 24);
    map.setPaintProperty(id, "icon-opacity", byZoom(ZOOMED_OUT, 0, ZOOMED_IN, 1));
  }
}

// On phones the map credits start open, over the legend button. Close them as soon as they appear;
// the "i" button still opens them.
function collapseCredits(): void {
  const credits = map.getContainer().querySelector(".maplibregl-ctrl-attrib.maplibregl-compact-show");
  if (!credits) return;
  credits.classList.remove("maplibregl-compact-show");
  credits.removeAttribute("open");
  map.off("sourcedata", collapseCredits);
}
if (window.innerWidth <= 640) map.on("sourcedata", collapseCredits);

const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 8 });

map.on("load", async () => {
  const stops = fetch("data/stops.geojson").then((r) => {
    if (!r.ok) throw new Error(`stops: HTTP ${r.status}`);
    return r.json() as Promise<FeatureCollection<StopProps>>;
  });
  map.addSource("routes", { type: "geojson", data: "data/routes.geojson" });
  map.addSource("stops", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  stops.then((data) => map.getSource("stops").setData(data)).catch(() => {});
  map.addSource("vehicles", { type: "geojson", data: { type: "FeatureCollection", features: [] } });

  map.addLayer({
    id: "bus-routes",
    type: "line",
    source: "routes",
    filter: ["!", ["get", "rapid"]],
    paint: {
      "line-color": "#9aa0a8",
      "line-width": ["interpolate", ["linear"], ["zoom"], 10, 0.4, 15, 2],
      "line-opacity": 0.6,
    },
  });

  map.addLayer({
    id: "rapid-routes",
    type: "line",
    source: "routes",
    filter: ["get", "rapid"],
    paint: {
      "line-color": ["get", "color"],
      "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2.5, 15, 5],
    },
  });

  map.addLayer({
    id: "stops",
    type: "circle",
    source: "stops",
    minzoom: 13.5,
    paint: {
      "circle-radius": 3,
      "circle-color": "#fff",
      "circle-stroke-color": "#888",
      "circle-stroke-width": 1,
    },
  });

  const stopPanel = createStopPanel(map);
  const arrivals = createArrivalsView(stopPanel.detail);
  const busFollower = createBusFollower(map, stopPanel.coveredPadding);
  createLocateControl(map, { coveredPadding: stopPanel.coveredPadding, stops });
  createTextLink(stopPanel.detail);

  registerBusIcons(map);
  map.addLayer({
    id: "vehicles",
    type: "symbol",
    source: "vehicles",
    layout: {
      "icon-image": [
        "case",
        ["==", ["get", "delayMin"], null], "tl-bus-none",
        [">=", ["get", "delayMin"], 10], "tl-bus-verylate",
        [">=", ["get", "delayMin"], 3], "tl-bus-late",
        ["<=", ["get", "delayMin"], -2], "tl-bus-early",
        "tl-bus-ontime",
      ],
      "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.75, 15, 1.4],
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-rotate": ["coalesce", ["get", "bearing"], 0],
      "icon-rotation-alignment": "map",
    },
  });

  // Scheduled trains/boats + rail alerts
  const rail: RailData = await (await fetch("data/rail.json")).json();
  registerTrainIcons(map, rail.lines);

  map.addSource("trains", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer(
    {
      id: "trains",
      type: "symbol",
      source: "trains",
      layout: {
        "icon-image": ["case", ["get", "disrupted"], "tl-train-disrupted", ["concat", "tl-train-", ["get", "color"]]],
        "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.8, 15, 1.4],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-rotate": ["get", "bearing"],
        "icon-rotation-alignment": "map",
      },
    },
    "vehicles",
  );

  layerLabels();
  createBusHighlight(map);

  let alerts: AlertState = { disrupted: new Map(), notices: new Map() };
  const getAlerts = () => alerts;

  async function refreshAlerts(): Promise<void> {
    try {
      const disrupted = new Map<string, string[]>();
      const notices = new Map<string, number>();
      const list: RailAlert[] = await (await fetch("/api/alerts")).json();
      for (const a of list) {
        for (const id of a.routeIds) {
          if (DISRUPT_EFFECTS.has(a.effect)) {
            const arr = disrupted.get(id) ?? [];
            arr.push(a.header);
            disrupted.set(id, arr);
          } else {
            notices.set(id, (notices.get(id) ?? 0) + 1);
          }
        }
      }
      alerts = { disrupted, notices };
    } catch {
      // Keep previous alerts on transient error
    }
  }

  const scheduledTrains = createTrainTracker(rail, getAlerts);
  const drawTrains = () => {
    const features = scheduledTrains();
    map.getSource("trains").setData({ type: "FeatureCollection", features });
    requestAnimationFrame(drawTrains);
  };
  requestAnimationFrame(drawTrains);

  // Collapsible legend: starts collapsed on narrow/mobile screens.
  const legendEl = document.getElementById("legend")!;
  const legendToggle = document.getElementById("legend-toggle")!;
  const setCollapsed = (collapsed: boolean) => {
    legendEl.classList.toggle("collapsed", collapsed);
    legendToggle.setAttribute("aria-expanded", String(!collapsed));
  };
  setCollapsed(window.innerWidth <= 640);
  legendToggle.addEventListener("click", () => setCollapsed(!legendEl.classList.contains("collapsed")));

  // Desktop hover + mobile tap-to-open popups (with a forgiving 10px tap radius).
  const popups = createPopupBuilders(getAlerts);
  const interactiveLayers = ["vehicles", "trains", "stops", "rapid-routes"] as const;
  type Interactive = (typeof interactiveLayers)[number];
  const queryLayers = [...interactiveLayers, ...VEHICLE_LAYERS.map((id) => id + UNDER), SELECTED_VEHICLE_LAYER];
  const popupFor = (layerId: string) =>
    layerId === SELECTED_VEHICLE_LAYER ? popups.vehicles : popups[layerId.replace(UNDER, "") as Interactive];
  const canHover = window.matchMedia("(hover: hover)").matches;
  let pinned = false;

  if (canHover) {
    for (const layer of queryLayers) {
      map.on("mousemove", layer, (e: any) => {
        if (pinned) return;
        map.getCanvas().style.cursor = "pointer";
        popup.setLngLat(e.lngLat).setHTML(popupFor(layer)(e.features[0].properties)).addTo(map);
      });
      map.on("mouseleave", layer, () => {
        map.getCanvas().style.cursor = "";
        if (!pinned) popup.remove();
      });
    }
  }

  map.on("click", (e: any) => {
    const pad = canHover ? 4 : 12;
    const box: [[number, number], [number, number]] = [
      [e.point.x - pad, e.point.y - pad],
      [e.point.x + pad, e.point.y + pad],
    ];
    const hits = map.queryRenderedFeatures(box, { layers: queryLayers });
    // Several things can be in reach of a tap (a bus at a stop, stops across the street), so take the closest
    const distance = (f: any) => map.project(f.geometry.coordinates).dist(e.point);
    const points = hits.filter((f: any) => f.geometry.type === "Point");
    const hit = points.length ? points.reduce((a: any, b: any) => (distance(b) < distance(a) ? b : a)) : hits[0];
    if (!hit || hit.layer.id === "stops") {
      pinned = false;
      popup.remove();
      if (hit) selectStop(stopFromFeature(hit));
      else clearSelection();
      return;
    }
    const coords = hit.geometry.type === "Point" ? hit.geometry.coordinates : e.lngLat;
    pinned = true;
    popup.setLngLat(coords).setHTML(popupFor(hit.layer.id)(hit.properties)).addTo(map);
  });

  // Smooth bus glide animation between 20 s polls
  const shown = new Map<string, LngLat>();
  let animFrame = 0;

  function animateTo(features: PointFeature<VehicleProps>[]): void {
    cancelAnimationFrame(animFrame);
    const legs = features.map((f) => {
      const to = f.geometry.coordinates;
      const from = shown.get(f.properties.vehicle) ?? to;
      const far = Math.abs(from[0] - to[0]) + Math.abs(from[1] - to[1]) > 0.03; // ~2 km: new trip, jump
      return { f, from: far ? to : from, to };
    });
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / GLIDE_MS);
      const ease = glideEase(t);
      shown.clear();
      for (const { f, from, to } of legs) {
        f.geometry.coordinates = [
          from[0] + (to[0] - from[0]) * ease,
          from[1] + (to[1] - from[1]) * ease,
        ];
        shown.set(f.properties.vehicle, f.geometry.coordinates);
      }
      map.getSource("vehicles").setData({ type: "FeatureCollection", features });
      if (t < 1) animFrame = requestAnimationFrame(step);
    };
    animFrame = requestAnimationFrame(step);
  }

  const status = document.getElementById("updated")!;
  let lastRefresh = 0;
  let error: string | null = null;

  setInterval(() => {
    const since = Date.now() - lastRefresh;
    if (error) {
      status.textContent = `Live data unavailable (${error}), retrying`;
    } else if (lastRefresh) {
      status.textContent = `Refreshed ${Math.round(since / 1000)}s ago`;
    }
  }, 250);

  async function refresh(): Promise<void> {
    refreshAlerts();
    arrivals.refresh();
    try {
      const res = await fetch("/api/vehicles");
      if (!res.ok) throw new Error(String(res.status));
      const data: FeatureCollection<VehicleProps> = await res.json();
      busFollower.busesMoving(data.features, { duration: GLIDE_MS, easing: glideEase });
      animateTo(data.features);
      error = null;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    lastRefresh = Date.now();
    setTimeout(refresh, REFRESH_MS);
  }

  refresh();
});
