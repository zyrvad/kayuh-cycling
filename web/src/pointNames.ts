/** Names for the points of a route: which are worth saving, and what to show when a route is opened again. */
import type { LonLat } from "@kayuh/router";
import type { PlanPoint, PlanPoints } from "./stops.ts";

/** A point nobody has named yet. places.ts swaps it for the nearest landmark. */
export const UNNAMED = "Dropped pin";
const BACK_TO_START = "Back to start";
/** The server keeps up to 80 characters per name. */
const MAX_NAME = 80;

/** Labels that say nothing about where a place is. */
const GENERIC = /^(my location|near my location|dropped pin|here|start|end|finish|destination|stop \d+|loop start|loop point \d+|back to start)$/i;
export const isGeneric = (label: string) => !label.trim() || GENERIC.test(label.trim());

/** `pointNames` for a route being saved: generic labels go as null, so "My location" never ends up in a shared route. */
export const toPointNames = (labels: (string | null | undefined)[]): (string | null)[] =>
  labels.map((l) => (l && !isGeneric(l) ? l.trim().slice(0, MAX_NAME) : null));

/** "HDB rack · S821302 (sheltered)" → "HDB rack (sheltered)": rack codes mean nothing to a rider. */
export const parkingLabel = (name: string) => name.replace(/\s*·\s*S?\d+([_-]\w+)?(?=\s*\(|$)/, "").trim();

const same = (a: LonLat, b: LonLat) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

/**
 * The points of a saved route with their names. Older routes have none: their ends are taken from the route's own
 * name ("A → B", "12 km loop from A") when it has them, and the rest are left UNNAMED for the nearest landmark.
 */
export function namedPoints(r: { name: string; points: LonLat[]; pointNames?: (string | null)[] | null }): PlanPoints {
  const names = r.pointNames?.length === r.points.length ? r.pointNames : [];
  const parts = r.name.split("→").map((s) => s.trim());
  const from = parts.length === 2 ? parts[0] : r.name.match(/^\d+ km loop from (.+)$/)?.[1];
  const to = parts.length === 2 ? parts[1] : undefined;
  const last = r.points.length - 1;
  const useful = (s?: string | null) => (s && !isGeneric(s) ? s : undefined);
  return r.points.map((ll, i): PlanPoint => {
    if (i === last && i > 0 && same(ll, r.points[0])) return { ll, label: BACK_TO_START };
    return { ll, label: useful(names[i]) ?? (i === 0 ? useful(from) : i === last ? useful(to) : undefined) ?? UNNAMED };
  });
}
