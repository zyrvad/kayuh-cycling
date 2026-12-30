/**
 * The route list (places, and sections of park connectors between them) and which row of it is being filled in.
 * Plain functions, so they can be tested without a screen.
 */
import { haversine, orientSection, type LonLat } from "@kayuh/router";

export interface PlanPoint {
  ll: LonLat;
  label: string;
  /** Not chosen by the rider: the end of the connector section with this key, which starts or finishes the ride. */
  auto?: number;
}
export type PlanPoints = (PlanPoint | null)[];

/** A stretch of a park connector to ride between two places. Saved as api.ts RouteSection. */
export interface PlanSection {
  /** Its own number for as long as the planner is open, so it can be followed as the list changes. */
  key: number;
  /** Comes after this point: 0 to points.length - 2, never decreasing along the list. */
  after: number;
  name: string;
  /** Connector id, only a hint: it may not exist after a rebuild. */
  id?: string;
  /** In riding direction. */
  line: LonLat[];
  /** The rider chose the direction, so it isn't turned round to suit its neighbours. */
  kept?: boolean;
  /** Named places where it starts and ends, if there are any. */
  from?: string;
  to?: string;
}

let lastKey = 0;
export const newKey = () => ++lastKey;

/**
 * What the next search result or map tap fills in:
 * `set` an existing slot, `insert` a new stop before `at`, or `extend` past the end (freeform, over and over).
 * A new stop lives here and not in the list until it has a place, so the list is never half filled.
 * `below` is how many sections sit between the new stop and the point after it (none if left out).
 */
export type Target = { kind: "set"; at: number } | { kind: "insert"; at: number; below?: number } | { kind: "extend" };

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
  /** Index in the points, or null for the new stop that has no place yet, and for a section. */
  at: number | null;
  active: boolean;
  section?: PlanSection;
}

/** The rows to show: places and sections in riding order, plus the new stop where it will go. */
export function rowsOf(points: PlanPoints, t: Target | null, sections: PlanSection[] = []): Row[] {
  const rows: Row[] = [];
  const draft: Row = { point: null, at: null, active: true };
  points.forEach((point, at) => {
    if (t?.kind === "insert" && t.at === at) rows.splice(rows.length - (t.below ?? 0), 0, draft);
    rows.push({ point, at, active: t?.kind === "set" && t.at === at });
    for (const section of sections) if (section.after === at) rows.push({ point: null, at: null, active: false, section });
  });
  if (t?.kind === "extend" || (t?.kind === "insert" && t.at >= points.length)) rows.push(draft);
  return rows;
}

export interface List { points: PlanPoints; pick: Target | null; sections: PlanSection[] }

const isPoint = (r: Row) => !r.section && r.at !== null;

/** Rows back to a list. A section always lies between two places: one left outside them goes just inside. */
function listOf(all: Row[], pick: Target | null): List & { rows: Row[] } {
  const first = all.findIndex(isPoint), last = all.length - 1 - all.slice().reverse().findIndex(isPoint);
  const early = all.filter((r, i) => r.section && i < first), late = all.filter((r, i) => r.section && i > last);
  const rows = all.flatMap((r, i) => {
    if (early.includes(r) || late.includes(r)) return [];
    if (first === last) return [r];
    return i === first ? [r, ...early] : i === last ? [...late, r] : [r];
  });
  const points: PlanPoints = [], sections: PlanSection[] = [];
  let setAt = -1, draftAt = -1, below = 0;
  for (const r of rows) {
    if (r.section) {
      const after = points.length - 1;
      sections.push(r.section.after === after ? r.section : { ...r.section, after });
      if (draftAt === points.length) below++;
    } else if (r.at === null) draftAt = points.length;
    else {
      if (r.active) setAt = points.length;
      points.push(r.point);
    }
  }
  const next: Target | null = pick?.kind === "set" ? (setAt >= 0 ? { kind: "set", at: setAt } : null)
    : pick?.kind === "insert" ? { kind: "insert", at: draftAt, ...(below ? { below } : {}) } : pick;
  return { points, pick: next, sections, rows };
}

/** The rows that can be moved. The "keep extending" row stays at the end by itself, so it isn't one of them. */
const movable = (points: PlanPoints, pick: Target | null, sections: PlanSection[]) =>
  rowsOf(points, pick?.kind === "extend" ? null : pick, sections);

const list = ({ points, pick, sections }: List): List => ({ points, pick, sections });

