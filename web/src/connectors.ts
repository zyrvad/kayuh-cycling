/**
 * Named park connectors (public/data/connectors.json) and the geometry for picking them on a map.
 * Plain functions, so they can be tested without a screen. State is in picker.ts, drawing in connectorMap.ts.
 */
import { bearing, haversine, type LonLat } from "@kayuh/router";
import { decodePolyline } from "./util.ts";
import type { PlanSection } from "./stops.ts";

export interface Mark { m: number; name: string }
export interface ConnectorPath {
  /** Rideable length, the figure to show. (A connector's own total adds up every bank and branch.) */
  m: number;
  line: LonLat[];
  /** Metres from the start at each point of the line, measured along it: the last is about `m`. */
  cum: number[];
  marks: Mark[];
}
export interface Connector { id: string; name: string; loops: string[]; paths: ConnectorPath[] }
export interface ConnectorData { loops: { id: string; name: string }[]; connectors: Connector[] }

const cumulative = (line: LonLat[]): number[] => {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + haversine(...line[i - 1], ...line[i]));
  return cum;
};
export const makePath = (line: LonLat[], m?: number, marks: Mark[] = []): ConnectorPath => {
  const cum = cumulative(line);
  return { m: m ?? cum[cum.length - 1], line, cum, marks };
};
export const pathLength = (p: ConnectorPath) => p.cum[p.cum.length - 1];

/** Longest path first, with any path too short to draw left out. */
export function parseConnectors(json: any): ConnectorData {
  const connectors = (json.connectors as any[]).map((c): Connector => ({
    id: c.id, name: c.name, loops: c.loops ?? [],
    paths: (c.paths as any[]).map((p) => makePath(decodePolyline(p.line), p.m, p.marks ?? [])).filter((p) => p.line.length > 1).sort((a, b) => b.m - a.m),
  }));
  return { loops: json.loops, connectors: connectors.filter((c) => c.paths.length) };
}

let loading: Promise<ConnectorData> | null = null;
/** Downloaded the first time it is needed. A failed download is tried again next time. */
export function loadConnectors(): Promise<ConnectorData> {
  loading ??= fetch("/data/connectors.json")
    .then((r) => { if (!r.ok) throw new Error(`Connectors download failed (${r.status})`); return r.json(); })
    .then(parseConnectors)
    .catch((e) => { loading = null; throw e; });
  return loading;
}

/** The areas each loop passes through, for people who don't know the official names. */
export const LOOP_AREAS: Record<string, string> = {
  "north-eastern-riverine": "Punggol, Sengkang, Hougang", "eastern-coastal": "East Coast, Changi, Pasir Ris",
  "northern-explorer": "Woodlands, Yishun, Khatib", "central-urban": "Ang Mo Kio, Toa Payoh, Kallang",
  "western-adventure": "Jurong, Bukit Batok, Choa Chu Kang", "southern-ridges": "HarbourFront, Clementi",
};

/** Short enough for a name tag or a list row: "Lorong Halus", "Punggol PC", "Nature Walk". */
export function shortName(name: string): string {
  const s = name.replace(/\s*\([^)]*\)/g, (p) => (/opposite bank/i.test(p) ? " (far bank)" : "")).replace(/\s+/g, " ").trim()
    .replace(/^.* Promenade (?=.* Walk$)/, "");
  const cut = s.replace(/ Park Connector\b/, "");
  return cut === s ? s : cut.replace(" (far bank)", "").includes(" ") ? cut : s.replace("Park Connector", "PC");
}

// ------------------------------------------------------------------ places on a line

/** Metres east and north of a reference point: plenty accurate at Singapore's scale. */
const KX = 111_195 * Math.cos((1.35 * Math.PI) / 180), KY = 111_195;

/** Metres of distance from the finger that one metre along the path is worth, when a dragged end has a choice. */
const STAY = 0.05;

/** The closest point of a path. With `near`, a path that doubles back doesn't make a dragged end jump across. */
export function nearestOnLine(p: Pick<ConnectorPath, "line" | "cum">, at: LonLat, near?: number): { m: number; d: number; ll: LonLat } {
  let best = { m: 0, d: Infinity, ll: p.line[0] }, least = Infinity;
  for (let i = 1; i < p.line.length; i++) {
    const a = p.line[i - 1], b = p.line[i];
    const bx = (b[0] - a[0]) * KX, by = (b[1] - a[1]) * KY, x = (at[0] - a[0]) * KX, y = (at[1] - a[1]) * KY;
    const t = Math.max(0, Math.min(1, (x * bx + y * by) / (bx * bx + by * by || 1)));
    const d = Math.hypot(x - t * bx, y - t * by), m = p.cum[i - 1] + t * (p.cum[i] - p.cum[i - 1]);
    const score = d + (near === undefined ? 0 : STAY * Math.abs(m - near));
    if (score < least) { least = score; best = { m, d, ll: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] }; }
  }
  return best;
}

