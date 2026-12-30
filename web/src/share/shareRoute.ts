/**
 * What goes out when a route is shared with people who don't have Kayuh. One pure step, `shareRoute`, turns the planned
 * route into a `ShareRoute`: the picture, the map links and the route file are all made from that and nothing else, so
 * a hidden start is hidden everywhere.
 */
import { followedM, haversine, toGpx, type Leg, type LonLat, type RouteResult } from "@kayuh/router";
import { isGeneric } from "../pointNames.ts";

/** A stretch of a named park connector in the route, in the order the router was given them. */
export interface ShareSection { /** Comes after this point. */ after: number; name: string; line: LonLat[] }

/** The planned route and what the rider called things. */
export interface ShareSource {
  name: string;
  route: RouteResult;
  /** Start, stops, end, with their labels. A generated loop has its start only (or start, start). */
  points: { ll: LonLat; label: string }[];
  /** Free minutes per rental ride, or null on your own bike. */
  capMinutes: number | null;
  sections?: ShareSection[] | null;
}

/** A point of the shared route, always on the line. */
export interface SharePoint {
  ll: LonLat;
  /** Null when it has no name worth showing. */
  name: string | null;
  /** Metres from the real start. */
  atM: number;
}
export interface ShareEnd extends SharePoint {
  /** Moved away from the real place: draw it as an area, and say "near". */
  hidden: boolean;
}

export interface ShareRoute {
  title: string;
  coords: LonLat[];
  /** Metres from the real start at each coord. */
  cumM: number[];
  /** Whole route, hidden parts included. */
  distanceM: number;
  timeS: number;
  tierM: number[];
  start: ShareEnd;
  end: ShareEnd;
  /** Ends where it starts. */
  loop: boolean;
  stops: SharePoint[];
  /** Where a rental bike is swapped, close to the start left out when that is hidden. */
  parks: SharePoint[];
  /** All the swaps, for "2 parking stops". */
  parkCount: number;
  capMinutes: number | null;
  /** Every rental ride fits the free minutes. */
  underCap: boolean;
  sections: { name: string; fromM: number; toM: number }[];
  /** Path type by distance, for the coloured line. */
  tiers: { tier: number; fromM: number; toM: number }[];
  legs: Leg[];
  /** Metres cut off the start, 0 when it isn't hidden. */
  hiddenM: number;
}

export interface HideOptions {
  hide: boolean;
  /** A landmark near the moved start (and end), to say "near Punggol MRT". Look it up from `movedEnds`, never the real start. */
  startArea?: string | null;
  endArea?: string | null;
}

/** How much of the route is left out at a hidden start. */
export const HIDE_M = 200;
/** The rack can be a walk from the place itself, so also get this far from that. */
const CLEAR_M = 150;
/** But never cut more than this, or more than a third of a short route. */
const MAX_HIDE_M = 600;
const LOOP_M = 60;
/** Vertices this close to the real start are dropped when the route passes it again on the way. */
const TOUCH_M = 25;

const dist = (a: LonLat, b: LonLat) => haversine(a[0], a[1], b[0], b[1]);
const isMyLocation = (label: string) => /\bmy location\b/i.test(label);
/** "Near Punggol MRT" was made up for a pin, so the place has no name of its own. */
const isUnnamed = (label: string) => isGeneric(label) || isMyLocation(label) || /^near /i.test(label.trim());

const nameOf = (label: string | undefined) => (label && !isGeneric(label) && !isMyLocation(label) ? label.trim() : null);
/** For use inside a title: "near" in lower case, and a very long name cut at a word, so the other end still fits. */
function inline(name: string): string {
  const s = name.replace(/^Near /, "near ");
  return s.length <= 36 ? s : `${s.slice(0, 34).replace(/\s+\S*$/, "")}…`;
}

/** "HDB rack · 823654_1 (sheltered)" to "HDB rack, S823654". */
export const rackName = (name: string) =>
  name.replace(/\s*\([^)]*\)/g, "").replace(/\s*·\s*/g, ", ").replace(/_\d+\b/g, "").replace(/\b(\d{6})\b/g, "S$1").trim() || null;

const ends = (src: ShareSource) => {
  const first = src.points[0], last = src.points[src.points.length - 1];
  const c = src.route.coords;
  const loop = src.points.length < 2 || dist(first.ll, last.ll) < LOOP_M || dist(c[0], c[c.length - 1]) < LOOP_M;
  return { first, last, loop };
};

/** On from the beginning when the route starts from "My location" or an unnamed place, or ends at "My location". */
export function hideByDefault(src: ShareSource): boolean {
  const { first, last } = ends(src);
  return !first || isUnnamed(first.label) || (!!last && isMyLocation(last.label));
}

