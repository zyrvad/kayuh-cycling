/** Saving the planned route, and opening saved, shared and group routes in the planner, with their stop names. */
import { batch } from "@preact/signals";
import { simplifyLine, type LonLat, type RouteResult } from "@kayuh/router";
import { api, type GroupRideDetail, type NewRoute, type RouteSection, type SavedRoute } from "./api.ts";
import { namedPoints, toPointNames } from "./pointNames.ts";
import { groupCap, loopKm, mode, nameUnnamed, pick, planKey, points, prefs, routeName, routeSections, savedRouteId, screen, sections, sharedName, type Mode } from "./state.ts";
import { newKey, type PlanSection } from "./stops.ts";
import { decodePolyline, encodePolyline } from "./util.ts";

/** The server's limit for one section's line. */
const MAX_LINE = 4000;

export function toRouteSections(list: PlanSection[]): RouteSection[] {
  return list.map(({ after, name, id, line }) => {
    let text = encodePolyline(line);
    for (let tol = 2; text.length > MAX_LINE; tol *= 2) text = encodePolyline(simplifyLine(line, tol));
    return { after, name: name.slice(0, 80), ...(id ? { id } : {}), line: text };
  });
}

/** Sections of a saved route, for the planner. Anything that doesn't fit the points is put right or left out. */
export function fromRouteSections(list: RouteSection[] | null | undefined, points: number): PlanSection[] {
  let least = 0;
  return points < 2 ? [] : (list ?? []).flatMap(({ after, name, id, line }) => {
    const coords = decodePolyline(line);
    if (coords.length < 2) return [];
    least = Math.min(points - 2, Math.max(least, after));
    return [{ key: newKey(), after: least, name, id, line: coords }];
  });
}

export function toNewRoute(r: RouteResult): NewRoute {
  const pts = points.value.flatMap((p) => (p ? [p] : []));
  const loop = mode.value === "loop";
  const along = toRouteSections(routeSections.value);
  return {
    name: routeName().slice(0, 80),
    mode: mode.value,
    profile: r.profile,
    // A loop is stored with its generated corners so it replays exactly.
    points: loop ? [pts[0].ll, ...r.vias, pts[0].ll] : pts.map((p) => p.ll),
    pointNames: toPointNames(loop ? [pts[0].label, ...r.vias.map(() => null), pts[0].label] : pts.map((p) => p.label)),
    ...(along.length ? { sections: along } : {}),
    prefs: prefs.value,
    distanceM: Math.round(r.distanceM),
    timeS: Math.round(r.timeS),
    tierM: r.tierM.map(Math.round),
    legs: r.legs.length,
    polyline: encodePolyline(r.coords),
  };
}

export async function ensureSaved(r: RouteResult): Promise<string> {
  if (savedRouteId.value) return savedRouteId.value;
  const key = planKey.value;
  const { id } = await api.saveRoute(toNewRoute(r));
  // Only claim "Saved" if the stops didn't change while it was saving.
  if (planKey.value === key) savedRouteId.value = id;
  return id;
}

function open(m: Mode, r: { name: string; points: LonLat[]; pointNames?: (string | null)[] | null; sections?: RouteSection[] | null; distanceM: number }, savedId: string | null) {
  batch(() => {
    mode.value = m;
    points.value = namedPoints(r);
    sections.value = fromRouteSections(r.sections, r.points.length);
    pick.value = null;
    // Whoever opens a shared route or a group ride sets these again afterwards.
    sharedName.value = null;
    groupCap.value = null;
    loopKm.value = Math.max(4, Math.round(r.distanceM / 1000));
  });
  savedRouteId.value = savedId;
  screen.value = "plan";
  nameUnnamed();
}

export function openSaved(r: Pick<SavedRoute, "id" | "mode" | "name" | "points" | "pointNames" | "sections" | "distanceM">) {
  // Saved loops carry their corners as stops, so every saved route replays as a fixed A-to-B.
  open(r.mode === "freeform" ? "freeform" : "ab", r, r.id || null);
}

export function openGroupRoute(ride: Pick<GroupRideDetail, "title" | "meet" | "route" | "strictestCapMinutes">) {
  const { points: pts, pointNames, sections: along, name, distanceM } = ride.route;
  const names: (string | null)[] = pointNames?.length === pts.length ? pointNames.slice() : pts.map(() => null);
  // Everyone starts at the meeting point, so it names the start when the planner didn't.
  names[0] ??= toPointNames([ride.meet.name])[0];
  open("ab", { name, points: pts, pointNames: names, sections: along, distanceM }, null);
  groupCap.value = ride.strictestCapMinutes;
  sharedName.value = ride.title;
}