export function pointOnLine(p: Pick<ConnectorPath, "line" | "cum">, m: number): LonLat {
  let i = p.cum.findIndex((c) => c >= m);
  if (i < 0) i = p.cum.length - 1;
  if (i === 0) return p.line[0];
  const a = p.line[i - 1], b = p.line[i], t = (m - p.cum[i - 1]) / Math.max(0.01, p.cum[i] - p.cum[i - 1]);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Points every `stepM` along a path, both ends included. */
export function samplePath(p: ConnectorPath, stepM: number): LonLat[] {
  const n = Math.max(1, Math.round(pathLength(p) / stepM));
  return Array.from({ length: n + 1 }, (_, i) => pointOnLine(p, (pathLength(p) * i) / n));
}

const NEAR_END_M = 60;   // a named place this close to an end names the end
const AT_PLACE_M = 40;   // an end this close to a named place is "at" it

const SIDES = ["North", "East", "South", "West"];
/** What to call the two ends of a path when nothing is there to name them: "West end", "East end". */
function endNames(p: ConnectorPath): [string, string] {
  const a = p.line[0], b = p.line[p.line.length - 1];
  if (haversine(...a, ...b) < 100) return ["Start of path", "End of path"];
  const out = SIDES[Math.round(bearing(...a, ...b) / 90) % 4], back = SIDES[(SIDES.indexOf(out) + 2) % 4];
  return [`${back} end`, `${out} end`];
}

/** Named places along a path, both true ends always among them. */
export function places(p: ConnectorPath): Mark[] {
  const L = pathLength(p), [first, last] = endNames(p);
  const marks = p.marks.filter((k) => k.m <= L + NEAR_END_M);
  const inner = marks.filter((k) => k.m > NEAR_END_M && k.m < L - NEAR_END_M);
  return [{ m: 0, name: marks.find((k) => k.m <= NEAR_END_M)?.name ?? first }, ...inner,
    { m: L, name: marks.filter((k) => k.m >= L - NEAR_END_M && L > 2 * NEAR_END_M).at(-1)?.name ?? last }];
}

/** Where the step buttons stop: the named places, and round distances wherever those are far apart. */
export function stepPoints(p: ConnectorPath): number[] {
  const L = pathLength(p), unit = L <= 1000 ? 100 : L <= 3000 ? 250 : 500;
  const named = places(p).map((k) => k.m);
  const out: number[] = [];
  named.forEach((m, i) => {
    out.push(m);
    const next = named[i + 1];
    if (next === undefined || next - m <= 2 * unit) return;
    for (let x = Math.ceil((m + unit / 2) / unit) * unit; x < next - unit / 2; x += unit) out.push(x);
  });
  return out;
}

/** The next stop for a step button, keeping between `lo` and `hi`. Null when there is none. */
export function nextStep(stops: number[], m: number, dir: 1 | -1, lo: number, hi: number): number | null {
  const ok = stops.filter((s) => s >= lo - 0.5 && s <= hi + 0.5 && (dir > 0 ? s > m + 5 : s < m - 5));
  return ok.length ? (dir > 0 ? ok[0] : ok[ok.length - 1]) : null;
}

const metres = (m: number) => (m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);

/** Where a point on a path is, in words. `exact` when it is right at a named place. */
export function whereOn(p: ConnectorPath, m: number): { text: string; exact: boolean } {
  const near = places(p).reduce((a, b) => (Math.abs(b.m - m) < Math.abs(a.m - m) ? b : a));
  const d = Math.abs(near.m - m);
  return d <= AT_PLACE_M ? { text: near.name, exact: true } : { text: `${metres(d)} from ${/^(North|East|South|West|Start|End)\b.* (end|path)$/.test(near.name) ? near.name.toLowerCase() : near.name}`, exact: false };
}

/** Which path of today's data a section came from, and which part of it. Null when it isn't there any more. */
export function locateSection(data: ConnectorData, s: Pick<PlanSection, "id" | "name" | "line">): { connector: Connector; path: number; on: number; off: number } | null {
  const c = data.connectors.find((x) => x.id === s.id) ?? data.connectors.find((x) => x.name === s.name);
  if (!c) return null;
  const from = s.line[0], to = s.line[s.line.length - 1];
  const inside = samplePath(makePath(s.line), 100);
  let best = { path: -1, off: 30 };
  c.paths.forEach((p, path) => {
    const off = inside.reduce((sum, ll) => sum + nearestOnLine(p, ll).d, 0) / inside.length;
    if (off < best.off) best = { path, off };
  });
  if (best.path < 0) return null;
  // Follow the section along the path, so one that starts where it ends keeps its direction.
  const p = c.paths[best.path];
  const start = nearestOnLine(p, from);
  let at = start.m, length = 0;
  for (const ll of inside.slice(1)) { const m = nearestOnLine(p, ll, at).m; length += m - at; at = m; }
  const loose = nearestOnLine(p, to, at).m;
  const L = pathLength(p);
  const snap = (m: number) => (m < 2 ? 0 : m > L - 2 ? L : m);
  // A closed path starts and ends in one place: tell its two ends apart by the way it was ridden.
  const on = start.m < 2 && length < 0 ? L : start.m > L - 2 && length > 0 ? 0 : snap(start.m);
  return { connector: c, path: best.path, on, off: snap(loose) };
}

// ------------------------------------------------------------------ tapping

export interface Hit { id: string; path: number; d: number; m: number }

/** Connectors within reach of a tap, nearest first: one entry each, for the path of it nearest the tap. */
export function connectorsNear(connectors: Connector[], at: LonLat, withinM: number): Hit[] {
  const hits: Hit[] = [];
  for (const c of connectors) {
    let best: Hit | null = null;
    c.paths.forEach((p, path) => {
      const n = nearestOnLine(p, at);
      if (n.d <= withinM && (!best || n.d < best.d)) best = { id: c.id, path, d: n.d, m: n.m };
    });
    if (best) hits.push(best);
  }
  return hits.sort((a, b) => a.d - b.d);
}

const MAX_CHOICES = 5;
/** Which of them the rider may have meant: only the nearest when the tap was clearly on it. */
export function choices(hits: Hit[], withinM: number): Hit[] {
  if (hits.length < 2) return hits;
  return hits[0].d < 0.35 * withinM && hits[1].d > 0.75 * withinM ? hits.slice(0, 1) : hits.slice(0, MAX_CHOICES);
}

// ------------------------------------------------------------------ name tags

export interface Box { x0: number; y0: number; x1: number; y1: number }
export interface TagRequest { id: string; w: number; h: number; /** Screen positions along the parts of it that show, in order. */ at: [number, number][]; }
export interface TagSpot { id: string; /** Index into `at` of the point it names. */ i: number; above: boolean; /** Sideways shift of the tag from that point. */ dx: number; box: Box }

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
/** Gap between the line and its tag: room for the stem. */
export const STEM = 14;
const TRY_AT = [0.5, 0.35, 0.65, 0.2, 0.8, 0.08, 0.92];

/**
 * Where the name tags go: inside `area`, clear of `taken`, and never over each other. Requests are served in order,
 * so put the most important first; one with nowhere to go gets no tag.
 */
export function placeTags(requests: TagRequest[], area: Box, taken: Box[] = [], max = 12): TagSpot[] {
  const out: TagSpot[] = [], used = taken.slice();
  for (const r of requests) {
    if (out.length >= max) break;
    const spot = trySpots(r, area, used);
    if (spot) { out.push(spot); used.push(spot.box); }
  }
  return out;
}

function trySpots(r: TagRequest, area: Box, used: Box[]): TagSpot | null {
  for (const f of TRY_AT) {
    const i = Math.min(r.at.length - 1, Math.floor(f * r.at.length));
    const [x, y] = r.at[i] ?? [NaN, NaN];
    for (const above of [true, false]) {
      for (const dx of [0, r.w * 0.32, -r.w * 0.32]) {
        const x0 = x + dx - r.w / 2, y0 = above ? y - STEM - r.h : y + STEM;
        const box = { x0, y0, x1: x0 + r.w, y1: y0 + r.h };
        if (!(box.x0 >= area.x0 && box.x1 <= area.x1 && box.y0 >= area.y0 && box.y1 <= area.y1)) continue;
        if (!used.some((u) => overlaps(u, box))) return { id: r.id, i, above, dx, box };
      }
    }
  }
  return null;
}
