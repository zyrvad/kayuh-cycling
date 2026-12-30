/** Arranging a route picture: fitting the map, keeping markers apart, placing names, spacing the line. No canvas here. */
import type { LonLat } from "@kayuh/router";

export type XY = [number, number];
export interface Box { x: number; y: number; w: number; h: number }

// ------------------------------------------------------------ map view

/** Zoom is for 512 px tiles, at picture pixels. */
export interface View { center: LonLat; zoom: number; project: (ll: LonLat) => XY; pxPerM: number }

const mx = (lon: number) => (lon + 180) / 360;
const my = (lat: number) => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
const MAX_ZOOM = 17;

/** The view of a `w` x `h` picture that puts the whole line inside `area`, as large as it goes. */
export function fitView(coords: LonLat[], w: number, h: number, area: Box): View {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [lon, lat] of coords) {
    const x = mx(lon), y = my(lat);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const scale = Math.min(area.w / Math.max(1e-9, x1 - x0), area.h / Math.max(1e-9, y1 - y0), 512 * 2 ** MAX_ZOOM);
  // Middle of the line in the middle of the area, then back to the middle of the picture.
  const cx = (x0 + x1) / 2 + (w / 2 - (area.x + area.w / 2)) / scale;
  const cy = (y0 + y1) / 2 + (h / 2 - (area.y + area.h / 2)) / scale;
  const lat = (360 / Math.PI) * Math.atan(Math.exp((0.5 - cy) * 2 * Math.PI)) - 90;
  return {
    center: [cx * 360 - 180, lat], zoom: Math.log2(scale / 512),
    project: ([lon, la]) => [(mx(lon) - cx) * scale + w / 2, (my(la) - cy) * scale + h / 2],
    pxPerM: scale / (40_075_016 * Math.cos((lat * Math.PI) / 180)),
  };
}

// ------------------------------------------------------------ markers

export interface Marker { x: number; y: number; r: number; /** Where it really is, when it had to move. */ from?: XY; fixed?: boolean }

/** Push markers apart until none overlap (as far as they can go), remembering where each one belongs. */
export function spreadMarkers<T extends Marker>(markers: T[], bounds: Box, gap = 4): T[] {
  const out = markers.map((m) => ({ ...m }));
  for (let round = 0; round < 80; round++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      const a = out[i], b = out[j];
      let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      const need = a.r + b.r + gap;
      if (d >= need - 0.5 || (a.fixed && b.fixed)) continue;
      if (d < 0.01) { const t = 2.4 * (i + j); dx = Math.cos(t); dy = Math.sin(t); d = 1; }
      const push = (need - Math.hypot(b.x - a.x, b.y - a.y)) / (a.fixed || b.fixed ? 1 : 2);
      if (!a.fixed) { a.x -= (dx / d) * push; a.y -= (dy / d) * push; }
      if (!b.fixed) { b.x += (dx / d) * push; b.y += (dy / d) * push; }
      moved = true;
    }
    for (const m of out) {
      m.x = Math.min(bounds.x + bounds.w - m.r, Math.max(bounds.x + m.r, m.x));
      m.y = Math.min(bounds.y + bounds.h - m.r, Math.max(bounds.y + m.r, m.y));
    }
    if (!moved) break;
  }
  out.forEach((m, i) => { const o = markers[i]; if (Math.hypot(m.x - o.x, m.y - o.y) > 5) m.from = [o.x, o.y]; });
  return out;
}

// ------------------------------------------------------------ text

export type Measure = (s: string) => number;

