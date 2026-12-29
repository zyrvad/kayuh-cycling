/** Named paths and streets around a point, from the routing graph. Runs in the router worker. */
import { edgeCoords, edgeName, type Graph } from "@kayuh/router";

export interface NamedWay { name: string; tier: number; dist: number }

/** Names shared by paths all over the island: true, but no help in finding a place. */
const VAGUE = /^(cycling path network|town council cycling path|cpn|pcn|park connector( network)?|footpath|shortcut|sheltered walk path)$/i;
const M_PER_DEG = 111_320;

/** Each named way within `maxM`, nearest first. */
export function waysNear(g: Graph, lon: number, lat: number, maxM = 250): NamedWay[] {
  const kx = M_PER_DEG * Math.cos((lat * Math.PI) / 180);
  // Look a little further than maxM for nodes: a long path can pass close by with both its ends further off.
  const reach = maxM + 250;
  const { lon0, lat0, cols, rows, cellStart, cellNodes } = g.grid;
  const cell = 0.002; // GRID_DEG in packages/router/src/graph.ts (test/nearby.test.ts fails if they drift apart)
  const span = Math.ceil(reach / (cell * M_PER_DEG)) + 1;
  const cx = Math.floor((lon - lon0) / cell), cy = Math.floor((lat - lat0) / cell);
  const best = new Map<string, NamedWay>();
  const seen = new Set<number>();
  for (let y = Math.max(0, cy - span); y <= Math.min(rows - 1, cy + span); y++) {
    for (let x = Math.max(0, cx - span); x <= Math.min(cols - 1, cx + span); x++) {
      const c = x + y * cols;
      for (let k = cellStart[c]; k < cellStart[c + 1]; k++) {
        const n = cellNodes[k];
        for (let a = g.adjStart[n]; a < g.adjStart[n + 1]; a++) {
          const e = g.adjEntry[a] >>> 1;
          if (seen.has(e)) continue;
          seen.add(e);
          const name = edgeName(g, e).trim();
          if (!name || VAGUE.test(name)) continue;
          const pts = edgeCoords(g, e, false);
          let dist = Infinity;
          for (let i = 1; i < pts.length; i++) {
            const ax = (pts[i - 1][0] - lon) * kx, ay = (pts[i - 1][1] - lat) * M_PER_DEG;
            const dx = (pts[i][0] - pts[i - 1][0]) * kx, dy = (pts[i][1] - pts[i - 1][1]) * M_PER_DEG;
            const len2 = dx * dx + dy * dy;
            const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
            dist = Math.min(dist, Math.hypot(ax + t * dx, ay + t * dy));
          }
          const had = best.get(name);
          if (dist <= maxM && (!had || dist < had.dist)) best.set(name, { name, tier: Math.min(g.edgeTier[e], had?.tier ?? 9), dist });
          else if (had) had.tier = Math.min(had.tier, g.edgeTier[e]);
        }
      }
    }
  }
  return [...best.values()].sort((a, b) => a.dist - b.dist);
}