/** Put a place in the target. Returns the new list and where the place ended up. */
export function fill(points: PlanPoints, t: Target, p: PlanPoint, sections: PlanSection[] = []): { points: PlanPoints; at: number; sections: PlanSection[] } {
  const end = points.length - 1;
  // Extending a ride that finished at the end of a connector only because nothing came after it: now something does.
  const to: Target = t.kind === "extend" && points[end]?.auto !== undefined ? { kind: "set", at: end } : t;
  if (to.kind === "set") return { points: points.map((x, i) => (i === to.at ? p : x)), at: to.at, sections };
  if (to.kind === "extend") return { points: [...points, p], at: points.length, sections };
  const next = listOf(rowsOf(points, to, sections).map((r) => (r.active ? { point: p, at: -1, active: false } : r)), null);
  return { points: next.points, at: next.points.indexOf(p), sections: next.sections };
}

/** Remove a place. A route keeps two slots, so with only a start and an end the slot is emptied instead. */
export function removeAt(points: PlanPoints, pick: Target | null, i: number, sections: PlanSection[] = []): List {
  const keep = pick?.kind === "set" && pick.at === i ? null : pick;
  if (points.length <= 2) return { points: points.map((p, at) => (at === i ? null : p)), pick: keep, sections };
  return list(listOf(movable(points, keep, sections).filter((r) => r.at !== i), keep));
}

/** Remove a connector section. */
export function removeSectionAt(points: PlanPoints, pick: Target | null, key: number, sections: PlanSection[]): List {
  return list(listOf(movable(points, pick, sections).filter((r) => r.section?.key !== key), pick));
}

/** Move a row (as shown, new stop included) to another slot; the others keep their order. `row` is where it ended up. */
export function moveRow(points: PlanPoints, pick: Target | null, from: number, to: number, sections: PlanSection[] = []): List & { row: number } {
  const rows = movable(points, pick, sections);
  const moved = rows[from];
  rows.splice(Math.min(to, rows.length - 1), 0, ...rows.splice(from, 1));
  const next = listOf(rows, pick);
  return { ...list(next), row: next.rows.indexOf(moved) };
}

/** Where one press of an arrow key takes a row: the nearest slot that way that changes the list, or null at the end. */
export function stepRow(points: PlanPoints, pick: Target | null, from: number, dir: 1 | -1, sections: PlanSection[] = []): number | null {
  const same = (l: List) => {
    const a = movable(points, pick, sections), b = movable(l.points, l.pick, l.sections);
    return a.every((r, i) => r.point === b[i].point && r.section?.key === b[i].section?.key && r.active === b[i].active);
  };
  const count = movable(points, pick, sections).length;
  for (let to = from + dir; to >= 0 && to < count; to += dir) if (!same(moveRow(points, pick, from, to, sections))) return to;
  return null;
}

/** A section ridden the other way. */
export const flip = (s: PlanSection): PlanSection => ({ ...s, line: s.line.slice().reverse(), from: s.to, to: s.from });

/** The whole route the other way round: places, sections, and the direction each one is ridden. */
export function reverseList(points: PlanPoints, sections: PlanSection[]): { points: PlanPoints; sections: PlanSection[] } {
  return {
    points: points.slice().reverse(),
    sections: sections.map((s) => ({ ...flip(s), after: Math.max(0, points.length - 2 - s.after) })).reverse(),
  };
}

const gap = (a: LonLat, b: LonLat) => haversine(...a, ...b);
const startOf = (s: PlanSection) => s.line[0];
const endOf = (s: PlanSection) => s.line[s.line.length - 1];

/** The line in the better direction between two places, either of which may not be known yet. */
export function orientBetween(line: LonLat[], prev: LonLat | null, next: LonLat | null): LonLat[] {
  if (prev) return orientSection(line, prev, next);
  return next ? orientSection(line, next).reverse() : line.slice();
}

/** What comes just before and after a section. A filled-in start or destination is no guide: it only follows its section. */
function around(rows: Row[], i: number): { prev: LonLat | null; next: LonLat | null; ids: string } {
  const line = rows[i].section!.line, mid = line[line.length >> 1];
  const at = (r: Row | undefined, before: boolean): [LonLat | null, string] => {
    if (r?.section) {
      const s = startOf(r.section), e = endOf(r.section);
      return [before ? e : r.section.kept || gap(mid, s) <= gap(mid, e) ? s : e, `#${r.section.key}`];
    }
    return r?.point && r.point.auto === undefined ? [r.point.ll, String(r.point.ll)] : [null, ""];
  };
  const [prev, a] = at(rows[i - 1], true), [next, b] = at(rows[i + 1], false);
  return { prev, next, ids: `${a}>${b}` };
}

