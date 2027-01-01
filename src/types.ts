export type LngLat = [number, number];

export interface PointFeature<P> {
  type: "Feature";
  geometry: { type: "Point"; coordinates: LngLat };
  properties: P;
}

export interface FeatureCollection<P> {
  type: "FeatureCollection";
  features: PointFeature<P>[];
}

export interface VehicleProps {
  route: string;
  headsign: string;
  vehicle: string;
  tripId: string | null;
  nextStop: string;
  delayMin: number | null;
  ageSec: number | null;
  bearing: number | null;
}

export interface Arrival {
  tripId: string;
  /** Same `vehicle` value as in /api/vehicles properties, or null when the trip has no live vehicle yet. */
  vehicle: string | null;
  headsign: string;
  /** Predicted arrival time (Unix timestamp, seconds). */
  time: number;
  /** Schedule deviation in seconds (positive = late, negative = early), or null. */
  delaySec: number | null;
  delayMin: number | null;
}

export interface ArrivalsResponse {
  stop: string;
  route: string;
  /** Feed timestamp (Unix timestamp, seconds). */
  updated: number;
  arrivals: Arrival[];
}

export interface StopProps {
  /** GTFS stop_id, as used by GTFS-Realtime (not the number on the sign, that's `code`). */
  id: string;
  name: string;
  code: string;
  /** Bus routes serving the stop. MapLibre turns this into a JSON string on rendered features. */
  routes: string[] | string;
}

export interface TrainProps {
  routeId: string;
  line: string;
  color: string;
  bearing: number;
  headsign: string;
  next: string;
  nextTime: string;
  disrupted: boolean;
}

export interface RapidRouteProps {
  routeId: string;
  route: string;
  long: string;
  rapid: boolean;
  color: string;
}

export interface RailShape {
  c: LngLat[];
  d: number[];
}

export interface RailPattern {
  route: string;
  shape: string;
  stops: string[];
  d: number[];
}

export type RailTripRow = [
  patternIndex: number,
  serviceId: string,
  headsign: string,
  times: number[],
];

export interface RailLineInfo {
  name: string;
  color: string;
}

export interface RailData {
  lines: Record<string, RailLineInfo>;
  shapes: Record<string, RailShape>;
  patterns: RailPattern[];
  trips: RailTripRow[];
  services: Record<string, string[]>;
  stopNames: Record<string, string>;
}

export interface RailAlert {
  routeIds: string[];
  effect: string;
  cause: string;
  header: string;
}

export interface AlertState {
  disrupted: Map<string, string[]>;
  notices: Map<string, number>;
}
