/** Human place names for points ("Bukit Panjang MRT", "Springleaf Nature Park"), from Kayuh's own POIs. */
import { haversine, type LonLat, type Poi } from "@kayuh/router";
import { router } from "./routerClient.ts";
import type { NamedWay } from "./nearby.ts";
import { isGeneric, UNNAMED } from "./pointNames.ts";

export interface Place { lon: number; lat: number; name: string; kind: "mrt" | "park" | "hawker" }

let places: Promise<Place[]> | null = null;

function load(): Promise<Place[]> {
  return (places ??= router.pois().then((pois: Poi[]) => {
    const out: Place[] = [];
    for (const p of pois) {
      const n = (p.n ?? "").trim();
      if (!n) continue;
      if (p.k === "mrt") out.push({ lon: p.lon, lat: p.lat, name: n, kind: "mrt" });
      // "Bedok South Road Blk 16 (Bedok Food Centre)" → "Bedok Food Centre"
      else if (p.k === "hawker") out.push({ lon: p.lon, lat: p.lat, name: n.match(/\(([^)]+)\)\s*$/)?.[1] ?? n, kind: "hawker" });
      // "NParks rack · Springleaf Nature Park (Pcn)" → "Springleaf Nature Park"
      else if (p.k === "parking" && (p as Poi & { t?: string }).t === "NParks rack") {
        out.push({ lon: p.lon, lat: p.lat, name: n.replace(/^.*?·\s*/, "").replace(/\s*\([^)]*\)\s*/g, " ").trim(), kind: "park" });
      }
    }
    return out;
  }).catch(() => []));
}

/** The best short name for a point, or null if there's nothing recognisable nearby. */
export async function placeName([lon, lat]: LonLat): Promise<string | null> {
  const all = await load();
  let best: { p: Place; score: number } | null = null, town: { p: Place; d: number } | null = null;
  for (const p of all) {
    const d = haversine(lon, lat, p.lon, p.lat);
    // A station is a better landmark than a food centre at the same distance.
    const reach = p.kind === "mrt" ? 500 : p.kind === "park" ? 400 : 250;
    if (d <= reach && (!best || d / reach < best.score)) best = { p, score: d / reach };
    if (p.kind === "mrt" && d <= 4000 && (!town || d < town.d)) town = { p, d };
  }
  if (best) return best.p.kind === "mrt" ? `${best.p.name} MRT` : best.p.name;
  return town?.p.name ?? null;
}

/** Close enough to call it the place itself, not "near" it. */
const AT_M = 40;
/** How far each kind of landmark still says something about a point. */
const REACH = { mrt: 450, park: 350, path: 250, hawker: 200 };

/**
 * A name for a point picked on the map: "Near Punggol Waterway". Takes the landmark that is closest for its kind
 * (station, park, named path, food centre), then the street, then the area. Names in `used` are skipped while there
 * is another one, so two stops in the same park don't read the same.
 */
export function landmarkName([lon, lat]: LonLat, places: Place[], ways: NamedWay[], used: string[] = []): string {
  const near = (name: string, dist: number) => (dist <= AT_M ? name : `Near ${name}`);
  const found: { label: string; score: number }[] = [];
  let town: { name: string; d: number } | null = null;
  for (const p of places) {
    const d = haversine(lon, lat, p.lon, p.lat);
    if (d <= REACH[p.kind]) found.push({ label: near(p.kind === "mrt" ? `${p.name} MRT` : p.name, d), score: d / REACH[p.kind] });
    if (p.kind === "mrt" && d <= 4000 && (!town || d < town.d)) town = { name: p.name, d };
  }
  for (const w of ways) if (w.tier <= 2 && w.dist <= REACH.path) found.push({ label: near(w.name, w.dist), score: w.dist / REACH.path });
  found.sort((a, b) => a.score - b.score);
  // Streets only when nothing better is close: they say less than a park or a station.
  for (const w of ways) if (w.tier > 2 && w.dist <= 150) found.push({ label: near(w.name, w.dist), score: 1 });
  const bare = (s: string) => s.replace(/^Near /, "").toLowerCase();
  const taken = new Set(used.map(bare));
  const best = found.find((f) => !taken.has(bare(f.label))) ?? found[0];
  return best?.label ?? (town ? `${town.name} area` : UNNAMED);
}

/** landmarkName() with Kayuh's own data. Never throws: without data it falls back to "Dropped pin". */
export async function pinName(ll: LonLat, used: string[] = []): Promise<string> {
  const [all, ways] = await Promise.all([load(), router.waysNear(ll).catch(() => [])]);
  return landmarkName(ll, all, ways, used);
}

/**
 * A ride title like "Bukit Panjang → Springleaf Nature Park": keeps the names the rider chose,
 * replaces generic ones ("My location") with the nearest landmark to that end of the ride.
 */
export async function rideTitle(name: string, start: LonLat | undefined, end: LonLat | undefined): Promise<string> {
  const parts = name.split("→").map((s) => s.trim());
  if (parts.length !== 2 || !start || !end) return name;
  const [a, b] = await Promise.all([
    isGeneric(parts[0]) ? placeName(start) : parts[0],
    isGeneric(parts[1]) ? placeName(end) : parts[1],
  ]);
  return `${a ?? parts[0]} → ${b ?? parts[1]}`;
}
