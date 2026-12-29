/**
 * Riding a chosen line (a section of a park connector). The line is geometry, never edge IDs:
 * it is matched to the graph afresh on every plan, so it survives rebuilds.
 */
import type { Searcher, Step } from "./astar.ts";
import { haversine, type LonLat } from "./geo.ts";
import { edgeCoords, nearestNode, nodeLL, type Graph } from "./graph.ts";
import type { CostModel } from "./profile.ts";

const SAMPLE_M = 60;          // spacing of the points the matched path is pinned to
const SNAP_M = 8;             // tight, so a sample never pins the route to the path alongside
const END_SNAP_M = 100;      // the two ends may be a little further out
const CORRIDOR_M = 20;       // edges this close to the line are on it
const OFF_LINE_COST = 6;     // everything else costs this much more while following
const SPUR_M = 80;           // out-and-back stubs shorter than this are snapping noise
const FOLLOWED_M = 25;       // the route covers a stretch of the line if it comes this close

/** Metres east/north of a reference latitude: plenty accurate at Singapore's scale. */
const M_PER_DEG = 111_195;
const xy = ([lon, lat]: LonLat): [number, number] => [lon * M_PER_DEG * Math.cos(1.35 * Math.PI / 180), lat * M_PER_DEG];

export function lineLength(line: LonLat[]): number {
  let m = 0;
  for (let i = 1; i < line.length; i++) m += haversine(...line[i - 1], ...line[i]);
  return m;
}

/** The part of a path between two distances along it (metres). fromM > toM gives it reversed. */
export function cutLine(line: LonLat[], fromM: number, toM: number): LonLat[] {
  if (fromM > toM) return cutLine(line, toM, fromM).reverse();
  const out: LonLat[] = [];
  let at = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const len = haversine(...a, ...b);
    const lerp = (m: number): LonLat => {
      const t = len ? Math.min(1, Math.max(0, (m - at) / len)) : 0;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };
    if (at + len >= fromM && at <= toM) {
      if (!out.length) out.push(lerp(fromM));
      out.push(lerp(toM));
    }
    at += len;
  }
  return out;
}

/** The section in whichever direction gives the shorter way in from `prev` and out to `next`. */
export function orientSection(line: LonLat[], prev: LonLat, next?: LonLat | null): LonLat[] {
  const a = line[0], b = line[line.length - 1];
  const cost = (s: LonLat, e: LonLat) => haversine(...prev, ...s) + (next ? haversine(...e, ...next) : 0);
  return cost(b, a) < cost(a, b) ? line.slice().reverse() : line.slice();
}

/** Points every `stepM` along a line, both ends included. */
function sample(line: LonLat[], stepM: number): LonLat[] {
  const out: LonLat[] = [line[0]];
  let due = stepM;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const len = haversine(...a, ...b);
    let at = due;
    for (; at < len; at += stepM) out.push([a[0] + ((b[0] - a[0]) * at) / len, a[1] + ((b[1] - a[1]) * at) / len]);
    due = at - len;
  }
  out.push(line[line.length - 1]);
  return out;
}

/** Spatial hash of short segments, to ask "is this point within r of the line?" quickly. */
function proximity(lines: LonLat[][], radiusM: number): (p: LonLat) => boolean {
  const cells = new Map<string, [number, number, number, number][]>();
  const key = (x: number, y: number) => `${Math.floor(x / radiusM)},${Math.floor(y / radiusM)}`;
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      const [ax, ay] = xy(line[i - 1]), [bx, by] = xy(line[i]);
      const seg: [number, number, number, number] = [ax, ay, bx, by];
      const seen = new Set<string>();
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / radiusM));
      for (let k = 0; k <= n; k++) {
        const c = key(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n);
        if (seen.has(c)) continue;
        seen.add(c);
        const list = cells.get(c);
        if (list) list.push(seg);
        else cells.set(c, [seg]);
      }
    }
  }
  return (p) => {
    const [x, y] = xy(p);
    const cx = Math.floor(x / radiusM), cy = Math.floor(y / radiusM);
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cy - 1; j <= cy + 1; j++) {
        for (const [ax, ay, bx, by] of cells.get(`${i},${j}`) ?? []) {
          const dx = bx - ax, dy = by - ay;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
          if (Math.hypot(x - ax - t * dx, y - ay - t * dy) <= radiusM) return true;
        }
      }
    }
    return false;
  };
}

/** Metres of `line` that the ridden geometry covers. */
export function followedM(line: LonLat[], ridden: LonLat[]): number {
  const near = proximity([ridden], FOLLOWED_M);
  const pts = sample(line, 10);
  return (lineLength(line) * pts.filter(near).length) / pts.length;
}

