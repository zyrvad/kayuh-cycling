import { batch, computed, effect, signal } from "@preact/signals";
import type { LonLat, Prefs, RouteResult } from "@kayuh/router";
import { api, type Conditions, type Me } from "./api.ts";
import { router } from "./routerClient.ts";
import { encodePolyline, THEMES } from "./util.ts";
import { needsUndoReset, saveActiveRide, type ActiveRide } from "./activeRide.ts";
import { requestCompass } from "./heading.ts";
import { sendQueuedRides } from "./rideSave.ts";
import {
  activeTarget, fill, insertSection, moveRow, newKey, removeAt, removeSectionAt, reverseList, settle, type PlanPoint, type PlanPoints, type PlanSection, type Target,
} from "./stops.ts";
import { UNNAMED } from "./pointNames.ts";
import { pinName } from "./places.ts";

// ------------------------------------------------------------------ settings

export interface Settings {
  version: number;
  operator: Me["operator"];
  capMinutes: number;
  speedKmh: number;
  footpathAversion: number;
  crossingAversion: number;
  /** Adjust estimates to the pace of your own recorded rides. */
  learnPace: boolean;
}

const SETTINGS_KEY = "kayuh.settings";
const SETTINGS_VERSION = 2;
const DEFAULTS: Settings = {
  version: SETTINGS_VERSION, operator: "helloride", capMinutes: 30, speedKmh: 13, footpathAversion: 0.5, crossingAversion: 0.5, learnPace: true,
};

function loadSettings(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
    // v1 defaulted to 15 km/h; the calibrated default for rental bikes is 13.
    if ((stored.version ?? 1) < 2 && stored.speedKmh === 15) stored.speedKmh = 13;
    return { ...DEFAULTS, ...stored, version: SETTINGS_VERSION };
  } catch {
    return DEFAULTS;
  }
}

export const settings = signal<Settings>(loadSettings());
effect(() => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings.value));
  } catch { /* storage unavailable: settings last for this session */ }
});

// Apply the operator's colours to the whole app (CSS variables) and the browser/status bar.
effect(() => {
  const t = THEMES[settings.value.operator] ?? THEMES.own;
  const root = document.documentElement.style;
  root.setProperty("--accent", t.accent);
  root.setProperty("--accent-deep", t.deep);
  root.setProperty("--accent-soft", t.soft);
  root.setProperty("--accent-ink", t.ink);
  root.setProperty("--accent-light", t.light);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.accent);
});

export function updateSettings(patch: Partial<Settings>) {
  settings.value = { ...settings.value, ...patch };
  const s = settings.value;
  if ("operator" in patch || "capMinutes" in patch || "speedKmh" in patch) {
    api.saveMe({ operator: s.operator, capMinutes: s.capMinutes, speedKmh: s.speedKmh }).then(refreshMe).catch(() => {});
  }
}

/** Your pace compared with the model, learned from recorded rides (null until there are enough). */
export const pace = signal<{ factor: number; rides: number } | null>(null);

const MIN_PACE_RIDES = 2;

export function refreshPace() {
  api.rides().then((rides) => {
    const ratios = rides
      .filter((r) => r.source === "recorded" && r.predictedS && r.predictedS >= 300)
      .slice(0, 10)
      .map((r) => r.timeS / r.predictedS!)
      .sort((a, b) => a - b);
    if (ratios.length < MIN_PACE_RIDES) return void (pace.value = null);
    // Median, clamped: one long coffee stop shouldn't rewrite every estimate.
    const mid = ratios[Math.floor(ratios.length / 2)];
    pace.value = { factor: Math.min(1.8, Math.max(0.7, mid)), rides: ratios.length };
  }).catch(() => {});
}

export const prefs = computed<Prefs>(() => ({
  speedKmh: settings.value.speedKmh,
  footpathAversion: settings.value.footpathAversion,
  crossingAversion: settings.value.crossingAversion,
  paceFactor: settings.value.learnPace && pace.value ? pace.value.factor : 1,
}));

/** A group ride's strictest free-ride limit, while you're looking at its route. */
export const groupCap = signal<number | null>(null);

/** The per-ride limit, or null for your own bike. Group rides use the strictest limit in the group. */
export const cap = computed(() => {
  const mine = settings.value.operator === "own" ? null : settings.value.capMinutes;
  const group = groupCap.value;
  if (group === null) return mine;
  return mine === null ? group : Math.min(mine, group);
});

// ------------------------------------------------------------------ account & crews

export const me = signal<Me | null>(null);

export function refreshMe() {
  return api.me().then((m) => (me.value = m)).catch(() => (me.value = null));
}

/** Goes up when rides waiting on this phone were sent or changed, so lists showing them refresh. */
export const ridesChanged = signal(0);

