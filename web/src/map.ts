import type { LonLat, Poi, RouteResult } from "@kayuh/router";
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, LngLatBoundsLike } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { angleDiff } from "./heading.ts";
import { TIER_COLORS, TIER_LABELS } from "./util.ts";

// MapLibre 6 looks for its tile worker next to its own module, which bundling moves. Point it at the copy Vite ships.
maplibregl.setWorkerUrl(mapWorkerUrl);

/** Resolves the first time any MapView fires 'load' (the launch screen waits on it). */
let resolveFirstMapLoad!: () => void;
export const firstMapLoad: Promise<void> = new Promise((r) => (resolveFirstMapLoad = r));

const STYLE = "https://tiles.openfreemap.org/styles/positron";
const FONT = ["Noto Sans Bold"];
const INK = "#1D2A23";
/** Parking is clustered ("12 P" bubbles) until this zoom, then drawn spot by spot. */
const PARKING_CLUSTER_MAX_ZOOM = 16;
/** Route parking appears from this zoom. */
const PARKING_MINZOOM = 12;

/** Following resumes this long after the last finger leaves the map. */
const FOLLOW_RESUME_MS = 8000;
/** A twist smaller than this within one gesture (e.g. while pinch-zooming) isn't "the rider rotated the map". */
const USER_ROTATE_DEG = 20;

const empty = (): GeoJSON.FeatureCollection => ({ type: "FeatureCollection", features: [] });

/** A small traffic-light glyph (drawn at 2x for sharp screens). */
function trafficLightIcon(): ImageData {
  const w = 22, h = 44;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const x = c.getContext("2d")!;
  x.fillStyle = "#FFFFFF";
  x.beginPath();
  x.roundRect(0, 0, w, h, 7);
  x.fill();
  x.fillStyle = "#1D2A23";
  x.beginPath();
  x.roundRect(2, 2, w - 4, h - 4, 5);
  x.fill();
  ["#E5484D", "#F2B33D", "#3DBE6E"].forEach((col, i) => {
    x.fillStyle = col;
    x.beginPath();
    x.arc(w / 2, 10 + i * 12, 4.2, 0, Math.PI * 2);
    x.fill();
  });
  return x.getImageData(0, 0, w, h);
}

export interface PointMarker {
  ll: LonLat;
  kind: "start" | "end" | "via";
  label?: string;
  /** The rider is choosing a new place for this one. */
  active?: boolean;
}

/** Thin wrapper around MapLibre with the layers Kayuh needs. */
export class MapView {
  readonly map: maplibregl.Map;
  private loaded: Promise<void>;
  private markers: maplibregl.Marker[] = [];
  /** Pointers (fingers, mouse button) currently down on the map. */
  private pointers = new Set<number>();
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private followPaused = false;
  /** Bearing when the current user twist began, or null when not twisting. */
  private twistFrom: number | null = null;
  private twistFired = false;
  /** Return true when the tap was used (e.g. to place a point), so the map does nothing else with it. */
  onTap: (ll: LonLat) => boolean | void = () => {};
  onDragPoint: (index: number, ll: LonLat) => void = () => {};
  /** The map's bearing (degrees clockwise from north) whenever it changes. */
  onBearing: (deg: number) => void = () => {};
  /** The rider twisted the map themselves (not an animation of ours). */
  onUserRotate: () => void = () => {};
  /** Following is paused (a finger is on the map, or it was touched in the last few seconds) or resumed. */
  onFollowPause: (paused: boolean) => void = () => {};

