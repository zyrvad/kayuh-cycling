/** The route to share, from the planner or from a saved route (which is planned again first). */
import type { LonLat, RouteResult } from "@kayuh/router";
import type { SavedRoute } from "../api.ts";
import { planSaved } from "../gpxExport.ts";
import { pinName, placeName } from "../places.ts";
import { namedPoints, UNNAMED } from "../pointNames.ts";
import { cap, mode, points, routeName, routeSections } from "../state.ts";
import { decodePolyline } from "../util.ts";
import { movedEnds, type ShareSource } from "./shareRoute.ts";

type Named = { ll: LonLat; label: string };

/** Points nobody named get the nearest landmark, as when a route is opened. The start stays unnamed, so it is hidden. */
async function fillNames(list: Named[]): Promise<Named[]> {
  const out = list.slice();
  for (let i = 1; i < out.length; i++) {
    if (out[i].label !== UNNAMED) continue;
    const label = await pinName(out[i].ll, out.map((p) => p.label)).catch(() => UNNAMED);
    out[i] = { ...out[i], label };
  }
  return out;
}

export async function fromPlanner(route: RouteResult): Promise<ShareSource> {
  const pts = points.peek().flatMap((p) => (p ? [{ ll: p.ll, label: p.label }] : []));
  return {
    name: routeName(), route, capMinutes: cap.peek(),
    // A suggested loop is its start only: the corners were made up by the planner.
    points: mode.peek() === "loop" ? pts.slice(0, 1) : await fillNames(pts),
    sections: routeSections.peek().map(({ after, name, line }) => ({ after, name, line })),
  };
}

export async function fromSaved(saved: SavedRoute): Promise<ShareSource> {
  const route = await planSaved(saved);
  const pts = namedPoints(saved).flatMap((p) => (p ? [{ ll: p.ll, label: p.label }] : []));
  return {
    name: saved.name, route, capMinutes: cap.peek(),
    points: saved.mode === "loop" ? pts.slice(0, 1) : await fillNames(pts),
    sections: (saved.sections ?? []).map(({ after, name, line }) => ({ after, name, line: decodePolyline(line) })),
  };
}

export interface Areas { start: string | null; end: string | null }

/** What the hidden start and end are near. Looked up from where they were moved to, never from the real place. */
export async function areasOf(src: ShareSource): Promise<Areas> {
  const at = movedEnds(src);
  const find = (ll: LonLat | null) => (ll ? placeName(ll).catch(() => null) : Promise.resolve(null));
  const [start, end] = await Promise.all([find(at.start), find(at.end)]);
  return { start, end };
}
