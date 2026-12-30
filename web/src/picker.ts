/** The park connector picker on the planner's map: what is open, what is chosen, and adding it to the route. */
import { batch, computed, effect, signal } from "@preact/signals";
import { cutLine, type LonLat } from "@kayuh/router";
import {
  choices, connectorsNear, loadConnectors, locateSection, makePath, nearestOnLine, nextStep, pathLength, pointOnLine, stepPoints, whereOn,
  type Connector, type ConnectorData, type ConnectorPath, type Hit,
} from "./connectors.ts";
import { addSection, changeSection, mode, pick, points, screen, sections, showToast, type NewSection } from "./state.ts";
import { bestSlot } from "./stops.ts";

/** Part of one path, ridden from `on` to `off` (metres along it): against the line when `on` is the larger. */
export interface Part {
  name: string;
  id?: string;
  loops: string[];
  path: ConnectorPath;
  on: number;
  off: number;
  /** The section being changed, or null for a new one. */
  editing: number | null;
  /** The rider turned it round themselves. */
  kept: boolean;
}

export type View =
  | { kind: "browse" }
  | { kind: "loops" }
  | { kind: "choose"; at: LonLat; hits: Hit[] }
  | { kind: "card"; id: string; path: number }
  | { kind: "part"; part: Part };

/** Null while the picker is off. */
export const view = signal<View | null>(null);
export const data = signal<ConnectorData | null>(null);
/** The loop being browsed, if any: only its connectors can be tapped. */
export const loop = signal<string | null>(null);
/** Connectors showing in the clear part of the map. */
export const inView = signal<string[]>([]);

export const shown = computed<Connector[]>(() => data.value?.connectors.filter((c) => !loop.value || c.loops.includes(loop.value)) ?? []);
export const connectorById = (id: string): Connector | undefined => data.value?.connectors.find((c) => c.id === id);
export const loopName = (id: string) => data.value?.loops.find((l) => l.id === id)?.name ?? "";

/** Freeform was still being drawn when the picker opened: go back to waiting for taps afterwards. */
let resume = false;

async function load(): Promise<ConnectorData | null> {
  try {
    return (data.value ??= await loadConnectors());
  } catch {
    showToast("Couldn't load the park connectors. Check your connection, then try again.");
    return null;
  }
}

export async function openPicker() {
  batch(() => {
    resume = mode.value === "freeform" && (pick.value?.kind === "extend" || points.value.some((p) => !p));
    pick.value = null;
    loop.value = null;
    view.value = { kind: "browse" };
  });
  if (!(await load())) closePicker();
}

export function closePicker() {
  if (!view.value) return;
  batch(() => {
    view.value = null;
    loop.value = null;
    if (resume && !pick.value && points.value.every(Boolean)) pick.value = { kind: "extend" };
    resume = false;
  });
}

// Choosing a place for a row, leaving the planner or switching to a loop all end picking a connector.
effect(() => { if (pick.value || screen.value !== "plan" || mode.value === "loop") { resume = false; closePicker(); } });

/** One level back: a section to its card, a card to the map, the map to the plain planner. */
export function backOut() {
  const v = view.value;
  if (!v) return;
  if (v.kind === "part" && v.part.editing === null && v.part.id) return selectPath(v.part.id, connectorById(v.part.id)?.paths.indexOf(v.part.path) ?? 0);
  if (v.kind === "part" || v.kind === "loops" || (v.kind === "browse" && !loop.value)) {
    if (v.kind === "loops") return void (view.value = { kind: "browse" });
    return closePicker();
  }
  if (v.kind === "browse") return void (loop.value = null);
  view.value = { kind: "browse" };
}

export function browseLoop(id: string | null) {
  batch(() => { loop.value = id; view.value = { kind: "browse" }; });
}

export function selectPath(id: string, path: number) {
  view.value = { kind: "card", id, path: Math.max(0, path) };
}

/** A tap on the map, `withinM` being a fingertip at this zoom. */
export function tapMap(at: LonLat, withinM: number) {
  const v = view.value;
  // The ends of a section are dragged: a stray tap must not throw that away.
  if (!v || v.kind === "part" || v.kind === "loops") return;
  const hits = choices(connectorsNear(shown.value, at, withinM), withinM);
  if (!hits.length) view.value = { kind: "browse" };
  else if (hits.length === 1) selectPath(hits[0].id, hits[0].path);
  else view.value = { kind: "choose", at, hits };
}