  constructor(container: HTMLElement) {
    this.map = new maplibregl.Map({
      container,
      style: STYLE,
      // Start with the whole island visible above the search bar and the bottom sheet.
      bounds: [[103.6, 1.2], [104.05, 1.47]],
      fitBoundsOptions: { padding: { top: 140, bottom: Math.round(container.clientHeight * 0.45), left: 12, right: 12 } },
      minZoom: 9,
      // Extra room to the south so the island can be panned up above the bottom sheet.
      maxBounds: [[103.3, 0.75], [104.4, 1.65]],
      attributionControl: { compact: true, customAttribution: "Paths: OpenStreetMap, NParks, LTA, URA via data.gov.sg" },
      // Two-finger twist (or right-drag on a computer) rotates. Tilt stays off: a flat map reads better on a bike.
      pitchWithRotate: false,
    });
    this.map.touchPitch.disable();
    this.map.on("rotate", () => this.onBearing(this.map.getBearing()));
    this.map.on("movestart", (e) => { if ((e as { originalEvent?: Event }).originalEvent) this.untouched = false; });
    // Only a twist of our own accord counts, and only once it passes ~20 degrees: a pinch-zoom wobbles a little.
    this.map.on("rotatestart", (e) => {
      if (!(e as { originalEvent?: Event }).originalEvent) return;
      this.twistFrom = this.map.getBearing();
      this.twistFired = false;
    });
    this.map.on("rotate", (e) => {
      if (this.twistFrom === null || this.twistFired || !(e as { originalEvent?: Event }).originalEvent) return;
      if (Math.abs(angleDiff(this.twistFrom, this.map.getBearing())) > USER_ROTATE_DEG) {
        this.twistFired = true;
        this.onUserRotate();
      }
    });
    this.map.on("rotateend", () => { this.twistFrom = null; });
    // While a finger is on the map, following the rider must not yank it away mid-gesture. Counted from raw pointer
    // events: MapLibre's own end events can arrive without an originalEvent (after inertia, or when a camera move
    // interrupts a gesture), which left a start/end counter stuck above zero.
    const down = (e: PointerEvent) => { this.pointers.add(e.pointerId); this.setPaused(true); };
    const up = (e: PointerEvent) => {
      if (!this.pointers.delete(e.pointerId)) return;
      if (this.pointers.size === 0) { this.twistFrom = null; this.armResume(); }
    };
    container.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    // Mouse wheel zoom has no pointer-down: treat it as a touch that ends at once.
    container.addEventListener("wheel", () => { this.setPaused(true); if (this.pointers.size === 0) this.armResume(); }, { passive: true });
    this.loaded = new Promise((resolve) => this.map.on("load", () => {
      this.addLayers();
      // Keep the attribution as a small (i) button instead of a banner over the map.
      container.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      resolveFirstMapLoad();
      resolve();
    }));
    this.map.on("click", (e) => {
      if (this.onTap([e.lngLat.lng, e.lngLat.lat])) return;
      const cluster = this.map.queryRenderedFeatures(e.point, { layers: ["parking-cluster"] })[0];
      if (cluster) {
        (this.map.getSource("parking") as GeoJSONSource).getClusterExpansionZoom(cluster.properties!.cluster_id)
          .then((zoom) => this.map.easeTo({ center: (cluster.geometry as GeoJSON.Point).coordinates as LonLat, zoom: zoom + 0.5 }));
        return;
      }
      const hit = this.map.queryRenderedFeatures(e.point, { layers: ["net-pcn", "net-cycleway", "net-shared", "net-footpath", "poi-parking"] })[0];
      if (hit && hit.layer.id === "poi-parking") this.parkingPopup(hit, e.lngLat);
      else if (hit) this.explainPopup(hit, e.lngLat);
    });
  }

  private firstSymbolLayer(): string | undefined {
    return this.map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  }

  private addLayers() {
    const m = this.map;
    const before = this.firstSymbolLayer();
    m.addSource("network", {
      type: "vector", tiles: [`${location.origin}/data/tiles/{z}/{x}/{y}.pbf`], minzoom: 9, maxzoom: 15,
      bounds: [103.6, 1.18, 104.05, 1.48],
    });
    const width = (w: number): maplibregl.ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 9, w * 0.3, 13, w, 17, w * 2.4];
    const net = (id: string, t: number, color: string, w: number, extra: Partial<maplibregl.LineLayerSpecification> = {}) =>
      m.addLayer({
        id, type: "line", source: "network", "source-layer": "network", filter: ["==", ["get", "t"], t],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": color, "line-width": width(w), "line-opacity": 0.9, ...(extra.paint ?? {}) },
        ...(extra.minzoom ? { minzoom: extra.minzoom } : {}),
      }, before);
    net("net-footpath", 3, TIER_COLORS[3], 1.1, { minzoom: 14, paint: { "line-dasharray": [1, 2] } as any });
    net("net-shared", 2, TIER_COLORS[2], 1.8, { paint: { "line-dasharray": [2, 1] } as any });
    net("net-cycleway", 1, TIER_COLORS[1], 1.8);
    net("net-pcn", 0, TIER_COLORS[0], 2.2);

