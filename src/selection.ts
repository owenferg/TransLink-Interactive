import type { LngLat } from "./types.js";

export interface SelectedStop {
  /** GTFS stop_id, as used by GTFS-Realtime. */
  id: string;
  /** The number on the stop's sign, used for texting 33333. */
  code: string;
  name: string;
  coordinates: LngLat;
  /** Bus routes serving the stop, matching `route` on vehicles from /api/vehicles. */
  routes: string[];
}

export interface Selection {
  readonly stop: SelectedStop | null;
  /** Always one of `stop.routes`, or null. */
  readonly route: string | null;
}

export type SelectionListener = (selection: Selection, previous: Selection) => void;

const NOTHING: Selection = { stop: null, route: null };
const listeners = new Set<SelectionListener>();
let current = NOTHING;

function update(next: Selection): void {
  const previous = current;
  current = next;
  for (const listener of [...listeners]) listener(next, previous);
}

export function getSelection(): Selection {
  return current;
}

/** Selects a stop and clears the route. Does nothing if the stop is already selected. */
export function selectStop(stop: SelectedStop): void {
  if (stop.id !== current.stop?.id) update({ stop, route: null });
}

/** Selects a route at the current stop, or null for none. Ignores routes that don't serve the stop. */
export function selectRoute(route: string | null): void {
  if (route === current.route) return;
  if (route !== null && !current.stop?.routes.includes(route)) return;
  update({ stop: current.stop, route });
}

export function toggleRoute(route: string): void {
  selectRoute(route === current.route ? null : route);
}

export function clearSelection(): void {
  if (current.stop) update(NOTHING);
}

/** Calls `listener` after every change (not right away). Returns a function that unsubscribes it. */
export function subscribe(listener: SelectionListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
