/** Saving the planned route, and opening saved, shared and group routes in the planner, with their stop names. */
import { batch } from "@preact/signals";
import type { LonLat, RouteResult } from "@kayuh/router";
import { api, type GroupRideDetail, type NewRoute, type SavedRoute } from "./api.ts";
import { namedPoints, toPointNames } from "./pointNames.ts";
import { groupCap, loopKm, mode, nameUnnamed, pick, planKey, points, prefs, routeName, savedRouteId, screen, sharedName, type Mode } from "./state.ts";
import { encodePolyline } from "./util.ts";

export function toNewRoute(r: RouteResult): NewRoute {
  const pts = points.value.flatMap((p) => (p ? [p] : []));
  const loop = mode.value === "loop";
  return {
    name: routeName().slice(0, 80),
    mode: mode.value,
    profile: r.profile,
    // A loop is stored with its generated corners so it replays exactly.
    points: loop ? [pts[0].ll, ...r.vias, pts[0].ll] : pts.map((p) => p.ll),
    pointNames: toPointNames(loop ? [pts[0].label, ...r.vias.map(() => null), pts[0].label] : pts.map((p) => p.label)),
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

function open(m: Mode, r: { name: string; points: LonLat[]; pointNames?: (string | null)[] | null; distanceM: number }, savedId: string | null) {
  batch(() => {
    mode.value = m;
    points.value = namedPoints(r);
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

export function openSaved(r: Pick<SavedRoute, "id" | "mode" | "name" | "points" | "pointNames" | "distanceM">) {
  // Saved loops carry their corners as stops, so every saved route replays as a fixed A-to-B.
  open(r.mode === "freeform" ? "freeform" : "ab", r, r.id || null);
}

export function openGroupRoute(ride: Pick<GroupRideDetail, "title" | "meet" | "route" | "strictestCapMinutes">) {
  const { points: pts, pointNames, name, distanceM } = ride.route;
  const names: (string | null)[] = pointNames?.length === pts.length ? pointNames.slice() : pts.map(() => null);
  // Everyone starts at the meeting point, so it names the start when the planner didn't.
  names[0] ??= toPointNames([ride.meet.name])[0];
  open("ab", { name, points: pts, pointNames: names, distanceM }, null);
  groupCap.value = ride.strictestCapMinutes;
  sharedName.value = ride.title;
}