function at(coords: LonLat[], cumM: number[], m: number): { ll: LonLat; i: number } {
  let i = 1;
  while (i < coords.length - 1 && cumM[i] < m) i++;
  const len = cumM[i] - cumM[i - 1];
  const t = len > 0 ? Math.min(1, Math.max(0, (m - cumM[i - 1]) / len)) : 0;
  const a = coords[i - 1], b = coords[i];
  return { ll: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], i };
}

/** How far to cut in from one end: 200 m of riding, further while still near the place itself. */
function cutFor(coords: LonLat[], cumM: number[], places: LonLat[], fromEnd: boolean): number {
  const total = cumM[cumM.length - 1];
  const most = Math.min(MAX_HIDE_M, total / 3);
  let m = Math.min(HIDE_M, most);
  while (m < most && places.some((p) => dist(at(coords, cumM, fromEnd ? total - m : m).ll, p) < CLEAR_M)) m = Math.min(most, m + 20);
  return m;
}

function cuts(src: ShareSource, hide: boolean): { from: number; to: number; hideEnd: boolean } {
  const { coords, cumM } = src.route;
  const total = cumM[cumM.length - 1] ?? 0;
  if (!hide || !src.points.length) return { from: 0, to: total, hideEnd: false };
  const { first, last, loop } = ends(src);
  // Riding home: the start is the finish, or the finish is where the rider is now.
  const hideEnd = loop || isMyLocation(last.label) || dist(first.ll, coords[coords.length - 1]) < HIDE_M;
  return {
    from: cutFor(coords, cumM, [first.ll, coords[0]], false),
    to: hideEnd ? total - cutFor(coords, cumM, [last.ll, first.ll, coords[coords.length - 1]], true) : total,
    hideEnd,
  };
}

/** Where a hidden start and end are moved to, to look up what is near them. */
export function movedEnds(src: ShareSource): { start: LonLat; end: LonLat | null } {
  const { coords, cumM } = src.route;
  const c = cuts(src, true);
  return { start: at(coords, cumM, c.from).ll, end: c.hideEnd ? at(coords, cumM, c.to).ll : null };
}

/**
 * Where each stop is along the route, in order. The closest spot on its own can be wrong where a route doubles back,
 * so this takes the set of spots, in riding order, that is closest overall.
 */
function along(coords: LonLat[], places: LonLat[]): number[] {
  if (!places.length) return [];
  const n = coords.length;
  let best = new Float64Array(n);
  const back: Int32Array[] = [];
  places.forEach((p, k) => {
    const next = new Float64Array(n), from = new Int32Array(n);
    let min = Infinity, minAt = 0;
    for (let i = 0; i < n; i++) {
      if (k > 0 && best[i] < min) { min = best[i]; minAt = i; }
      next[i] = dist(coords[i], p) + (k > 0 ? min : 0);
      from[i] = minAt;
    }
    best = next;
    back.push(from);
  });
  let i = best.reduce((b, v, j) => (v < best[b] ? j : b), 0);
  const out: number[] = [];
  for (let k = places.length - 1; k >= 0; k--) { out.unshift(i); i = back[k][i]; }
  return out;
}

const kmText = (m: number) => { const v = m / 1000; return v >= 99.95 ? v.toFixed(0) : v.toFixed(1); };
const AUTO_LOOP = /^\d+(\.\d+)? km loop from /i;

function titleOf(src: ShareSource, s: { start: ShareEnd; end: ShareEnd; loop: boolean; hide: boolean }): string {
  const { first } = ends(src);
  const auto = src.name.includes("→") || AUTO_LOOP.test(src.name) || !src.name.trim();
  const own = first?.label.trim().toLowerCase() ?? "";
  const leaks = isMyLocation(src.name) || (s.hide && own.length > 2 && src.name.toLowerCase().includes(own));
  if (!auto && !leaks) return src.name.trim();
  const km = kmText(src.route.distanceM);
  const near = s.start.name && s.start.hidden ? ` near ${inline(s.start.name)}` : "";
  const from = s.start.name && !s.start.hidden ? inline(s.start.name) : "";
  if (s.loop) return `${km} km loop${from ? ` from ${from}` : near}`;
  const to = s.end.name ? `${s.end.hidden ? "near " : ""}${inline(s.end.name)}` : "";
  if (from && to) return `${from[0].toUpperCase()}${from.slice(1)} to ${to}`;
  if (to) return `Ride to ${to}`;
  return `${km} km ride${from ? ` from ${from}` : near}`;
}