/** Send the rides waiting on this phone, and tell the screens. */
export async function sendRides(force = false) {
  const r = await sendQueuedRides({ force });
  ridesChanged.value++;
  if (r.saved.length) refreshPace();
  return r;
}

/** What the Crew tab is showing. */
export type CrewView = { kind: "list" } | { kind: "crew"; id: string } | { kind: "ride"; id: string };
export const crewView = signal<CrewView>({ kind: "list" });

export function openCrew(id: string) {
  crewView.value = { kind: "crew", id };
  screen.value = "crew";
}

export function openGroupRide(id: string) {
  crewView.value = { kind: "ride", id };
  screen.value = "crew";
}

// ------------------------------------------------------------------ navigation

export type Screen = "home" | "settings" | "freeride" | "discover" | "plan" | "ride" | "routes" | "rides" | "crew" | "me";
export const screen = signal<Screen>("home");
/** Set by Home to ask the map tab to open its search. */
export const mapIntent = signal<"search" | null>(null);
/** The ride open on the Rides tab's detail page, if any. */
export const rideDetail = signal<{ id: string; crew?: boolean; back?: Screen } | null>(null);

/** Open a ride's detail page; Back returns to wherever it was opened from (the feed, a crew page...). */
export function openRide(id: string, crew = false) {
  rideDetail.value = { id, crew, back: screen.value === "rides" ? undefined : screen.value };
  screen.value = "rides";
}

export function closeRide() {
  const back = rideDetail.value?.back;
  rideDetail.value = null;
  if (back) screen.value = back;
}
export const toast = signal<string | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(msg: string) {
  toast.value = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = null), 3500);
}

// ------------------------------------------------------------------ planning

export type Mode = "ab" | "loop" | "freeform";
export type { PlanPoint } from "./stops.ts";

export const mode = signal<Mode>("ab");
/** Start, stops..., end. For a loop only the first is used. Only the start and end can be empty: see `pick`. */
export const points = signal<PlanPoints>([null, null]);
/** Park connector sections to ride along, between the points. See `routeSections` for the ones that count. */
export const sections = signal<PlanSection[]>([]);
export const loopKm = signal(12);
export const results = signal<RouteResult[]>([]);
export const selected = signal(0);
export const planning = signal(false);
export const planError = signal<string | null>(null);
export const current = computed<RouteResult | null>(() => results.value[selected.value] ?? null);
/** The row the rider chose to fill in or change, if any. A new stop is only here until it has a place. */
export const pick = signal<Target | null>(null);
/** The sections of the route on screen. Suggested loops have none. */
export const routeSections = computed<PlanSection[]>(() => {
  const last = points.value.length - 2;
  return mode.value === "loop" || last < 0 ? [] : sections.value.map((x) => (x.after > last ? { ...x, after: last } : x));
});
/** What the next map tap or search result sets: `pick`, or else the first empty start or destination. */
export const target = computed(() => activeTarget(points.value, pick.value));
/** The connector section just added or changed, until the route changes again. `undo` puts the list back. */
export const added = signal<{ key: number; text: string; undo: () => void } | null>(null);
/** The place that was just set, for the short confirmation on its row. */
export const justSet = signal<{ at: number; label: string } | null>(null);
/** Name of a shared route when the app was opened from a share link. */
export const sharedName = signal<string | null>(null);
export const savedRouteId = signal<string | null>(null);

export const myLocation = signal<LonLat | null>(null);
/** The map's rotation, degrees clockwise from north. */
export const mapBearing = signal(0);
/** Ride mode map rotation: face the way you're going, north up, or left wherever you twisted it. */
export const rideView = signal<"heading" | "north" | "free">("heading");
export const conditions = signal<Conditions | null>(null);
export const routerInfo = signal<{ nodes: number; built: string } | null>(null);

/** Everything that decides the route. Names are left out: a better name mustn't plan the route again. */
export const planKey = computed(() =>
  `${mode.value}|${mode.value === "loop" ? loopKm.value : ""}|${JSON.stringify(points.value.map((p) => p?.ll ?? null))}|${
    routeSections.value.map((x) => `${x.after}:${encodePolyline(x.line)}`).join("|")}`);

// A route stops being "saved" as soon as anything in it changes, however it changed.
let savedKey: string | null = null;
effect(() => {
  const key = planKey.value;
  if (savedKey !== null && savedKey !== key) {
    savedRouteId.value = null;
    added.value = null;
  }
  savedKey = key;
});

const CONFIRM_MS = 1800;
let confirmTimer: ReturnType<typeof setTimeout> | undefined;
function confirmSet(at: number) {
  justSet.value = { at, label: points.value[at]?.label ?? "" };
  clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => (justSet.value = null), CONFIRM_MS);
}