const sectionStart = (s: PlanSection): PlanPoint => ({ ll: startOf(s), label: s.from ?? `Start of ${s.name}`, auto: s.key });
const sectionEnd = (s: PlanSection): PlanPoint => ({ ll: endOf(s), label: s.to ?? `End of ${s.name}`, auto: s.key });

/**
 * After the list has changed: turn each section to suit the places now either side of it (unless the rider chose its
 * direction), and keep a start or destination that is only the end of a section on the end of its section.
 */
export function settle(was: { points: PlanPoints; sections: PlanSection[] }, points: PlanPoints, sections: PlanSection[]): { points: PlanPoints; sections: PlanSection[] } {
  const old = rowsOf(was.points, null, was.sections);
  const oldIds = new Map(old.flatMap((r, i) => (r.section ? [[r.section.key, around(old, i).ids] as const] : [])));
  const rows = rowsOf(points, null, sections);
  rows.forEach((r, i) => {
    if (!r.section || r.section.kept) return;
    const { prev, next, ids } = around(rows, i);
    if (oldIds.get(r.section.key) === ids) return;
    if (gap(orientBetween(r.section.line, prev, next)[0], startOf(r.section)) > 0.5) rows[i] = { ...r, section: flip(r.section) };
  });
  const last = rows.length - 1;
  const place = (r: Row, i: number): PlanPoint | null => {
    const p = r.point;
    if (p?.auto === undefined) return p;
    const s = i === 0 ? rows[1]?.section : i === last ? rows[last - 1]?.section : undefined;
    // Its section is gone, and so is the reason for it. If the section only moved away, it is an ordinary place now.
    if (!s) return (i === 0 || i === last) && !sections.some((x) => x.key === p.auto) ? null : { ll: p.ll, label: p.label };
    const e = i === 0 ? sectionStart(s) : sectionEnd(s);
    return p.auto === e.auto && p.label === e.label && gap(p.ll, e.ll) < 0.5 ? p : e;
  };
  return { points: rows.flatMap((r, i) => (r.section ? [] : [place(r, i)])), sections: rows.flatMap((r) => (r.section ? [r.section] : [])) };
}

/** Where a new section would go, and which way it would be ridden. */
export interface Slot {
  /** Row it goes in front of. */
  row: number;
  line: LonLat[];
  /** Freeform: goes past the last place, and the ride then finishes at the end of it. */
  append: boolean;
}

/**
 * The gap in the list where a section adds the least (straight-line) detour. A start or destination that is empty, or
 * only there because of another section, costs nothing to move. In freeform it may also carry on from the last place.
 */
export function bestSlot(points: PlanPoints, sections: PlanSection[], line: LonLat[], freeform = false): Slot {
  const rows = rowsOf(points, null, sections);
  const at = (r: Row, before: boolean): LonLat | null =>
    r.section ? (before ? endOf(r.section) : startOf(r.section)) : r.point && r.point.auto === undefined ? r.point.ll : null;
  let best: Slot = { row: 1, line: line.slice(), append: false };
  let least = Infinity;
  const offer = (row: number, prev: LonLat | null, next: LonLat | null, append = false) => {
    const way = orientBetween(line, prev, next);
    const cost = (prev ? gap(prev, way[0]) : 0) + (next ? gap(way[way.length - 1], next) : 0) - (prev && next ? gap(prev, next) : 0);
    if (cost < least) { best = { row, line: way, append }; least = cost; }
  };
  for (let i = 1; i < rows.length; i++) offer(i, at(rows[i - 1], true), at(rows[i], false));
  const end = rows[rows.length - 1];
  if (freeform && end?.point && end.point.auto === undefined) offer(rows.length, end.point.ll, null, true);
  return best;
}

/** Add a section in its best place, in the direction given. An empty start or destination next to it becomes its end. */
export function insertSection(points: PlanPoints, sections: PlanSection[], sec: Omit<PlanSection, "after">, freeform = false): { points: PlanPoints; sections: PlanSection[] } {
  const slot = bestSlot(points, sections, sec.line, freeform);
  const s: PlanSection = { ...sec, after: 0 };
  const rows = rowsOf(points, null, sections);
  rows.splice(slot.row, 0, { point: null, at: null, active: false, section: s });
  if (slot.append) rows.push({ point: sectionEnd(s), at: -1, active: false });
  const n = rows.length - 1;
  if (!rows[0].point && rows[1].section) rows[0] = { ...rows[0], point: sectionStart(rows[1].section) };
  if (!rows[n].point && rows[n - 1].section) rows[n] = { ...rows[n], point: sectionEnd(rows[n - 1].section!) };
  const next = listOf(rows, null);
  // Nothing turns round here: the rider has just seen the direction. Only filled-in ends may move to the new section.
  return settle(next, next.points, next.sections);
}
