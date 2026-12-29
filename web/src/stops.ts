/** The stop list and which row of it is being filled in. Plain functions, so they can be tested without a screen. */
import type { LonLat } from "@kayuh/router";

export interface PlanPoint { ll: LonLat; label: string }
export type PlanPoints = (PlanPoint | null)[];

/**
 * What the next search result or map tap fills in:
 * `set` an existing slot, `insert` a new stop before `at`, or `extend` past the end (freeform, over and over).
 * A new stop lives here and not in the list until it has a place, so the list is never half filled.
 */
export type Target = { kind: "set" | "insert"; at: number } | { kind: "extend" };

/** The one active row: what the rider picked, or else the first empty start or destination. */
export function activeTarget(points: PlanPoints, pick: Target | null): Target | null {
  if (pick) return pick;
  const empty = points.findIndex((p) => !p);
  return empty >= 0 ? { kind: "set", at: empty } : null;
}

/** False for an empty start or destination: the route can't do without it, so there is nothing to go back to. */
export const canCancel = (points: PlanPoints, t: Target | null) => !!t && (t.kind !== "set" || !!points[t.at]);

export interface Row {
  point: PlanPoint | null;
  /** Index in the list, or null for the new stop that has no place yet. */
  at: number | null;
  active: boolean;
}

const draftAt = (points: PlanPoints, t: Target | null) => (t?.kind === "insert" ? t.at : t?.kind === "extend" ? points.length : -1);

/** The rows to show: the list, plus the new stop where it will go. */
export function rowsOf(points: PlanPoints, t: Target | null): Row[] {
  const rows: Row[] = points.map((point, at) => ({ point, at, active: t?.kind === "set" && t.at === at }));
  const d = draftAt(points, t);
  if (d >= 0) rows.splice(d, 0, { point: null, at: null, active: true });
  return rows;
}

/** Put a place in the target. Returns the new list and where the place ended up. */
export function fill(points: PlanPoints, t: Target, p: PlanPoint): { points: PlanPoints; at: number } {
  const next = points.slice();
  if (t.kind === "set") next[t.at] = p;
  else next.splice(draftAt(points, t), 0, p);
  return { points: next, at: t.kind === "set" ? t.at : draftAt(points, t) };
}

/** Remove a place. A route keeps two slots, so with only a start and an end the slot is emptied instead. */
export function removeAt(points: PlanPoints, pick: Target | null, i: number): { points: PlanPoints; pick: Target | null } {
  const next = points.slice();
  const emptied = next.length <= 2;
  if (emptied) next[i] = null;
  else next.splice(i, 1);
  if (!pick || pick.kind === "extend") return { points: next, pick };
  if (pick.kind === "set" && pick.at === i) return { points: next, pick: null };
  return { points: next, pick: !emptied && pick.at > i ? { ...pick, at: pick.at - 1 } : pick };
}

/** Move a row (as shown, new stop included) to another slot; the others keep their order. */
export function moveRow(points: PlanPoints, pick: Target | null, from: number, to: number): { points: PlanPoints; pick: Target | null } {
  if (pick?.kind === "extend") {
    const next = points.slice();
    next.splice(Math.min(to, next.length), 0, ...next.splice(from, 1));
    return { points: next, pick };
  }
  const rows = rowsOf(points, pick);
  rows.splice(to, 0, ...rows.splice(from, 1));
  const at = rows.findIndex((r) => r.active);
  return { points: rows.filter((r) => r.at !== null).map((r) => r.point), pick: pick && at >= 0 ? { ...pick, at } : pick };
}