/** Put a place in the active row. In freeform, the route then keeps extending until Done. */
export function place(p: PlanPoint, fromMap = false) {
  const t = target.value;
  if (!t) return;
  const hadEmpty = points.value.some((x) => !x);
  const next = fill(points.value, t, p, sections.value);
  batch(() => {
    setList(next);
    const done = next.points.every(Boolean);
    pick.value = mode.value === "freeform" && done && (fromMap || hadEmpty || t.kind === "extend") ? { kind: "extend" } : null;
    confirmSet(next.at);
  });
  nameUnnamed();
}

/** A pin was dragged: same point, new place, new name. */
export function dragPoint(i: number, ll: LonLat) {
  const next = points.value.slice();
  next[i] = { ll, label: UNNAMED };
  batch(() => setList({ points: next, sections: sections.value }));
  confirmSet(i);
  nameUnnamed();
}

/** Give every unnamed point the name of the nearest landmark, one at a time so two don't end up the same. */
export async function nameUnnamed() {
  for (const p of points.value) {
    if (p?.label !== UNNAMED) continue;
    const label = await pinName(p.ll, points.value.flatMap((x) => (x && x !== p ? [x.label] : []))).catch(() => UNNAMED);
    // The list may have changed while looking it up: only touch this same point, wherever it is now.
    const at = points.value.indexOf(p);
    if (at < 0 || label === UNNAMED) continue;
    const next = points.value.slice();
    next[at] = { ...p, label };
    points.value = next;
    if (justSet.value?.at === at) justSet.value = { at, label };
  }
}

/** Start a new stop, or drop the one already started. */
export function toggleNewStop() {
  pick.value = pick.value?.kind === "insert" ? null : { kind: "insert", at: Math.max(1, points.value.length - 1) };
}

/** Change what's in a slot: it stays as it is until a new place is chosen. */
export function changePoint(at: number) {
  pick.value = { kind: "set", at };
}

export function cancelPick() {
  pick.value = null;
}

/** Change the list, with sections turned to suit their new neighbours. */
function setList(next: { points: PlanPoints; sections: PlanSection[] }, turn = true) {
  const was = { points: points.value, sections: sections.value };
  const now = settle(turn ? was : next, next.points, next.sections);
  if (now.points.length !== was.points.length || now.points.some((p, i) => p !== was.points[i])) points.value = now.points;
  if (now.sections.length !== was.sections.length || now.sections.some((x, i) => x !== was.sections[i])) sections.value = now.sections;
}

function apply(next: { points: PlanPoints; pick: Target | null; sections: PlanSection[] }, turn = true) {
  batch(() => {
    justSet.value = null;
    setList(next, turn);
    pick.value = next.pick;
  });
}

/** Start a new plan with these places and nothing else in it. */
export function newPlan(m: Mode, pts: PlanPoints, p: Target | null = null) {
  batch(() => {
    mode.value = m;
    points.value = pts;
    sections.value = [];
    pick.value = p;
    groupCap.value = null;
  });
}

export function removePoint(i: number) {
  apply(removeAt(points.value, pick.value, i, sections.value));
}

/** Move a row (start, stop, section, end, or the new stop) to another slot; the others keep their order. Returns where it ended up. */
export function movePoint(from: number, to: number): number {
  const next = moveRow(points.value, pick.value, from, to, sections.value);
  apply(next);
  return next.row;
}

export function reverseRoute() {
  apply({ ...reverseList(points.value, sections.value), pick: null }, false);
}

// ------------------------------------------------------------------ park connector sections

/** The most a route can carry (the server refuses more). */
export const MAX_SECTIONS = 10;

/** Make a change to the sections that can be taken back. */
function undoable(key: number, text: string, change: () => void) {
  const was = { points: points.value, sections: sections.value, saved: savedRouteId.value };
  change();
  added.value = {
    key, text,
    undo: () => {
      batch(() => { points.value = was.points; sections.value = was.sections; });
      savedRouteId.value = was.saved;
      added.value = null;
      nameUnnamed();
    },
  };
}

export type NewSection = Omit<PlanSection, "key" | "after">;

/** Put a section where it adds the least detour, ridden in the direction of its line. */
export function addSection(x: NewSection) {
  if (sections.value.length >= MAX_SECTIONS) return showToast(`A route can have up to ${MAX_SECTIONS} connector sections`);
  const key = newKey();
  undoable(key, "Added to your route", () => apply({ ...insertSection(points.value, sections.value, { ...x, key }, mode.value === "freeform"), pick: null }, false));
}

/** Change which part of a connector is ridden, or its direction, keeping its place in the list. */
export function changeSection(key: number, x: NewSection) {
  undoable(key, "Section changed", () => apply({ points: points.value, pick: null, sections: sections.value.map((o) => (o.key === key ? { ...o, ...x } : o)) }, false));
}