export function shareRoute(src: ShareSource, opts: HideOptions): ShareRoute {
  const { route } = src;
  const { coords: all, cumM: cum } = route;
  const { first, last, loop } = ends(src);
  const cut = cuts(src, opts.hide);
  const hide = opts.hide;
  const secret: LonLat[] = hide ? [first.ll, all[0], ...(cut.hideEnd ? [last.ll, all[all.length - 1]] : [])] : [];
  const near = (p: LonLat, m: number) => secret.some((s) => dist(s, p) < m);

  const a = at(all, cum, cut.from), b = at(all, cum, cut.to);
  const coords: LonLat[] = [a.ll], cumM: number[] = [cut.from];
  for (let i = 0; i < all.length; i++) {
    if (cum[i] <= cut.from || cum[i] >= cut.to || (hide && near(all[i], TOUCH_M))) continue;
    coords.push(all[i]);
    cumM.push(cum[i]);
  }
  coords.push(b.ll);
  cumM.push(cut.to);

  const start: ShareEnd = { ll: a.ll, atM: cut.from, hidden: hide, name: hide ? opts.startArea?.trim() || null : nameOf(first?.label) };
  const end: ShareEnd = {
    ll: b.ll, atM: cut.to, hidden: cut.hideEnd,
    name: cut.hideEnd ? (loop ? start.name : opts.endArea?.trim() || null) : loop ? start.name : nameOf(last.label),
  };

  const inside = (p: SharePoint) => !hide || (p.atM > cut.from && p.atM < cut.to && !near(p.ll, HIDE_M));
  // Only say "along X" when most of it really is ridden.
  const ridden = (src.sections ?? []).filter(({ line }, i) => {
    if (line.length < 2) return false;
    const x = route.sections?.[i] ?? { lengthM: line.reduce((m, p, j) => m + (j ? dist(line[j - 1], p) : 0), 0), followedM: followedM(line, all) };
    return x.followedM >= 0.6 * x.lengthM;
  });
  // Stops and section ends are looked for together: where the route passes a place twice, the order tells which time counts.
  const vias = src.points.slice(1, -1);
  const seek = [...ridden.map((x) => ({ x, after: x.after })), ...vias.map((p, i) => ({ p, after: i + 0.5 }))].sort((p, q) => p.after - q.after);
  const where = along(all, seek.flatMap((k) => ("p" in k ? [k.p.ll] : [k.x.line[0], k.x.line[k.x.line.length - 1]])));
  const stops: SharePoint[] = [], sections: ShareRoute["sections"] = [];
  let w = 0;
  for (const k of seek) {
    if ("p" in k) { const i = where[w++]; stops.push({ ll: all[i], name: nameOf(k.p.label), atM: cum[i] }); continue; }
    const fromM = Math.max(cum[where[w++]], cut.from), toM = Math.min(cum[where[w++]], cut.to);
    if (toM > fromM) sections.push({ name: k.x.name.replace(/\s*\([^)]*\)/g, "").trim(), fromM, toM });
  }
  const swaps = route.legs.slice(0, -1).map((l): SharePoint => ({ ll: [l.to.lon, l.to.lat], name: rackName(l.to.name), atM: cum[l.endIndex] }));
  const parks = swaps.filter(inside);

  const tiers = route.segments
    .map((s) => ({ tier: s.tier, fromM: Math.max(cum[s.from], cut.from), toM: Math.min(cum[s.to], cut.to) }))
    .filter((s) => s.toM > s.fromM);

  // The legs as the route file needs them. A hidden end carries nothing of the real one: no rack, walk or name.
  const stopAt = (kind: "start" | "end", p: ShareEnd) => ({ kind, lon: p.ll[0], lat: p.ll[1], name: p.hidden ? (p.name ? `near ${p.name}` : "") : "" });
  const legs = route.legs.map((l): Leg => ({ ...l }));
  if (hide && legs.length) {
    legs[0].from = stopAt("start", start);
    if (cut.hideEnd) legs[legs.length - 1].to = stopAt("end", end);
  }
  const kept = legs.filter((l, i) => i === legs.length - 1 || !hide || parks.some((p) => p.atM === cum[l.endIndex]));
  if (kept.length && legs.length) kept[0] = { ...kept[0], from: legs[0].from };

  return {
    title: titleOf(src, { start, end, loop, hide }),
    coords, cumM, start, end, loop, stops: stops.filter(inside), parks, sections, tiers, legs: kept,
    distanceM: route.distanceM, timeS: route.timeS, tierM: route.tierM.slice(),
    parkCount: src.capMinutes ? swaps.length : 0,
    capMinutes: src.capMinutes,
    underCap: !route.legs.some((l) => l.overCap),
    hiddenM: hide ? cut.from : 0,
  };
}

