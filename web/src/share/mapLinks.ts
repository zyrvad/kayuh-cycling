/** Links that open the route in Google Maps and Apple Maps. Both work out their own path between the places. */
import { haversine, type LonLat } from "@kayuh/router";
import type { ShareRoute } from "./shareRoute.ts";

/** Google drops the rest when a link is opened on a phone (docs/ROUTE_PLAN.md). */
export const GOOGLE_MAX = 3;
/** Apple gives no limit. More than this many in one ride is hard to follow there anyway. */
export const APPLE_MAX = 10;
/** Places added for shape only: every one shows up as a stop, so no more than this. */
const SHAPE_MAX = 3;
/** Less than this off the direct line isn't worth a place. */
const OFF_LINE_M = 150;

export interface MapLink {
  url: string;
  /** How many of the rider's own stops are in it, and how many had to be left out. */
  stops: number;
  leftOut: number;
}

type P = { ll: LonLat; atM: number };

/** `n` of the stops, spread evenly over the list. */
function spread<T>(list: T[], n: number): T[] {
  if (list.length <= n) return list.slice();
  return Array.from({ length: n }, (_, i) => list[Math.round(((i + 1) * (list.length + 1)) / (n + 1)) - 1]);
}

/** Metres from `p` to the straight line a to b (flat maths, fine at this scale). */
function offLine(p: LonLat, a: LonLat, b: LonLat): number {
  const kx = 111_195 * Math.cos((p[1] * Math.PI) / 180), ky = 111_195;
  const bx = (b[0] - a[0]) * kx, by = (b[1] - a[1]) * ky, px = (p[0] - a[0]) * kx, py = (p[1] - a[1]) * ky;
  const l2 = bx * bx + by * by;
  const t = l2 ? Math.min(1, Math.max(0, (px * bx + py * by) / l2)) : 0;
  return Math.hypot(px - t * bx, py - t * by);
}

/** The stops, then the middle of each connector section, then wherever the route bulges furthest off the direct line. */
export function pickWaypoints(r: Pick<ShareRoute, "coords" | "cumM" | "start" | "end" | "stops" | "sections">, max: number): { points: P[]; leftOut: number } {
  const chosen: P[] = spread(r.stops, max);
  const leftOut = r.stops.length - chosen.length;
  const room = () => chosen.length < Math.min(max, Math.max(SHAPE_MAX, r.stops.length));
  const clear = (p: P) => [r.start, r.end, ...chosen].every((q) => haversine(...q.ll, ...p.ll) > OFF_LINE_M);
  const near = (m: number): P => {
    const i = r.cumM.reduce((b, v, j) => (Math.abs(v - m) < Math.abs(r.cumM[b] - m) ? j : b), 0);
    return { ll: r.coords[i], atM: r.cumM[i] };
  };

  for (const s of r.sections.slice().sort((a, b) => b.toM - b.fromM - (a.toM - a.fromM))) {
    if (!room()) break;
    const mid = near((s.fromM + s.toM) / 2);
    if (clear(mid)) chosen.push(mid);
  }
  while (room()) {
    const fixed = [r.start, ...chosen, r.end].sort((a, b) => a.atM - b.atM);
    let best: P | null = null, far = OFF_LINE_M, k = 0;
    for (let i = 1; i < r.coords.length - 1; i++) {
      while (k < fixed.length - 2 && fixed[k + 1].atM <= r.cumM[i]) k++;
      const d = offLine(r.coords[i], fixed[k].ll, fixed[k + 1].ll);
      if (d > far) { far = d; best = { ll: r.coords[i], atM: r.cumM[i] }; }
    }
    if (!best) break;
    chosen.push(best);
  }
  return { points: chosen.sort((a, b) => a.atM - b.atM), leftOut };
}

const latLon = ([lon, lat]: LonLat) => encodeURIComponent(`${lat.toFixed(5)},${lon.toFixed(5)}`);

export function googleLink(r: ShareRoute): MapLink {
  const { points, leftOut } = pickWaypoints(r, GOOGLE_MAX);
  const way = points.length ? `&waypoints=${points.map((p) => latLon(p.ll)).join("%7C")}` : "";
  return {
    url: `https://www.google.com/maps/dir/?api=1&origin=${latLon(r.start.ll)}&destination=${latLon(r.end.ll)}${way}&travelmode=bicycling`,
    stops: r.stops.length - leftOut, leftOut,
  };
}

export function appleLink(r: ShareRoute): MapLink {
  const { points, leftOut } = pickWaypoints(r, APPLE_MAX);
  return {
    url: `https://maps.apple.com/directions?source=${latLon(r.start.ll)}&destination=${latLon(r.end.ll)}${points.map((p) => `&waypoint=${latLon(p.ll)}`).join("")}&mode=cycling`,
    stops: r.stops.length - leftOut, leftOut,
  };
}

/** Said on the row, before the link is opened. */
export const leftOutText = (l: MapLink) =>
  (l.leftOut ? `Takes ${l.stops} stops, so ${l.leftOut} of your ${l.stops + l.leftOut} ${l.leftOut === 1 ? "is" : "are"} left out` : null);
