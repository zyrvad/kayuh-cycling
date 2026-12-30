/** The quiet map behind a route picture: land, water, green and roads, without any names (the picture adds its own). */
import type { Map as MapLibre, StyleSpecification } from "maplibre-gl";
import { loadMapLibre } from "../mapSnapshot.ts";
import type { View } from "./layout.ts";

/** `light` for pictures A and B, `green` for C, which only shows the water. */
export type Theme = "light" | "green";
export const GROUND: Record<Theme, string> = { light: "#F3F4F0", green: "#17804F" };

const TILES = "https://tiles.openfreemap.org/planet";
const WAIT_MS = 9000;
/** After a failure, don't make the rider wait for the next two pictures as well. */
const RETRY_MS = 30_000;

const width = (stops: [number, number][], k = 1) => ["interpolate", ["exponential", 1.4], ["zoom"], ...stops.flatMap(([z, w]) => [z, w * k])];

function styleFor(theme: Theme): StyleSpecification {
  const src = { source: "base" } as const;
  const round = { "line-cap": "round", "line-join": "round" };
  const roads = (id: string, classes: string[], color: string, w: unknown, minzoom = 0) => ({
    id, type: "line", ...src, "source-layer": "transportation", minzoom, layout: round,
    filter: ["match", ["get", "class"], classes, true, false], paint: { "line-color": color, "line-width": w },
  });
  const main = ["primary", "secondary", "tertiary"], fast = ["motorway", "trunk"];
  const mainW: [number, number][] = [[9, 0.5], [11, 1.4], [13, 3.6], [16, 11]], fastW: [number, number][] = [[9, 1.2], [11, 2.6], [13, 5.5], [16, 14]];
  const water = theme === "light" ? "#C6D3D6" : "#126C42";
  const layers = [
    { id: "ground", type: "background", paint: { "background-color": GROUND[theme] } },
    ...(theme === "light" ? [
      { id: "green", type: "fill", ...src, "source-layer": "landcover", filter: ["match", ["get", "class"], ["wood", "grass", "wetland"], true, false], paint: { "fill-color": "#E1EADC" } },
      { id: "park", type: "fill", ...src, "source-layer": "park", paint: { "fill-color": "#E1EADC" } },
    ] : []),
    { id: "water", type: "fill", ...src, "source-layer": "water", paint: { "fill-color": water } },
    { id: "waterway", type: "line", ...src, "source-layer": "waterway", layout: round, paint: { "line-color": water, "line-width": width([[10, 0.6], [13, 2], [16, 6]]) } },
    ...(theme === "light" ? [
      roads("minor", ["minor", "service"], "#FFFFFF", width([[12, 0.4], [13, 1], [14, 2.2], [16, 7]]), 12),
      roads("main-edge", main, "#DEE2DB", width(mainW, 1.35)),
      roads("main", main, "#FFFFFF", width(mainW)),
      roads("fast", fast, "#D9DDD7", width(fastW)),
    ] : []),
  ];
  return { version: 8, sources: { base: { type: "vector", url: TILES } }, layers } as unknown as StyleSpecification;
}

let rig: { map: MapLibre; el: HTMLElement; theme: Theme } | null = null;
let failedAt = -Infinity;
let queue: Promise<unknown> = Promise.resolve();

async function draw(view: View, w: number, h: number, theme: Theme): Promise<HTMLCanvasElement> {
  const maplibregl = await loadMapLibre();
  if (!rig) {
    const el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = "position:fixed;left:-10000px;top:0;pointer-events:none;visibility:hidden";
    document.body.appendChild(el);
    el.style.width = `${w / 2}px`;
    el.style.height = `${h / 2}px`;
    // Half size at twice the detail: a quarter of the tiles, and lines that hold up when the picture is seen small.
    const map = new maplibregl.Map({
      container: el, style: styleFor(theme), interactive: false, attributionControl: false, fadeDuration: 0, trackResize: false,
      pixelRatio: 2, center: view.center, zoom: view.zoom - 1, canvasContextAttributes: { preserveDrawingBuffer: true },
    } as ConstructorParameters<typeof maplibregl.Map>[0]);
    rig = { map, el, theme };
  }
  const { map, el } = rig;
  await new Promise<void>((resolve, reject) => {
    const done = (e?: Error) => { clearTimeout(timer); map.off("idle", ok); map.off("error", bad); if (e) reject(e); else resolve(); };
    const ok = () => done(), bad = () => done(new Error("map tiles"));
    const timer = setTimeout(() => done(new Error("map timeout")), WAIT_MS);
    map.on("idle", ok);
    map.on("error", bad);
    if (rig!.theme !== theme) { map.setStyle(styleFor(theme)); rig!.theme = theme; }
    el.style.width = `${w / 2}px`;
    el.style.height = `${h / 2}px`;
    map.resize();
    map.jumpTo({ center: view.center, zoom: view.zoom - 1 });
    map.triggerRepaint();
  });
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  out.getContext("2d")!.drawImage(map.getCanvas(), 0, 0, w, h);
  return out;
}

/** The map for a view, or null when it can't be loaded: the picture then stands on plain ground. */
export function basemap(view: View, w: number, h: number, theme: Theme): Promise<HTMLCanvasElement | null> {
  const job = queue.then(async () => {
    if (performance.now() - failedAt < RETRY_MS) return null;
    try { return await draw(view, w, h, theme); } catch {
      failedAt = performance.now();
      closeBasemap();
      return null;
    }
  });
  queue = job;
  return job;
}

/** Give the graphics memory back when the share sheet closes. */
export function closeBasemap() {
  rig?.map.remove();
  rig?.el.remove();
  rig = null;
}