/** All of a path, ridden the way that suits its place in the route. */
function wholePart(c: Connector, path: ConnectorPath): Part {
  const L = pathLength(path);
  const { line } = bestSlot(points.value, sections.value, path.line, mode.value === "freeform");
  const back = line[0] !== path.line[0];
  return { name: c.name, id: c.id, loops: c.loops, path, on: back ? L : 0, off: back ? 0 : L, editing: null, kept: false };
}

export function openPart(id: string, path: number) {
  const c = connectorById(id);
  if (c) view.value = { kind: "part", part: wholePart(c, c.paths[path]) };
}

/** Change a section already in the route. One whose connector has gone from the data can still be shortened. */
export async function editSection(key: number) {
  await openPicker();
  const s = sections.value.find((x) => x.key === key);
  if (!data.value || !s) return;
  const at = locateSection(data.value, s);
  const path = at ? at.connector.paths[at.path] : makePath(s.line);
  view.value = {
    kind: "part",
    part: { name: s.name, id: at?.connector.id, loops: at?.connector.loops ?? [], path, on: at?.on ?? 0, off: at?.off ?? pathLength(path), editing: key, kept: !!s.kept },
  };
}

const MIN_M = 100;
export type End = "on" | "off";
export const partLength = (p: Part) => Math.abs(p.off - p.on);
export const isWhole = (p: Part) => partLength(p) > pathLength(p.path) - 1;
/** Length to show: the path's own figure for all of it. */
export const shownLength = (p: Part) => (isWhole(p) ? p.path.m : partLength(p));

const change = (patch: Partial<Part>) => {
  const v = view.value;
  if (v?.kind === "part") view.value = { kind: "part", part: { ...v.part, ...patch } };
};

/** How far each end may go without meeting the other. */
function limits(p: Part, end: End): [number, number] {
  const L = pathLength(p.path), least = Math.min(MIN_M, L);
  const low = (end === "on") === (p.on <= p.off);
  return low ? [0, Math.max(p.on, p.off) - least] : [Math.min(p.on, p.off) + least, L];
}

export function moveEnd(end: End, m: number) {
  const v = view.value;
  if (v?.kind !== "part") return;
  const [lo, hi] = limits(v.part, end);
  change({ [end]: Math.min(hi, Math.max(lo, m)) });
}

/** Drag an end towards a place on the map: it stays on the path. */
export function dragEnd(end: End, to: LonLat): LonLat | null {
  const v = view.value;
  if (v?.kind !== "part") return null;
  moveEnd(end, nearestOnLine(v.part.path, to, v.part[end]).m);
  const now = view.value;
  return now?.kind === "part" ? pointOnLine(now.part.path, now.part[end]) : null;
}

/** Where a step button takes an end: `dir` 1 is later in the ride. Null when it can't go further. */
export function stepTo(p: Part, end: End, dir: 1 | -1): number | null {
  const [lo, hi] = limits(p, end);
  return nextStep(stepPoints(p.path), p[end], (p.on <= p.off ? dir : -dir) as 1 | -1, lo, hi);
}

export function stepEnd(end: End, dir: 1 | -1) {
  const v = view.value;
  const m = v?.kind === "part" ? stepTo(v.part, end, dir) : null;
  if (m !== null) moveEnd(end, m);
}

export function wholePath() {
  const v = view.value;
  if (v?.kind !== "part") return;
  const L = pathLength(v.part.path), back = v.part.on > v.part.off;
  change({ on: back ? L : 0, off: back ? 0 : L });
}

export function turnRound() {
  const v = view.value;
  if (v?.kind === "part") change({ on: v.part.off, off: v.part.on, kept: true });
}

function toSection(p: Part): NewSection {
  const name = (m: number) => { const w = whereOn(p.path, m); return w.exact ? w.text : undefined; };
  const named = (m: number) => (/^(North|East|South|West) end$|^(Start|End) of path$/.test(name(m) ?? "") ? undefined : name(m));
  return { name: p.name, id: p.id, line: cutLine(p.path.line, p.on, p.off), kept: p.kept, from: named(p.on), to: named(p.off) };
}

/** Add the section, or put the changed one back in its place, and show the route again. */
export function addPart() {
  const v = view.value;
  if (v?.kind !== "part") return;
  const { part } = v;
  if (part.editing !== null) changeSection(part.editing, toSection(part));
  else addSection(toSection(part));
  closePicker(); // last, so freeform goes back to waiting for taps
}

export function addWhole(id: string, path: number) {
  const c = connectorById(id);
  if (!c) return;
  addSection(toSection(wholePart(c, c.paths[path])));
  closePicker();
}
