import { selectStop } from "./selection.js";
import type { SelectedStop } from "./selection.js";
import { stopFromFeature } from "./stop-panel.js";
import type { FeatureCollection, LngLat, StopProps } from "./types.js";

declare const maplibregl: any;

const METERS_PER_DEG = 111_320;
const ACCURACY_RING_STEPS = 64;
const FIT_MAX_ZOOM = 16.5;
const FIT_DURATION_MS = 900;
const GEO_TIMEOUT_MS = 10_000;
const TOAST_MS = 6_000;

export interface LocateOptions {
  /** How much of the map the open stop panel covers, from createStopPanel(map). */
  coveredPadding: () => { top: number; right: number; bottom: number; left: number };
  /** Shared stops GeoJSON promise so stops.geojson isn't fetched twice. */
  stops: Promise<FeatureCollection<StopProps>>;
}

export interface UserLocation {
  coordinates: LngLat;
  accuracy: number;
}

export interface LocateControl {
  /** Trigger locating the user and selecting the nearest bus stop. */
  locate(): void;
  /** Latest successful fix inside Metro Vancouver, or null. */
  getLocation(): UserLocation | null;
}

/** Approximate surface distance in meters, scaling longitude by the midpoint latitude. */
export function distanceMeters(a: LngLat, b: LngLat): number {
  const cosLat = Math.cos(((a[1] + b[1]) * Math.PI) / 360);
  const dx = (b[0] - a[0]) * cosLat * METERS_PER_DEG;
  const dy = (b[1] - a[1]) * METERS_PER_DEG;
  return Math.hypot(dx, dy);
}

/** Returns the closest stop that has at least one bus route, or null if none. */
export function findNearestBusStop(
  from: LngLat,
  stops: readonly SelectedStop[],
): { stop: SelectedStop; distanceMeters: number } | null {
  let best: SelectedStop | null = null;
  let bestDist = Infinity;
  for (const stop of stops) {
    if (stop.routes.length === 0) continue;
    const d = distanceMeters(from, stop.coordinates);
    if (d < bestDist) {
      bestDist = d;
      best = stop;
    }
  }
  return best ? { stop: best, distanceMeters: bestDist } : null;
}

function accuracyPolygon(center: LngLat, radiusMeters: number): LngLat[][] {
  const [lng, lat] = center;
  const dLat = radiusMeters / METERS_PER_DEG;
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  const ring: LngLat[] = [];
  for (let i = 0; i <= ACCURACY_RING_STEPS; i++) {
    const angle = (i / ACCURACY_RING_STEPS) * Math.PI * 2;
    ring.push([lng + Math.cos(angle) * dLng, lat + Math.sin(angle) * dLat]);
  }
  return [ring];
}

