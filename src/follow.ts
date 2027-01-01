import { getSelectedBus, subscribeSelectedBus } from "./arrivals.js";
import { getSelection, subscribe } from "./selection.js";
import type { StopPanel } from "./stop-panel.js";
import type { LngLat, PointFeature, VehicleProps } from "./types.js";

declare const maplibregl: any;

/** Closest zoom, so a bus pulling up to the stop still has the streets around it in view. */
const MAX_ZOOM = 16;
const TILE_SIZE = 512;
const FIT_MS = 700;
/** Space between the stop or bus and whatever is next to the free part of the map, in pixels. */
const MARGIN = 32;
/** The round map buttons down the right side on phones. */
const BUTTON_COLUMN = 60;
/** Something that would leave less free map than this is ignored, e.g. the open legend on a phone. */
const MIN_FREE = 150;
/** Smaller changes than these aren't worth moving the map for. */
const MIN_SHIFT = 10;
const MIN_ZOOM_CHANGE = 0.05;

/** Event data that tells this module's map moves from everyone else's. */
const FOLLOW_MOVE = { mover: "follow" };

interface Edges {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** A north-up camera, with its centre in Mercator units (0 to 1). */
interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface Glide {
  duration: number;
  easing: (t: number) => number;
}

export interface BusFollower {
  /** Takes the buses' new positions, which they are about to glide to. */
  busesMoving(features: PointFeature<VehicleProps>[], glide: Glide): void;
}

const easeOut = (t: number) => 1 - (1 - t) ** 3;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const pixelsAt = (zoom: number) => TILE_SIZE * 2 ** zoom;

/** Keeps the selected stop and bus in view together, until the user moves the map themselves. */
export function createBusFollower(map: any, coveredPadding: StopPanel["coveredPadding"]): BusFollower {
  const button = document.getElementById("follow-bus") as HTMLButtonElement;
  const legend = document.getElementById("legend")!;
  const brand = document.querySelector(".brand")!;
  const container: HTMLElement = map.getContainer();

  let positions = new Map<string, LngLat>();
  let following = false;
  let lastBus: string | null = null;
  /** Where the map was last sent, or null once anything else has moved it. */
  let target: Camera | null = null;
  let userMoving = false;
  let frame = 0;
  let glide: Glide | null = null;
  let glideEnd = 0;
  let size = { width: container.clientWidth, height: container.clientHeight };

  function busPosition(): LngLat | null {
    const bus = getSelectedBus();
    const position = bus === null ? undefined : positions.get(bus);
    return position && map.getMaxBounds().contains(position) ? position : null;
  }

  /** How far in from each edge the map is covered, by the panel and everything floating on it. */
  function coveredEdges(): Edges {
    const { width, height } = size;
    const edges = coveredPadding();
    if (edges.bottom) edges.right = Math.max(edges.right, BUTTON_COLUMN);
    for (const element of [brand, legend]) {
      const rect = element.getBoundingClientRect();
      const freeWidth = width - edges.left - edges.right;
      const freeHeight = height - edges.top - edges.bottom;
      // Give up the strip along whichever edge loses the least map
      const strips = [
        { edge: "top", to: rect.bottom, free: freeHeight, length: freeWidth },
        { edge: "bottom", to: height - rect.top, free: freeHeight, length: freeWidth },
        { edge: "left", to: rect.right, free: freeWidth, length: freeHeight },
      ] as const;
      const options = strips
        .map((s) => ({ ...s, lost: Math.max(0, s.to - edges[s.edge]) }))
        .filter((s) => s.free - s.lost >= MIN_FREE)
        .sort((a, b) => a.lost * a.length - b.lost * b.length);
      if (options[0]) edges[options[0].edge] += options[0].lost;
    }
    return edges;
  }

  function cameraFor(stop: LngLat, bus: LngLat): Camera {
    const { width, height } = size;
    const edges = coveredEdges();
    const freeWidth = width - edges.left - edges.right;
    const freeHeight = height - edges.top - edges.bottom;
    const fitWidth = freeWidth - 2 * Math.min(MARGIN, freeWidth / 4);
    const fitHeight = freeHeight - 2 * Math.min(MARGIN, freeHeight / 4);
    // From the middle of the free part of the map to the middle of the whole map
    const offsetX = width / 2 - (edges.left + freeWidth / 2);
    const offsetY = height / 2 - (edges.top + freeHeight / 2);

    const a = maplibregl.MercatorCoordinate.fromLngLat(stop);
    const b = maplibregl.MercatorCoordinate.fromLngLat(bus);
    const scale = Math.min(fitWidth / Math.abs(a.x - b.x), fitHeight / Math.abs(a.y - b.y));
    const fitted = Math.min(MAX_ZOOM, Math.log2(scale / TILE_SIZE));

    // The map can't leave its bounds, so near their edge it may stop short of the centre asked for
    const maxBounds = map.getMaxBounds();
    const min = maplibregl.MercatorCoordinate.fromLngLat(maxBounds.getNorthWest());
    const max = maplibregl.MercatorCoordinate.fromLngLat(maxBounds.getSouthEast());
    const minZoom = Math.log2(Math.max(width / (max.x - min.x), height / (max.y - min.y)) / TILE_SIZE);
    const cameraAt = (zoom: number): Camera => {
      const px = pixelsAt(zoom);
      const halfWidth = width / 2 / px;
      const halfHeight = height / 2 / px;
      // Centred between the two, but never so far over that the stop leaves the free part of the map
      const reachX = fitWidth / 2 / px;
      const reachY = fitHeight / 2 / px;
      const x = clamp((a.x + b.x) / 2, a.x - reachX, a.x + reachX) + offsetX / px;
      const y = clamp((a.y + b.y) / 2, a.y - reachY, a.y + reachY) + offsetY / px;
      return {
        x: clamp(x, min.x + halfWidth, max.x - halfWidth),
        y: clamp(y, min.y + halfHeight, max.y - halfHeight),
        zoom,
      };
    };
    const showsStop = ({ x, y, zoom }: Camera) => {
      const left = (a.x - x) * pixelsAt(zoom) + width / 2;
      const top = (a.y - y) * pixelsAt(zoom) + height / 2;
      return left >= edges.left && left <= width - edges.right && top >= edges.top && top <= height - edges.bottom;
    };

    const first = cameraAt(Math.max(fitted, minZoom));
    // If that leaves the stop covered, the stop matters more than the bus
    for (let camera = first; camera.zoom <= MAX_ZOOM; camera = cameraAt(camera.zoom + 0.1)) {
      if (showsStop(camera)) return camera;
    }
    return first;
  }

  function fit(): void {
    const { stop } = getSelection();
    const bus = busPosition();
    if (!following || !stop || !bus) return;

    const camera = cameraFor(stop.coordinates, bus);
    if (target) {
      const shift = Math.hypot(camera.x - target.x, camera.y - target.y) * pixelsAt(camera.zoom);
      if (shift < MIN_SHIFT && Math.abs(camera.zoom - target.zoom) < MIN_ZOOM_CHANGE) return;
    }

    // Arrive together with the bus while it glides, also when the sheet changes size on the way
    const gliding = glideEnd - performance.now();
    const options = glide ?? {
      duration: Math.max(FIT_MS, gliding),
      easing: map.isMoving() ? easeOut : easeInOut,
    };
    target = camera;
    const center = new maplibregl.MercatorCoordinate(camera.x, camera.y).toLngLat();
    map.easeTo({ center, zoom: camera.zoom, bearing: 0, pitch: 0, ...options }, FOLLOW_MOVE);
  }

  // Waits for the next frame, when the panel has its new size and the buses start to glide
  function scheduleFit(): void {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      fit();
      glide = null;
    });
  }

  function updateButton(): void {
    const hidden = following || !busPosition();
    if (hidden && document.activeElement === button) map.getCanvas().focus({ preventScroll: true });
    button.hidden = hidden;
  }

  function setFollowing(next: boolean): void {
    following = next;
    updateButton();
    if (next) scheduleFit();
  }

  function pause(): void {
    target = null;
    if (following) setFollowing(false);
  }

  subscribe(() => {
    lastBus = null;
  });
  subscribeSelectedBus((bus) => {
    // The same bus coming back after a gap leaves the map the way the user had it
    if (bus !== null && bus !== lastBus) {
      lastBus = bus;
      setFollowing(!userMoving);
    } else {
      setFollowing(following);
    }
  });
  button.addEventListener("click", () => setFollowing(true));

  map.on("movestart", (e: any) => {
    userMoving = Boolean(e.originalEvent);
    if (e.mover === FOLLOW_MOVE.mover) return;
    target = null;
    const resized = container.clientWidth !== size.width || container.clientHeight !== size.height;
    if (e.mover === "stop-panel") scheduleFit();
    else if (!resized) pause();
  });
  map.on("move", (e: any) => {
    if (e.originalEvent) pause();
  });
  map.on("moveend", () => {
    userMoving = false;
  });
  map.on("resize", () => {
    size = { width: container.clientWidth, height: container.clientHeight };
    target = null;
    scheduleFit();
  });

  const observer = new ResizeObserver(scheduleFit);
  observer.observe(document.getElementById("stop-panel")!);
  observer.observe(legend);

  return {
    busesMoving(features, nextGlide) {
      positions = new Map(features.map((f) => [f.properties.vehicle, f.geometry.coordinates]));
      glide = nextGlide;
      glideEnd = performance.now() + nextGlide.duration;
      updateButton();
      scheduleFit();
    },
  };
}