export function ellipsize(text: string, max: number, measure: Measure): string {
  if (measure(text) <= max) return text;
  const chars = [...text];
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(`${chars.slice(0, mid).join("").trimEnd()}…`) <= max) lo = mid; else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join("").trimEnd()}…`;
}

/** Up to `lines` lines no wider than `max`, evened out so the last isn't one stray word. Null if it doesn't fit. */
export function wrap(text: string, max: number, lines: number, measure: Measure): string[] | null {
  const words = text.trim().split(/\s+/);
  const greedy = (width: number): string[] | null => {
    const out: string[] = [];
    let line = "";
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (measure(next) <= width) { line = next; continue; }
      if (!line || measure(w) > width) return null;
      out.push(line);
      line = w;
    }
    return [...out, line];
  };
  const base = greedy(max);
  if (!base || base.length > lines) return null;
  // Narrow the column while the number of lines stays the same.
  let best = base;
  for (let width = max * 0.95; width > max * 0.3; width -= max * 0.05) {
    const t = greedy(width);
    if (!t || t.length > base.length) break;
    best = t;
  }
  return best;
}

/** `wrap`, cutting the text short when it has to. */
export function wrapCut(text: string, max: number, lines: number, measure: Measure): string[] {
  const fit = wrap(text, max, lines, measure);
  if (fit) return fit;
  const words = text.trim().split(/\s+/);
  const out: string[] = [];
  let i = 0;
  while (out.length < lines - 1 && i < words.length) {
    let line = "";
    while (i < words.length && measure(line ? `${line} ${words[i]}` : words[i]) <= max) line = line ? `${line} ${words[i++]}` : words[i++];
    if (!line) break;
    out.push(line);
  }
  const rest = words.slice(i).join(" ");
  return rest ? [...out, ellipsize(rest, max, measure)] : out;
}

// ------------------------------------------------------------ names on the map

export interface LabelItem { x: number; y: number; r: number; /** Its own line above the name, such as "Start:". */ prefix?: string; text: string }
export interface Label { lines: string[]; align: "left" | "center" | "right"; /** Text anchor (left, middle or right) of the first line's top. */ x: number; y: number; box: Box }

const hits = (a: Box, b: Box, pad = 0) => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
const inBox = ([x, y]: XY, b: Box) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
/** Points every 8 px along a line, so covered length can be counted. */
function dots(line: XY[], step = 8): XY[] {
  const out: XY[] = [];
  let left = 0;
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = line[i - 1], [bx, by] = line[i];
    const d = Math.hypot(bx - ax, by - ay);
    for (let at = left; at < d; at += step) out.push([ax + ((bx - ax) * at) / d, ay + ((by - ay) * at) / d]);
    left = (left - d) % step;
    if (left < 0) left += step;
  }
  return out;
}

/** A name may cross the route for about this long and still read well. */
const MAX_COVER_PX = 72;

/**
 * A spot next to its marker for every name, with nothing overlapping or cut off and as little of the route covered as
 * possible. Null when they don't all fit: the picture then lists the names under the map instead.
 */
export function placeLabels(items: LabelItem[], o: { bounds: Box; line: XY[]; markers: Marker[]; blocks?: Box[]; measure: Measure; lineH: number; maxW: number; cover?: number }): Label[] | null {
  const route = dots(o.line);
  const options = items.map((it) => {
    const shapes = [1, 2, 3].flatMap((n) => { const w = wrap(it.text, o.maxW, n, o.measure); return w && w.length === n ? [w] : []; });
    const two = it.text.includes(" ") ? wrap(it.text, Math.max(o.measure(it.text) * 0.68, o.lineH * 3), 2, o.measure) : null;
    if (two?.length === 2 && two.every((s) => o.measure(s) <= o.maxW)) shapes.push(two);
    if (!shapes.length) shapes.push(wrapCut(it.text, o.maxW, 2, o.measure));
    const out: { label: Label; cost: number }[] = [];
    for (const shape of shapes) {
      const lines = it.prefix ? [it.prefix, ...shape] : shape;
      const w = Math.max(...lines.map(o.measure)), h = lines.length * o.lineH;
      const g = it.r + 12, d = it.r * 0.72 + 8;
      const spots: [number, number, Label["align"], number][] = [
        [it.x + g, it.y - h / 2, "left", 0], [it.x - g, it.y - h / 2, "right", 0],
        [it.x, it.y + g - 4, "center", 3], [it.x, it.y - g + 4 - h, "center", 3],
        [it.x + d, it.y + d - 6, "left", 4], [it.x + d, it.y - d + 6 - h, "left", 4],
        [it.x - d, it.y + d - 6, "right", 4], [it.x - d, it.y - d + 6 - h, "right", 4],
        // Above or below, but running off to one side.
        [it.x - it.r, it.y + g - 4, "left", 6], [it.x - it.r, it.y - g + 4 - h, "left", 6],
        [it.x + it.r, it.y + g - 4, "right", 6], [it.x + it.r, it.y - g + 4 - h, "right", 6],
      ];
      for (const [x, y, align, pref] of spots) {
        const box: Box = { x: align === "left" ? x : align === "right" ? x - w : x - w / 2, y, w, h };
        const b = o.bounds;
        if (box.x < b.x || box.y < b.y || box.x + w > b.x + b.w || box.y + h > b.y + b.h) continue;
        if (o.blocks?.some((k) => hits(box, k, 4))) continue;
        if (o.markers.some((m) => hits(box, { x: m.x - m.r, y: m.y - m.r, w: 2 * m.r, h: 2 * m.r }, 2))) continue;
        const covered = route.reduce((n, p) => n + (inBox(p, box) ? 8 : 0), 0);
        if (covered > (o.cover ?? MAX_COVER_PX)) continue;
        out.push({ label: { lines, align, x, y, box }, cost: covered + pref + (lines.length - 1) * 2 });
      }
    }
    return out.sort((p, q) => p.cost - q.cost).slice(0, 20);
  });
  if (options.some((c) => !c.length)) return null;

  // Hardest name first, then try the rest around it, keeping the cheapest full set.
  const order = items.map((_, i) => i).sort((a, b) => options[a].length - options[b].length);
  const placed: Label[] = new Array(items.length);
  let best: Label[] | null = null, bestCost = Infinity, tries = 0;
  const go = (k: number, cost: number) => {
    if (cost >= bestCost || tries++ > 20_000) return;
    if (k === order.length) { best = placed.slice(); bestCost = cost; return; }
    const i = order[k];
    for (const c of options[i]) {
      // Side by side, two names need a clear gap or they read as one.
      const b = c.label.box, roomy = { ...b, x: b.x - 24, w: b.w + 48 };
      if (order.slice(0, k).some((j) => hits(roomy, placed[j].box, 6))) continue;
      placed[i] = c.label;
      go(k + 1, cost + c.cost);
    }
  };
  go(0, 0);
  return best;
}

// ------------------------------------------------------------ lists

/** The list with its middle left out when there are too many: "and 5 more stops" stands in for them. */
export function elide<T>(list: T[], max: number): (T | { more: number })[] {
  if (list.length <= max) return list;
  const head = Math.ceil((max - 1) / 2), tail = max - 1 - head;
  return [...list.slice(0, head), { more: list.length - head - tail }, ...(tail ? list.slice(-tail) : [])];
}

/** Rows down a line of `height`: every row keeps its minimum, and room left over goes by distance. */
export function spaceRows(rows: { min: number; atM: number }[], height: number): number[] {
  const need = rows.slice(0, -1).reduce((s, r) => s + r.min, 0);
  const spare = Math.max(0, height - need);
  const total = Math.max(1, rows[rows.length - 1].atM - rows[0].atM);
  const ys = [0];
  for (let i = 1; i < rows.length; i++) ys.push(ys[i - 1] + rows[i - 1].min + (spare * (rows[i].atM - rows[i - 1].atM)) / total);
  return ys;
}
