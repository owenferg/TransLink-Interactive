import { getSelectedBus, subscribeSelectedBus } from "./arrivals.js";
import { BUS_COLORS } from "./icons.js";

export const SELECTED_VEHICLE_LAYER = "selected-vehicle";

const BASE_VEHICLE_LAYERS = ["vehicles", "vehicles-under"] as const;
const MUTED_BUS_ICON = "tl-bus-muted";
const MUTED_OPACITY = 0.65;
const NO_MATCH_FILTER = ["==", ["get", "vehicle"], "\0"];

export interface BusHighlight {
  /** Layer ID of the selected bus symbol layer (for hover/tap hit-testing). */
  layerId: string;
  /** Unsubscribes from selected-bus updates and restores normal bus styling. */
  destroy(): void;
}

function makeMutedBusIcon(): ImageData {
  const w = 18;
  const h = 28;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const layers: Array<[inset: number, color: string]> = [
    [0, "rgba(255, 255, 255, 0.85)"],
    [2, "#727d88"],
    [4, "#bcc4cc"],
  ];
  for (const [inset, color] of layers) {
    ctx.fillStyle = color;
    ctx.fillRect(inset, inset, w - inset * 2, h - inset * 2);
  }
  return ctx.getImageData(0, 0, w, h);
}

function makeSelectedBusIcon(fill: string): ImageData {
  // Drawn at 2x with centered shadow, thick white halo, and bold dark outline so the
  // selected bus stays sharp and legible above place names, route lines, and other vehicles
  // at every bearing and zoom level (including when delay is "none").
  const w = 44;
  const h = 60;
  const pad = 6;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;

  ctx.save();
  ctx.shadowColor = "rgba(0, 38, 72, 0.5)";
  ctx.shadowBlur = 7;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillStyle = "#fff";
  ctx.fillRect(pad, pad, w - pad * 2, h - pad * 2);
  ctx.restore();

  const layers: Array<[inset: number, color: string]> = [
    [pad, "#fff"],
    [pad + 4, "#111820"],
    [pad + 8, fill],
  ];
  for (const [inset, color] of layers) {
    ctx.fillStyle = color;
    ctx.fillRect(inset, inset, w - inset * 2, h - inset * 2);
  }
  return ctx.getImageData(0, 0, w, h);
}

function registerHighlightIcons(map: any): void {
  if (!map.hasImage(MUTED_BUS_ICON)) {
    map.addImage(MUTED_BUS_ICON, makeMutedBusIcon(), { pixelRatio: 2 });
  }
  for (const [key, fill] of Object.entries(BUS_COLORS)) {
    const id = `tl-bus-selected-${key}`;
    if (!map.hasImage(id)) {
      map.addImage(id, makeSelectedBusIcon(fill), { pixelRatio: 2 });
    }
  }
}

function toSelectedIconExpression(expr: unknown): unknown {
  if (typeof expr === "string" && expr.startsWith("tl-bus-")) {
    return `tl-bus-selected-${expr.slice("tl-bus-".length)}`;
  }
  if (Array.isArray(expr)) {
    return expr.map((item) => toSelectedIconExpression(item));
  }
  return expr;
}

function scaleOpacityExpression(expr: unknown, factor: number): unknown {
  if (typeof expr === "number") return expr * factor;
  if (!Array.isArray(expr)) return factor;
  if (expr[0] === "interpolate" && expr.length >= 5) {
    const out = [...expr];
    for (let i = 4; i < out.length; i += 2) {
      if (typeof out[i] === "number") out[i] = out[i] * factor;
    }
    return out;
  }
  return factor;
}

/**
 * Highlights the selected bus above all other vehicles and place names while greying out
 * all other buses across both `vehicles` and `vehicles-under` zoom crossfade layers.
 */
export function createBusHighlight(map: any): BusHighlight {
  registerHighlightIcons(map);

  const baseLayers = BASE_VEHICLE_LAYERS.filter((id) => Boolean(map.getLayer(id)));
  const normalIconImage = map.getLayoutProperty("vehicles", "icon-image");
  const normalFilters = new Map<string, unknown>();
  const normalOpacities = new Map<string, unknown>();
  const mutedOpacities = new Map<string, unknown>();

  for (const id of baseLayers) {
    normalFilters.set(id, map.getFilter(id) ?? null);
    const opacity = map.getPaintProperty(id, "icon-opacity");
    normalOpacities.set(id, opacity);
    mutedOpacities.set(id, scaleOpacityExpression(opacity, MUTED_OPACITY));
  }

  if (!map.getLayer(SELECTED_VEHICLE_LAYER)) {
    map.addLayer({
      id: SELECTED_VEHICLE_LAYER,
      type: "symbol",
      source: "vehicles",
      filter: NO_MATCH_FILTER,
      layout: {
        visibility: "none",
        "icon-image": toSelectedIconExpression(normalIconImage),
        "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.9, 15, 1.35],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-rotate": ["coalesce", ["get", "bearing"], 0],
        "icon-rotation-alignment": "map",
      },
      paint: {
        "icon-opacity": 1,
      },
    });
  }

  let active: string | null = null;

  function apply(vehicleId: string | null): void {
    if (vehicleId === active) return;
    const wasActive = active !== null;
    active = vehicleId;

    if (vehicleId === null) {
      map.setLayoutProperty(SELECTED_VEHICLE_LAYER, "visibility", "none");
      map.setFilter(SELECTED_VEHICLE_LAYER, NO_MATCH_FILTER);
      for (const id of baseLayers) {
        map.setFilter(id, normalFilters.get(id) ?? null);
        map.setLayoutProperty(id, "icon-image", normalIconImage);
        map.setPaintProperty(id, "icon-opacity", normalOpacities.get(id));
      }
      return;
    }

    const excludeSelected = ["!=", ["get", "vehicle"], vehicleId];
    for (const id of baseLayers) {
      map.setFilter(id, excludeSelected);
      if (!wasActive) {
        map.setLayoutProperty(id, "icon-image", MUTED_BUS_ICON);
        map.setPaintProperty(id, "icon-opacity", mutedOpacities.get(id));
      }
    }

    map.setFilter(SELECTED_VEHICLE_LAYER, ["==", ["get", "vehicle"], vehicleId]);
    if (!wasActive) {
      map.setLayoutProperty(SELECTED_VEHICLE_LAYER, "visibility", "visible");
    }
  }

  const unsubscribe = subscribeSelectedBus((vehicle) => apply(vehicle));
  apply(getSelectedBus());

  return {
    layerId: SELECTED_VEHICLE_LAYER,
    destroy() {
      unsubscribe();
      apply(null);
    },
  };
}