    m.addSource("alts", { type: "geojson", data: empty() });
    m.addLayer({ id: "alts", type: "line", source: "alts", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#8D9891", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3, 16, 7], "line-opacity": 0.55 } });
    // Connector sections in the route: a broad band under it, so the chosen stretch stands out.
    m.addSource("sections", { type: "geojson", data: empty() });
    m.addLayer({ id: "sections", type: "line", source: "sections", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#7CCB9E", "line-opacity": 0.75, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 11, 16, 24] } });
    m.addSource("route", { type: "geojson", data: empty() });
    m.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#FFFFFF", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 6, 16, 13] } });
    m.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["match", ["get", "tier"], 0, TIER_COLORS[0], 1, TIER_COLORS[1], 2, TIER_COLORS[2], 3, TIER_COLORS[3], 4, TIER_COLORS[4], TIER_COLORS[5]],
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 16, 8],
      } });
    // A recorded ride on the ride detail page, coloured by speed or path type.
    m.addSource("track", { type: "geojson", data: empty() });
    m.addLayer({ id: "track-casing", type: "line", source: "track", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#FFFFFF", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 5, 16, 11] } });
    m.addLayer({ id: "track", type: "line", source: "track", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3, 16, 7] } });
    m.addSource("track-ends", { type: "geojson", data: empty() });
    m.addLayer({ id: "track-ends", type: "circle", source: "track-ends",
      paint: { "circle-radius": 7, "circle-color": ["get", "color"], "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 3 } });
    m.addSource("done", { type: "geojson", data: empty() });
    m.addLayer({ id: "done", type: "line", source: "done", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#A7B0AA", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 16, 8] } });

    // Flyover (3D replay): extruded buildings from the basemap's own vector source, plus the trail already flown.
    // Hidden until setFlyover(true); the basemap's flat "building" layer stays underneath.
    m.addLayer({ id: "buildings-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 14,
      layout: { visibility: "none" },
      paint: {
        "fill-extrusion-color": "#DCDDD6",
        "fill-extrusion-height": ["coalesce", ["get", "render_height"], 0],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": 0.82,
      } }, before);
    m.addSource("fly-ahead", { type: "geojson", data: empty() });
    m.addLayer({ id: "fly-ahead", type: "line", source: "fly-ahead", layout: { "line-cap": "round", "line-join": "round", visibility: "none" },
      paint: { "line-color": "#17804F", "line-opacity": 0.35, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3, 17, 8] } });
    m.addSource("fly-done", { type: "geojson", data: empty() });
    m.addLayer({ id: "fly-done-casing", type: "line", source: "fly-done", layout: { "line-cap": "round", "line-join": "round", visibility: "none" },
      paint: { "line-color": "#FFFFFF", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 6, 17, 14] } });
    m.addLayer({ id: "fly-done", type: "line", source: "fly-done", layout: { "line-cap": "round", "line-join": "round", visibility: "none" },
      paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 17, 9] } });
    m.addSource("fly-head", { type: "geojson", data: empty() });
    m.addLayer({ id: "fly-head", type: "circle", source: "fly-head",
      layout: { visibility: "none" },
      paint: { "circle-radius": 8, "circle-color": "#17804F", "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 3, "circle-pitch-alignment": "map" } });

    // Traffic lights you'll wait at on the selected route.
    m.addImage("traffic-light", trafficLightIcon(), { pixelRatio: 2 });
    m.addSource("lights", { type: "geojson", data: empty() });
    m.addLayer({ id: "k-lights", type: "symbol", source: "lights", minzoom: 11.5,
      layout: { "icon-image": "traffic-light", "icon-size": ["interpolate", ["linear"], ["zoom"], 11.5, 0.6, 16, 1], "icon-allow-overlap": true, "icon-anchor": "bottom", "icon-offset": [0, -4] } });

    m.addSource("pois", { type: "geojson", data: empty() });
    const amenity = (id: string, kind: string, color: string, letter: string) => {
      m.addLayer({ id, type: "circle", source: "pois", minzoom: 14.5, filter: ["==", ["get", "k"], kind],
        paint: { "circle-radius": 7, "circle-color": color, "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 1.5 } });
      m.addLayer({ id: `${id}-label`, type: "symbol", source: "pois", minzoom: 14.5, filter: ["==", ["get", "k"], kind],
        layout: { "text-field": letter, "text-font": FONT, "text-size": 9, "text-allow-overlap": true },
        paint: { "text-color": "#FFFFFF" } });
    };
    amenity("poi-water", "water", "#2E6BD1", "W");
    amenity("poi-toilet", "toilet", "#6B5BA8", "T");
    amenity("poi-hawker", "hawker", "#C25A16", "F");
    m.addLayer({ id: "poi-mrt", type: "symbol", source: "pois", minzoom: 12, filter: ["==", ["get", "k"], "mrt"],
      layout: { "text-field": ["coalesce", ["get", "n"], "MRT"], "text-font": FONT, "text-size": 11, "text-offset": [0, 1.1] },
      paint: { "text-color": "#7A2E8E", "text-halo-color": "#FFFFFF", "text-halo-width": 1.5 } });
    // Legal parking has its own clustered source: 23k racks and yellow boxes are far too many to draw one by one.
    m.addSource("parking", { type: "geojson", data: empty(), cluster: true, clusterRadius: 44, clusterMaxZoom: PARKING_CLUSTER_MAX_ZOOM });
    const isCluster: maplibregl.FilterSpecification = ["has", "point_count"];
    m.addLayer({ id: "parking-cluster", type: "circle", source: "parking", minzoom: PARKING_MINZOOM, filter: isCluster,
      paint: {
        "circle-color": "#FFFFFF", "circle-stroke-color": INK, "circle-stroke-width": 1.5,
        "circle-radius": ["step", ["get", "point_count"], 11, 10, 13, 50, 16],
      } });
    m.addLayer({ id: "parking-cluster-count", type: "symbol", source: "parking", minzoom: PARKING_MINZOOM, filter: isCluster,
      layout: { "text-field": ["concat", ["get", "point_count_abbreviated"], " P"], "text-font": FONT, "text-size": 10, "text-allow-overlap": true },
      paint: { "text-color": INK } });
    m.addLayer({ id: "poi-parking", type: "circle", source: "parking", minzoom: PARKING_MINZOOM, filter: ["!", isCluster],
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 5, 16, 8], "circle-color": INK, "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 1.5 } });
    m.addLayer({ id: "poi-parking-label", type: "symbol", source: "parking", minzoom: 14.5, filter: ["!", isCluster],
      layout: { "text-field": "P", "text-font": FONT, "text-size": 10, "text-allow-overlap": true }, paint: { "text-color": "#FFFFFF" } });

    m.addSource("stops", { type: "geojson", data: empty() });
    m.addLayer({ id: "stops", type: "circle", source: "stops",
      paint: { "circle-radius": 11, "circle-color": ["case", ["==", ["get", "last"], true], TIER_COLORS[0], INK], "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 2 } });
    m.addLayer({ id: "stops-label", type: "symbol", source: "stops",
      layout: { "text-field": ["get", "label"], "text-font": FONT, "text-size": 11, "text-allow-overlap": true }, paint: { "text-color": "#FFFFFF" } });

    m.addSource("me", { type: "geojson", data: empty() });
    m.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 18, "circle-color": "#2E6BD1", "circle-opacity": 0.16 } });
    m.addLayer({ id: "me", type: "circle", source: "me", paint: { "circle-radius": 7, "circle-color": "#2E6BD1", "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 3 } });

    for (const id of ["net-pcn", "net-cycleway", "net-shared", "net-footpath", "poi-parking", "parking-cluster"]) {
      m.on("mouseenter", id, () => (m.getCanvas().style.cursor = "pointer"));
      m.on("mouseleave", id, () => (m.getCanvas().style.cursor = ""));
    }
  }

  private explainPopup(f: maplibregl.MapGeoJSONFeature, at: maplibregl.LngLat) {
    const p = f.properties as { t: number; n?: string; r?: string; lit?: number; sh?: number };
    const el = document.createElement("div");
    el.className = "popup";
    const title = document.createElement("strong");
    title.textContent = p.n || TIER_LABELS[p.t];
    const tier = document.createElement("div");
    tier.textContent = p.n ? TIER_LABELS[p.t] : "";
    const why = document.createElement("div");
    why.className = "popup-why";
    why.textContent = `Why: ${p.r ?? "OSM tags"}${p.lit ? " · lit" : ""}${p.sh ? " · sheltered" : ""}`;
    el.append(title, tier, why);
    new maplibregl.Popup({ closeButton: false, maxWidth: "260px" }).setLngLat(at).setDOMContent(el).addTo(this.map);
  }

  private parkingPopup(f: maplibregl.MapGeoJSONFeature, at: maplibregl.LngLat) {
    const p = f.properties as { s: string; c: number; n?: string; t?: string; lots?: number };
    const el = document.createElement("div");
    el.className = "popup";
    const title = document.createElement("strong");
    title.textContent = p.n || (p.s === "lta" ? "LTA bike rack" : "Bike parking");
    const sub = document.createElement("div");
    sub.textContent = [p.t && !(p.n ?? "").startsWith(p.t) ? p.t : "", p.lots ? `${p.lots} lots` : "", p.c ? "sheltered" : "",
      p.s === "lta" ? "LTA" : "OpenStreetMap"].filter(Boolean).join(" · ");
    el.append(title, sub);
    new maplibregl.Popup({ closeButton: false }).setLngLat(at).setDOMContent(el).addTo(this.map);
  }

  private parking: GeoJSON.Feature[] = [];

  async setPois(pois: Poi[]) {
    await this.loaded;
    const feature = (p: Poi, i: number): GeoJSON.Feature => ({
      type: "Feature", properties: { id: i, k: p.k, n: p.n, s: p.s, c: p.c, t: p.t, lots: p.lots },
      geometry: { type: "Point", coordinates: [p.lon, p.lat] },
    });
    const all = pois.map(feature);
    this.parking = all.filter((f) => f.properties!.k === "parking");
    (this.map.getSource("pois") as GeoJSONSource).setData({ type: "FeatureCollection", features: all.filter((f) => f.properties!.k !== "parking") });
    this.applyParking();
  }

  private focus: number[] | null = null;

  /**
   * Which parking to draw: only spots within reach of the route you're on (ids from the router).
   * With no route (null) the map shows no parking at all.
   */
  async setParkingFocus(ids: number[] | null) {
    // Record the request before awaiting, and draw whatever is latest once loaded, so a slower
    // earlier call can't overwrite a newer one.
    this.focus = ids;
    await this.loaded;
    this.applyParking();
  }

  private applyParking() {
    const keep = new Set(this.focus ?? []);
    (this.map.getSource("parking") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: this.parking.filter((f) => keep.has(f.properties!.id)),
    });
  }

  async setRoutes(routes: RouteResult[], selected: number) {
    await this.loaded;
    const alts = routes.filter((_, i) => i !== selected).map((r) => ({
      type: "Feature" as const, properties: {}, geometry: { type: "LineString" as const, coordinates: r.coords },
    }));
    (this.map.getSource("alts") as GeoJSONSource).setData({ type: "FeatureCollection", features: alts });
    const r = routes[selected];
    const segs = r ? r.segments.map((s) => ({
      type: "Feature" as const, properties: { tier: s.tier },
      geometry: { type: "LineString" as const, coordinates: r.coords.slice(s.from, s.to + 1) },
    })) : [];
    (this.map.getSource("route") as GeoJSONSource).setData({ type: "FeatureCollection", features: segs });
    const stops = r ? r.legs.map((leg, i) => ({
      type: "Feature" as const,
      properties: { label: i === r.legs.length - 1 ? "" : String(i + 1), last: i === r.legs.length - 1 },
      geometry: { type: "Point" as const, coordinates: [leg.to.lon, leg.to.lat] },
    })) : [];
    (this.map.getSource("stops") as GeoJSONSource).setData({ type: "FeatureCollection", features: stops });
    (this.map.getSource("lights") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: (r?.lights ?? []).map((ll) => ({ type: "Feature" as const, properties: {}, geometry: { type: "Point" as const, coordinates: ll } })),
    });
  }

  /** The connector sections in the planned route. */
  async setSections(lines: LonLat[][]) {
    await this.loaded;
    (this.map.getSource("sections") as GeoJSONSource).setData({
      type: "FeatureCollection", features: lines.map((l) => ({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: l } })),
    });
  }

  /** Runs once the map can take layers. */
  whenLoaded(): Promise<void> {
    return this.loaded;
  }

  /** Metres on the ground under one screen pixel, here and now. */
  metresPerPixel(): number {
    return (40_075_017 * Math.cos((this.map.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
  }

  /** Quieten every path, the route and the small map symbols, so that something drawn over them stands out. */
  async setQuiet(on: boolean) {
    await this.loaded;
    const m = this.map;
    for (const id of ["net-footpath", "net-shared", "net-cycleway", "net-pcn"]) m.setPaintProperty(id, "line-opacity", on ? 0.16 : 0.9);
    for (const [id, was] of [["alts", 0.55], ["route-casing", 1], ["route", 1], ["sections", 0.75]] as const) {
      m.setPaintProperty(id, "line-opacity", !on ? was : id === "route" ? 0.35 : id === "sections" ? 0.4 : 0);
    }
    const small = ["stops", "stops-label", "k-lights", "parking-cluster", "parking-cluster-count", "poi-parking", "poi-parking-label",
      "poi-water", "poi-water-label", "poi-toilet", "poi-toilet-label", "poi-hawker", "poi-hawker-label"];
    for (const id of small) m.setLayoutProperty(id, "visibility", on ? "none" : "visible");
  }

  /** Draw a recorded ride: runs of coordinates, each with its own colour. Null clears it. */
  async setTrack(runs: { coords: LonLat[]; color: string }[] | null) {
    await this.loaded;
    const lines = (runs ?? []).filter((r) => r.coords.length > 1);
    (this.map.getSource("track") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: lines.map((r) => ({ type: "Feature", properties: { color: r.color }, geometry: { type: "LineString", coordinates: r.coords } })),
    });
    const first = lines[0]?.coords[0], last = lines.at(-1)?.coords.at(-1);
    (this.map.getSource("track-ends") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: first && last ? [
        { type: "Feature", properties: { color: "#17804F" }, geometry: { type: "Point", coordinates: first } },
        { type: "Feature", properties: { color: "#1D2A23" }, geometry: { type: "Point", coordinates: last } },
      ] : [],
    });
  }

  fitCoords(coords: LonLat[], padding: maplibregl.PaddingOptions) {
    if (coords.length < 2) return;
    const b = new maplibregl.LngLatBounds();
    for (const c of coords) b.extend(c);
    this.map.fitBounds(b as LngLatBoundsLike, { padding, duration: 0, maxZoom: 16 });
  }

  async setDone(coords: LonLat[]) {
    await this.loaded;
    (this.map.getSource("done") as GeoJSONSource).setData(coords.length > 1
      ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } } : empty());
  }

  async setMe(ll: LonLat | null) {
    await this.loaded;
    (this.map.getSource("me") as GeoJSONSource).setData(ll
      ? { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: ll } } : empty());
  }

  /** User-placed points as draggable markers. */
  setPoints(points: (PointMarker | null)[]) {
    for (const m of this.markers) m.remove();
    this.markers = [];
    points.forEach((p, i) => {
      if (!p) return;
      const el = document.createElement("div");
      el.className = `pin pin-${p.kind}${p.active ? " pin-active" : ""}`;
      el.setAttribute("aria-label", p.label ?? p.kind);
      const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(p.ll).addTo(this.map);
      marker.on("dragend", () => {
        const ll = marker.getLngLat();
        this.onDragPoint(i, [ll.lng, ll.lat]);
      });
      this.markers.push(marker);
    });
  }

  fitRoute(r: RouteResult, padding: maplibregl.PaddingOptions) {
    const b = new maplibregl.LngLatBounds();
    for (const c of r.coords) b.extend(c);
    this.map.fitBounds(b as LngLatBoundsLike, { padding, duration: 600, maxZoom: 16 });
    this.untouched = true;
  }

  /** Still showing what fitRoute() chose: the rider hasn't moved the map since. */
  private untouched = false;

  /** Fit again when the space around the map changes, unless the rider has moved the map to look at something. */
  refitRoute(r: RouteResult, padding: maplibregl.PaddingOptions) {
    if (this.untouched) this.fitRoute(r, padding);
  }

  /** Bring a place into the part of the map you can see (between the top and bottom panels), if it isn't there already. */
  reveal(ll: LonLat, pad: { top: number; bottom: number }) {
    const box = this.map.getContainer(), at = this.map.project(ll);
    if (at.x > 24 && at.x < box.clientWidth - 24 && at.y > pad.top + 24 && at.y < box.clientHeight - pad.bottom - 24) return;
    this.map.panBy([at.x - box.clientWidth / 2, at.y - (pad.top + box.clientHeight - pad.bottom) / 2], { duration: 400 });
  }

  private setPaused(p: boolean) {
    if (p && this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = null; }
    if (this.followPaused === p) return;
    this.followPaused = p;
    this.onFollowPause(p);
  }

  private armResume() {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => { this.resumeTimer = null; this.setPaused(false); }, FOLLOW_RESUME_MS);
  }

  /** Follow again now (the Re-centre button), without waiting out the timer. */
  resumeFollow() {
    this.pointers.clear();
    if (this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = null; }
    this.setPaused(false);
  }

  /** Keep the rider centred. Without a bearing the map keeps whatever rotation it has. */
  follow(ll: LonLat, bearing?: number) {
    if (this.followPaused) return;
    this.map.easeTo({ center: ll, zoom: Math.max(this.map.getZoom(), 16), bearing: bearing ?? this.map.getBearing(), duration: 800 });
  }

  rotateTo(bearing: number, duration = 300) {
    this.map.rotateTo(bearing, { duration });
  }

  flyTo(ll: LonLat, zoom = 15) {
    this.map.flyTo({ center: ll, zoom, duration: 700 });
  }

  setPadding(p: maplibregl.PaddingOptions) {
    this.map.setPadding(p);
  }

  // ---- Flyover (3D replay) ----

  private savedCamera: { center: LonLat; zoom: number; bearing: number; pitch: number; padding: maplibregl.PaddingOptions } | null = null;

  /** Remember the camera so restoreCamera() can put it back. */
  saveCamera() {
    const c = this.map.getCenter();
    this.savedCamera = { center: [c.lng, c.lat], zoom: this.map.getZoom(), bearing: this.map.getBearing(), pitch: this.map.getPitch(), padding: this.map.getPadding() };
  }

  /** Back to the saved camera, flat (pitch 0). Does nothing when none was saved. */
  restoreCamera() {
    const c = this.savedCamera;
    if (!c) return;
    this.savedCamera = null;
    this.map.setPadding(c.padding);
    this.map.jumpTo({ center: c.center, zoom: c.zoom, bearing: c.bearing, pitch: 0 });
  }

  /** Move the camera at once (one call per animation frame). */
  cameraJump(center: LonLat, zoom: number, bearing: number, pitch: number) {
    this.map.jumpTo({ center, zoom, bearing, pitch });
  }

  /**
   * Flyover on: save the camera, show the 3D buildings and flyover layers, and hide the planned route and recorded
   * track so they don't double up with the flyover trail. Off: undo all of that and restore the camera.
   */
  async setFlyover(on: boolean) {
    await this.loaded;
    const flyLayers = ["buildings-3d", "fly-ahead", "fly-done-casing", "fly-done", "fly-head"];
    const hidden = ["alts", "sections", "route-casing", "route", "track-casing", "track", "track-ends", "stops", "k-lights"];
    const vis = (ids: string[], v: "visible" | "none") => { for (const id of ids) this.map.setLayoutProperty(id, "visibility", v); };
    if (on) {
      this.saveCamera();
      // Zero padding keeps the 3D camera centred on the head regardless of any bottom sheet the page set.
      this.map.setPadding({ top: 120, bottom: 0, left: 0, right: 0 });
    } else {
      this.setFlyoverTrail([], [], null);
    }
    vis(flyLayers, on ? "visible" : "none");
    vis(hidden, on ? "none" : "visible");
    if (!on) this.restoreCamera();
  }

  /** Draw the flyover trail: runs already flown (each with a colour), the faint line still ahead, and the head dot. */
  setFlyoverTrail(done: { coords: LonLat[]; color: string }[], ahead: LonLat[], head: LonLat | null) {
    const set = (id: string, data: GeoJSON.FeatureCollection) => (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
    const line = (coords: LonLat[], props: GeoJSON.GeoJsonProperties = {}): GeoJSON.Feature[] =>
      coords.length > 1 ? [{ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: coords } }] : [];
    set("fly-done", { type: "FeatureCollection", features: done.flatMap((r) => line(r.coords, { color: r.color })) });
    set("fly-ahead", { type: "FeatureCollection", features: line(ahead) });
    set("fly-head", { type: "FeatureCollection", features: head ? [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: head } }] : [] });
  }
}