/** The profile's costs with everything away from the line made expensive. */
function corridorCost(g: Graph, line: LonLat[], cm: CostModel): CostModel {
  const near = proximity([line], CORRIDOR_M);
  const edgeCost = cm.edgeCost.map((c) => c * OFF_LINE_COST);
  const { lon0, lat0, cols, rows, cellStart, cellNodes } = g.grid;
  const CELL = 0.002; // as in graph.ts
  const cells = new Set<number>();
  for (const [lon, lat] of sample(line, 100)) {
    const cx = Math.floor((lon - lon0) / CELL), cy = Math.floor((lat - lat0) / CELL);
    for (let x = Math.max(0, cx - 1); x <= Math.min(cols - 1, cx + 1); x++) {
      for (let y = Math.max(0, cy - 1); y <= Math.min(rows - 1, cy + 1); y++) cells.add(x + y * cols);
    }
  }
  for (const c of cells) {
    for (let k = cellStart[c]; k < cellStart[c + 1]; k++) {
      const n = cellNodes[k];
      if (!near(nodeLL(g, n))) continue;
      for (let a = g.adjStart[n]; a < g.adjStart[n + 1]; a++) {
        const e = g.adjEntry[a] >>> 1;
        // Both ends and the shape in between must hug the line, or it is a side path.
        if (edgeCoords(g, e, false).every(near)) edgeCost[e] = cm.edgeCost[e];
      }
    }
  }
  return { edgeCost, nodeCost: cm.nodeCost };
}

/** Drop short out-and-back stubs left by pinning a sample to a node just off the path. */
function trimSpurs(g: Graph, steps: Step[]): Step[] {
  const out: Step[] = [];
  for (let i = 0; i < steps.length; i++) {
    let n = 0, m = 0;
    while (n < out.length && i + n < steps.length) {
      const a = out[out.length - 1 - n], b = steps[i + n];
      if (a.edge !== b.edge || a.backward === b.backward || m + g.edgeLen[a.edge] > SPUR_M) break;
      m += g.edgeLen[a.edge];
      n++;
    }
    if (n) {
      out.length -= n;
      i += n - 1;
    } else out.push(steps[i]);
  }
  return out;
}

export interface SectionPath {
  /** Where to join the section. */
  start: number;
  /** The matched path in pieces, so that it can be split between rental legs. */
  chunks: { from: number; to: number; steps: Step[] }[];
  /** Costs for getting back onto the section (after a parking stop). */
  cm: CostModel;
}

/** Match a line to the graph in its own direction. Null if no rideable path lies near it. */
export function matchSection(g: Graph, searcher: Searcher, line: LonLat[], cm: CostModel): SectionPath | null {
  if (line.length < 2) return null;
  const pts = sample(line, SAMPLE_M);
  const nodes: number[] = [];
  pts.forEach(([lon, lat], i) => {
    const maxM = i === 0 || i === pts.length - 1 ? END_SNAP_M : SNAP_M;
    const hit = nearestNode(g, lon, lat, { nice: true, core: true, maxM }) ?? nearestNode(g, lon, lat, { core: true, maxM });
    if (hit && hit.node !== nodes[nodes.length - 1]) nodes.push(hit.node);
  });
  if (nodes.length < 2) return null;
  const corridor = corridorCost(g, line, cm);
  const steps: Step[] = [];
  let at = nodes[0];
  for (let i = 1; i < nodes.length; i++) {
    const r = searcher.route(at, nodes[i], corridor);
    if (!r) continue;
    // A huge way round means this node is on the wrong side of a barrier: skip it.
    const straight = haversine(...nodeLL(g, at), ...nodeLL(g, nodes[i]));
    const length = r.steps.reduce((s, st) => s + g.edgeLen[st.edge], 0);
    if (i < nodes.length - 1 && length > 2 * straight + 80) continue;
    steps.push(...r.steps);
    at = nodes[i];
  }
  const path = trimSpurs(g, steps);
  if (!path.length) return null;

  const stepFrom = (s: Step) => (s.backward ? g.edgeTo[s.edge] : g.edgeFrom[s.edge]);
  const stepTo = (s: Step) => (s.backward ? g.edgeFrom[s.edge] : g.edgeTo[s.edge]);
  const chunks: SectionPath["chunks"] = [];
  let first = 0, m = 0;
  path.forEach((s, i) => {
    m += g.edgeLen[s.edge];
    if (m < SAMPLE_M && i < path.length - 1) return;
    chunks.push({ from: stepFrom(path[first]), to: stepTo(s), steps: path.slice(first, i + 1) });
    first = i + 1;
    m = 0;
  });
  return { start: stepFrom(path[0]), chunks, cm: corridor };
}