// ------------------------------------------------------------ words

export const kmLabel = (m: number) => `${kmText(m)} km`;
export function timeLabel(s: number): string {
  const m = Math.max(1, Math.round(s / 60));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

const KINDS = ["park connectors", "cycling paths", "shared paths", "footpaths", "quiet roads", "roads"];

/** The one line about paths, and the share of the route it is about. */
export function pathFact(r: Pick<ShareRoute, "tierM">): { text: string; share: number } {
  const sum = r.tierM.reduce((a, b) => a + b, 0) || 1;
  const pcn = r.tierM[0] / sum, both = (r.tierM[0] + r.tierM[1]) / sum;
  const pct = (x: number) => Math.round(x * 100);
  if (pct(both) >= 20) {
    return pct(both) - pct(pcn) < 3 ? { text: `${pct(pcn)}% on park connectors`, share: pcn }
      : pct(pcn) < 3 ? { text: `${pct(both)}% on cycling paths`, share: both }
      : { text: `${pct(both)}% on park connectors and cycling paths`, share: both };
  }
  const top = r.tierM.reduce((b, v, i) => (v > r.tierM[b] ? i : b), 0);
  return { text: `${pct(r.tierM[top] / sum)}% on ${KINDS[top]}`, share: r.tierM[top] / sum };
}

/** "2 parking stops, so each rental ride stays under 30 min", or null on your own bike. */
export function rentalFact(r: ShareRoute, short = false): string | null {
  if (!r.capMinutes) return null;
  const n = r.parkCount;
  const stops = `${n} ${short ? "rental " : ""}parking stop${n === 1 ? "" : "s"}`;
  if (!n) return r.underCap ? (short ? "One free rental ride" : `One rental ride, under the free ${r.capMinutes} min`) : null;
  return !short && r.underCap ? `${stops}, so each rental ride stays under ${r.capMinutes} min` : short ? stops : `${stops} for rental bikes`;
}

/** What the ride is like between two places: a connector the rider chose, or else the main kind of path. */
export function stretch(r: ShareRoute, fromM: number, toM: number): string | null {
  const named = r.sections.filter((s) => s.fromM >= fromM - 30 && s.fromM < toM - 30).map((s) => s.name);
  // One line has room for one full name. With more, "Park Connector" is what can go.
  const all = [...new Set(named)], uniq = all.length > 1 ? all.map((n) => n.replace(/ Park Connector$/, "")) : all;
  if (uniq.length) return `then along ${uniq.length > 2 ? `${uniq[0]}, ${uniq[1]} and more` : uniq.join(" and ")}`;
  const by = [0, 0, 0, 0, 0, 0];
  let sum = 0;
  for (const t of r.tiers) {
    const m = Math.min(t.toM, toM) - Math.max(t.fromM, fromM);
    if (m > 0) { by[t.tier] += m; sum += m; }
  }
  if (sum < 50) return null;
  const top = by.reduce((b, v, i) => (v > by[b] ? i : b), 0);
  // Lengths match the distances beside the stops, which count from the real start.
  const share = by[top] / sum, len = kmLabel((toM >= r.end.atM ? r.distanceM : toM) - (fromM <= r.start.atM ? 0 : fromM));
  return share >= 0.9 ? `then ${len} on ${KINDS[top]}` : share >= 0.5 ? `then ${len}, mostly on ${KINDS[top]}` : `then ${len} on a mix of paths`;
}

export const placeCount = (r: ShareRoute) => (r.stops.length ? `${r.stops.length} stop${r.stops.length === 1 ? "" : "s"}` : null);

export const caption = (r: ShareRoute) =>
  `${r.title}${/\bkm\b/.test(r.title) ? "" : `, ${kmLabel(r.distanceM)}`}, about ${timeLabel(r.timeS)} by bike. ${pathFact(r).text}.`;

/** Safe for any phone: plain letters, digits and dashes. */
export const fileName = (r: ShareRoute, ext: string, extra = "") =>
  `${["kayuh", ...r.title.normalize("NFKD").replace(/[^A-Za-z0-9 .-]+/g, "").toLowerCase().split(/[\s.-]+/), extra].filter(Boolean).join("-").slice(0, 70).replace(/-$/, "")}.${ext}`;

/** The route file, from the shared version of the route only. */
export function shareGpx(r: ShareRoute): string {
  return toGpx({ coords: r.coords, legs: r.legs } as RouteResult, r.title);
}
