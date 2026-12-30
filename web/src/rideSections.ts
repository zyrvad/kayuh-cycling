/** What is left of a ride's stops and connector sections, for planning a new route part way through. Plain functions. */
import { cutLine, haversine, type LonLat } from "@kayuh/router";
import { makePath, nearestOnLine, pathLength } from "./connectors.ts";

/** A section still to ride: `after` counts from the start of the ride (0), then the ride's targets (1 is the first). */
export interface RideSection { after: number; name: string; line: LonLat[] }

const DONE_M = 60; // less than this left of a section isn't worth going back for

/** Index of the point of `coords` nearest to `ll` from `from` on; the first of them when the line passes it twice. */
function firstNearest(coords: LonLat[], ll: LonLat, from: number): number {
  let least = Infinity;
  for (let i = from; i < coords.length; i++) least = Math.min(least, haversine(...ll, ...coords[i]));
  for (let i = from; i < coords.length; i++) if (haversine(...ll, ...coords[i]) <= least + 15) return i;
  return from;
}

/**
 * The stops not reached yet and the destination, and the part of each section not ridden yet.
 * `idx` is how far along the planned `coords` the rider got, and `here` where they are now.
 */
export function leftToRide(ride: { coords: LonLat[]; idx: number; here: LonLat; targets: LonLat[]; sections: RideSection[] }): { targets: LonLat[]; sections: RideSection[] } {
  const { coords, idx, here, targets, sections } = ride;
  const last = targets.length - 1;
  const keep = targets.map((ll, i) => {
    if (i === last) return true;
    let best = 0, least = Infinity;
    coords.forEach((c, k) => { const d = haversine(...ll, ...c); if (d < least) { least = d; best = k; } });
    return best > idx;
  });
  const left: RideSection[] = [];
  let from = 0;
  for (const s of sections) {
    // Sections are ridden in order, so look for each one after the end of the one before.
    const start = firstNearest(coords, s.line[0], from);
    const end = firstNearest(coords, s.line[s.line.length - 1], start);
    from = end;
    if (idx >= end) continue;
    let line = s.line;
    if (idx > start) {
      const path = makePath(s.line);
      const got = nearestOnLine(path, coords[idx], (pathLength(path) * (idx - start)) / Math.max(1, end - start)).m;
      // Rejoin beside where the rider is now, not back where they left it.
      const at = Math.max(got, nearestOnLine(path, here, got).m);
      if (pathLength(path) - at < DONE_M) continue;
      line = cutLine(s.line, at, pathLength(path));
    }
    left.push({ ...s, after: keep.slice(0, s.after).filter(Boolean).length, line });
  }
  return { targets: targets.filter((_, i) => keep[i]), sections: left };
}