export function removeSection(key: number) {
  apply(removeSectionAt(points.value, pick.value, key, sections.value));
}

/** Less of a section than this can be ridden: worth saying so. */
export const FOLLOWED_ENOUGH = 0.8;
/** How much of a section the route on screen rides, when that is well short of all of it. Metres, or null. */
export function shortfall(r: RouteResult | null, i: number): { followedM: number; lengthM: number } | null {
  const x = r?.sections?.[i];
  return x && r!.sections!.length === routeSections.value.length && x.followedM < FOLLOWED_ENOUGH * x.lengthM ? x : null;
}

export function routeName(): string {
  if (sharedName.value) return sharedName.value;
  const p = points.value;
  if (mode.value === "loop") return `${loopKm.value} km loop from ${p[0]?.label ?? "start"}`;
  return `${p[0]?.label ?? "Start"} → ${p[p.length - 1]?.label ?? "End"}`;
}

let planSeq = 0;
effect(() => {
  void planKey.value; // plan again when the places change, not when they are only renamed
  const m = mode.peek();
  const pts = points.peek();
  const along = routeSections.peek().map(({ after, line }) => ({ after, line }));
  const km = loopKm.peek();
  const pr = prefs.value;
  const capMin = cap.value;
  const seq = ++planSeq;
  // A ride has its own route in `results`. A new pace arriving mid-ride must not wipe it off the map.
  if (screen.peek() === "ride") return void (planning.value = false);
  const ready = m === "loop" ? !!pts[0] : pts.every(Boolean) && pts.length >= 2;
  if (!ready) {
    results.value = [];
    planning.value = false;
    planError.value = null;
    return;
  }
  planning.value = true;
  planError.value = null;
  const job = m === "loop"
    ? router.loops({ start: pts[0]!.ll, targetKm: km, prefs: pr, capMinutes: capMin })
    : router.plan({ points: pts.map((p) => p!.ll), prefs: pr, capMinutes: capMin, ...(along.length ? { along } : {}) });
  job.then((routes) => {
    if (seq !== planSeq) return;
    results.value = routes;
    selected.value = 0;
    if (!routes.length) planError.value = "No route found. Try moving a point closer to a path.";
  }).catch((e: Error) => {
    if (seq !== planSeq) return;
    results.value = [];
    planError.value = e.message;
  }).finally(() => {
    if (seq === planSeq) planning.value = false;
  });
});

// ------------------------------------------------------------------ location & conditions

export function locate(): Promise<LonLat | null> {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const ll: LonLat = [pos.coords.longitude, pos.coords.latitude];
        myLocation.value = ll;
        resolve(ll);
      },
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
    );
  });
}

let conditionsFor = "";
export function refreshConditions(ll: LonLat) {
  const key = `${ll[0].toFixed(2)},${ll[1].toFixed(2)}`;
  if (key === conditionsFor) return;
  conditionsFor = key;
  api.conditions(ll).then((c) => (conditions.value = c)).catch(() => {});
}

// ------------------------------------------------------------------ riding

/** Everything a ride needs to know about the plan it follows, so it doesn't depend on the plan screen. */
export function buildActiveRide(r: RouteResult): Omit<ActiveRide, "savedAt"> {
  const pts = points.value.filter(Boolean).map((p) => p!.ll);
  const end = mode.value === "loop" ? pts[0] : pts[pts.length - 1];
  const now = Date.now();
  const stopNames = points.value.flatMap((p) => (p && p.label !== UNNAMED ? [{ ll: p.ll, name: p.label }] : []));
  return {
    stopNames, sPerM: r.timeS / Math.max(1, r.distanceM),
    route: r, name: routeName().slice(0, 80), routeId: savedRouteId.value, capMinutes: cap.value,
    startedAt: now, legIndex: 0, legStart: now, legsDone: 0, targets: [...r.vias, end ?? r.coords[r.coords.length - 1]],
    sections: routeSections.value.map(({ after, name, line }) => ({ after, name, line })), idx: 0, track: null,
  };
}

/** The ride just started, for when storage is full and it couldn't be saved. */
let started: ActiveRide | null = null;
export const startedRide = () => started;

export function startRide(r: RouteResult) {
  pick.value = null;
  beginRide(buildActiveRide(r));
}

/** Open the ride screen with this ride: a new one, or the next part of an unfinished trip. */
export function beginRide(ride: Omit<ActiveRide, "savedAt">) {
  started = { ...ride, savedAt: Date.now() };
  saveActiveRide(ride);
  results.value = [ride.route];
  selected.value = 0;
  const compass = requestCompass();
  if (!needsUndoReset()) return void (screen.value = "ride");
  // Clear iPhone's typing history (see activeRide.ts); the ride picks up again after the reload.
  compass.finally(() => location.reload());
}