function formatDistance(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.max(1, Math.round(meters))} m`;
}

function errorMessage(err: GeolocationPositionError): string {
  if (err.code === 1) return "Location permission denied. Allow access to try again.";
  if (err.code === 3) return "Location request timed out. Tap to try again.";
  return "Location is currently unavailable. Try again.";
}

/** Floating "nearest stop" button, user position dot with accuracy ring, and status messages. */
export function createLocateControl(map: any, options: LocateOptions): LocateControl {
  const btn = document.getElementById("locate-btn") as HTMLButtonElement;
  const label = btn.querySelector(".locate-label") as HTMLElement;
  const toast = document.getElementById("locate-toast")!;
  const toastText = document.getElementById("locate-toast-text")!;
  const toastClose = document.getElementById("locate-toast-close") as HTMLButtonElement;
  const live = document.getElementById("locate-live")!;

  const emptyCollection = { type: "FeatureCollection", features: [] };

  map.addSource("user-accuracy", { type: "geojson", data: emptyCollection });
  map.addSource("user-location", { type: "geojson", data: emptyCollection });

  const beforeStops = map.getLayer("stops") ? "stops" : undefined;
  map.addLayer(
    {
      id: "user-accuracy-fill",
      type: "fill",
      source: "user-accuracy",
      paint: {
        "fill-color": "#0070d2",
        "fill-opacity": 0.14,
      },
    },
    beforeStops,
  );
  map.addLayer(
    {
      id: "user-accuracy-line",
      type: "line",
      source: "user-accuracy",
      paint: {
        "line-color": "#0070d2",
        "line-opacity": 0.35,
        "line-width": 1.5,
      },
    },
    beforeStops,
  );

  map.addLayer({
    id: "user-location-halo",
    type: "circle",
    source: "user-location",
    paint: {
      "circle-radius": 11,
      "circle-color": "#0070d2",
      "circle-opacity": 0.22,
    },
  });
  map.addLayer({
    id: "user-location",
    type: "circle",
    source: "user-location",
    paint: {
      "circle-radius": 6.5,
      "circle-color": "#0070d2",
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2.5,
    },
  });

  let busStopsPromise: Promise<SelectedStop[]> | null = null;
  let busy = false;
  let lastLocation: UserLocation | null = null;
  let toastTimer = 0;

  function loadBusStops(): Promise<SelectedStop[]> {
    if (!busStopsPromise) {
      busStopsPromise = options.stops
        .catch(async () => {
          const res = await fetch("data/stops.geojson");
          if (!res.ok) throw new Error(`stops: HTTP ${res.status}`);
          const data: FeatureCollection<StopProps> = await res.json();
          map.getSource("stops")?.setData(data);
          return data;
        })
        .then((collection) => collection.features.map(stopFromFeature).filter((s) => s.routes.length > 0))
        .catch((err) => {
          busStopsPromise = null;
          throw err;
        });
    }
    return busStopsPromise;
  }

  function updateUserLayers(loc: UserLocation | null): void {
    const pointData = loc
      ? {
          type: "FeatureCollection",
          features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: loc.coordinates } }],
        }
      : emptyCollection;
    const ringData =
      loc && loc.accuracy > 0
        ? {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: {},
                geometry: { type: "Polygon", coordinates: accuracyPolygon(loc.coordinates, loc.accuracy) },
              },
            ],
          }
        : emptyCollection;
    map.getSource("user-location").setData(pointData);
    map.getSource("user-accuracy").setData(ringData);
  }

  function announce(text: string): void {
    live.textContent = "";
    window.setTimeout(() => {
      live.textContent = text;
    }, 20);
  }

  function hideToast(): void {
    window.clearTimeout(toastTimer);
    toastTimer = 0;
    toast.hidden = true;
  }

  function showError(message: string): void {
    window.clearTimeout(toastTimer);
    toastText.textContent = message;
    toast.hidden = false;
    announce(message);
    toastTimer = window.setTimeout(hideToast, TOAST_MS);
  }

  function setBusy(next: boolean): void {
    busy = next;
    btn.classList.toggle("is-busy", next);
    btn.setAttribute("aria-busy", String(next));
    label.textContent = next ? "Locating..." : "Nearest stop";
  }

  function frameUserAndStop(user: LngLat, stop: LngLat): void {
    const covered = options.coveredPadding();
    const { clientWidth, clientHeight } = map.getContainer();
    const maxPadX = Math.max(0, Math.floor((clientWidth - covered.left - covered.right - 80) / 2));
    const maxPadY = Math.max(0, Math.floor((clientHeight - covered.top - covered.bottom - 80) / 2));
    const padX = Math.min(56, maxPadX);
    const padding = {
      top: covered.top + Math.min(72, maxPadY),
      right: covered.right + padX,
      bottom: covered.bottom + Math.min(84, maxPadY),
      left: covered.left + padX,
    };

    const bounds = new maplibregl.LngLatBounds(user, user);
    bounds.extend(stop);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    map.fitBounds(bounds, {
      padding,
      maxZoom: FIT_MAX_ZOOM,
      duration: reducedMotion ? 0 : FIT_DURATION_MS,
    });
  }

  function locate(): void {
    if (busy) return;
    hideToast();

    if (!window.isSecureContext) {
      showError("Location needs a secure (HTTPS) connection.");
      return;
    }
    if (!("geolocation" in navigator) || !navigator.geolocation) {
      showError("Location isn't available in this browser.");
      return;
    }

    setBusy(true);
    announce("Finding your location");

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const coords: LngLat = [pos.coords.longitude, pos.coords.latitude];
          const accuracy = Number.isFinite(pos.coords.accuracy) && pos.coords.accuracy > 0 ? pos.coords.accuracy : 0;

          const maxBounds = map.getMaxBounds();
          if (maxBounds && !maxBounds.contains(coords)) {
            lastLocation = null;
            updateUserLayers(null);
            btn.classList.remove("is-located");
            showError("You're outside Metro Vancouver.");
            return;
          }

          let busStops: SelectedStop[];
          try {
            busStops = await loadBusStops();
          } catch {
            showError("Couldn't load stops. Tap to try again.");
            return;
          }

          const nearest = findNearestBusStop(coords, busStops);
          if (!nearest) {
            showError("No bus stops found nearby.");
            return;
          }

          lastLocation = { coordinates: coords, accuracy };
          updateUserLayers(lastLocation);
          btn.classList.add("is-located");

          selectStop(nearest.stop);
          frameUserAndStop(coords, nearest.stop.coordinates);
          announce(`Nearest stop: ${nearest.stop.name}, ${formatDistance(nearest.distanceMeters)} away`);
        } finally {
          setBusy(false);
        }
      },
      (err) => {
        setBusy(false);
        showError(errorMessage(err));
      },
      {
        enableHighAccuracy: true,
        timeout: GEO_TIMEOUT_MS,
        maximumAge: 0,
      },
    );
  }

  btn.addEventListener("click", locate);
  toastClose.addEventListener("click", hideToast);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !toast.hidden) hideToast();
  });

  return {
    locate,
    getLocation: () => lastLocation,
  };
}
