/** Draws the park connector picker on the map: lit-up lines, name tags, numbered choices and the two ends of a section. */
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { cutLine, haversine, type LonLat } from "@kayuh/router";
import { placeTags, pointOnLine, samplePath, shortName, whereOn, type Box, type Connector, type TagRequest } from "./connectors.ts";
import type { MapView } from "./map.ts";
import { connectorById, dragEnd, inView, selectPath, shown, stepEnd, type End, type Part, type View } from "./picker.ts";

const TAG_H = 44;        // a tag's touch target; the pill drawn in it is 30 px tall
const TAG_FONT = '700 13px "Figtree", system-ui, sans-serif';
const TAG_MAX_W = 176;
const NUMBER_AWAY_PX = 58; // numbered choices sit this far along each line from the tap

const LINES = "conn-lines", PICKED = "conn-picked", REST = "conn-rest";
const LAYERS = ["conn-halo", "conn-line", "conn-rest", "conn-picked-casing", "conn-picked"];
const lines = (list: { line: LonLat[]; props?: GeoJSON.GeoJsonProperties }[]): GeoJSON.FeatureCollection => ({
  type: "FeatureCollection",
  features: list.map(({ line, props }) => ({ type: "Feature", properties: props ?? {}, geometry: { type: "LineString", coordinates: line } })),
});

let ruler: CanvasRenderingContext2D | null = null;
function tagWidth(text: string): number {
  ruler ??= document.createElement("canvas").getContext("2d")!;
  ruler.font = TAG_FONT;
  return Math.min(TAG_MAX_W, Math.ceil(ruler.measureText(text).width) + 26);
}

export class ConnectorMap {
  private m: maplibregl.Map;
  private tags = new Map<string, { marker: maplibregl.Marker; spot: string }>();
  private numbers: maplibregl.Marker[] = [];
  private ends: { end: End; marker: maplibregl.Marker; el: HTMLElement; label: HTMLElement }[] = [];
  private samples = new Map<string, LonLat[][]>();
  private dragging = false;
  private gone = false;
  private view: View = { kind: "browse" };
  private onMoved = () => this.layOutTags();
  private onMove = () => { if (this.view.kind === "part") this.placeEndLabels(this.view.part); };

  /** `area` is the part of the map that nothing covers, and `taken` what sits inside it. */
  constructor(private mv: MapView, private area: () => { area: Box; taken: Box[] }) {
    this.m = mv.map;
    mv.setQuiet(true);
    this.m.on("moveend", this.onMoved);
    this.m.on("move", this.onMove);
  }

  async start() {
    await this.mv.whenLoaded();
    if (this.gone || this.m.getSource(LINES)) return;
    const m = this.m;
    const w = (a: number, b: number): maplibregl.ExpressionSpecification => ["interpolate", ["linear"], ["zoom"], 10, a, 16, b];
    const round = { "line-cap": "round", "line-join": "round" } as const;
    for (const id of [LINES, REST, PICKED]) m.addSource(id, { type: "geojson", data: lines([]) });
    m.addLayer({ id: "conn-halo", type: "line", source: LINES, layout: round, paint: { "line-color": "#A9DDBF", "line-width": w(5, 17), "line-opacity": 0.8 } }, "sections");
    m.addLayer({ id: "conn-line", type: "line", source: LINES, layout: round, paint: { "line-color": "#17804F", "line-width": w(2, 6) } }, "sections");
    m.addLayer({ id: "conn-rest", type: "line", source: REST, layout: round, paint: { "line-color": "#0F5E39", "line-width": w(3, 7), "line-opacity": 0.45 } }, "track-casing");
    m.addLayer({ id: "conn-picked-casing", type: "line", source: PICKED, layout: round, paint: { "line-color": "#FFFFFF", "line-width": w(8, 15) } }, "track-casing");
    m.addLayer({ id: "conn-picked", type: "line", source: PICKED, layout: round, paint: { "line-color": "#0F5E39", "line-width": w(5, 10) } }, "track-casing");
  }

  /** Which connectors are lit up: all of them, or one loop's. */
  setConnectors(list: Connector[]) {
    (this.m.getSource(LINES) as GeoJSONSource | undefined)?.setData(lines(list.flatMap((c) => c.paths.map((p) => ({ line: p.line })))));
    this.layOutTags();
  }

  setView(v: View) {
    this.view = v;
    if (!this.m.getSource(LINES)) return;
    const c = v.kind === "card" ? connectorById(v.id) : undefined;
    const part = v.kind === "part" ? v.part : null;
    const path = c && v.kind === "card" ? c.paths[v.path] : part?.path;
    const set = (id: string, l: LonLat[][]) => (this.m.getSource(id) as GeoJSONSource).setData(lines(l.map((line) => ({ line }))));
    set(PICKED, part ? [cutLine(part.path.line, Math.min(part.on, part.off), Math.max(part.on, part.off))] : path ? [path.line] : []);
    // Behind the picked line: the rest of its path, or the connector's other paths, which can be tapped instead.
    set(REST, part ? [part.path.line] : c ? c.paths.filter((p) => p !== path).map((p) => p.line) : []);
    this.m.setPaintProperty("conn-halo", "line-opacity", path ? 0.3 : 0.8);
    this.m.setPaintProperty("conn-line", "line-opacity", path ? 0.35 : 1);
    this.showNumbers(v);
    this.showEnds(part);
    this.layOutTags();
  }

  /** Bring lines into the clear part of the map, unless all of them are there already. */
  fit(coords: LonLat[], always = false) {
    if (!coords.length) return;
    const { area } = this.area();
    const box = this.m.getContainer();
    // Room for an end's label or a name tag beyond the line, if there is any to spare.
    const spare = area.y1 - area.y0 > 200 ? 58 : 22;
    const inside = coords.every((c) => { const p = this.m.project(c); return p.x > area.x0 && p.x < area.x1 && p.y > area.y0 + spare - 6 && p.y < area.y1; });
    if (inside && !always && !this.m.isMoving()) return; // on the move, where things are now says nothing
    const b = new maplibregl.LngLatBounds();
    for (const c of coords) b.extend(c);
    this.m.fitBounds(b, {
      padding: { top: area.y0 + spare, bottom: Math.max(0, box.clientHeight - area.y1 + 26), left: 44, right: 44 }, duration: 500, maxZoom: 15.5,
    });
  }

  // ---- name tags ----

  private samplesOf(c: Connector): LonLat[][] {
    let s = this.samples.get(c.id);
    if (!s) this.samples.set(c.id, (s = c.paths.map((p) => samplePath(p, 80))));
    return s;
  }

  /** Choose which names to show for where the map is now, and count the connectors in view. */
  layOutTags() {
    if (this.gone || !this.m.getSource(LINES)) return;
    const { area, taken } = this.area();
    const wanted: { c: Connector; req: TagRequest; ll: LonLat[]; showing: number }[] = [];
    const v = this.view;
    const picked = v.kind === "card" ? v.id : null;
    const bounds = this.m.getBounds();
    for (const c of shown.value) {
      const runs = this.samplesOf(c).map((path) => path.filter((ll) => bounds.contains(ll)).flatMap((ll) => {
        const p = this.m.project(ll);
        return p.x > area.x0 && p.x < area.x1 && p.y > area.y0 && p.y < area.y1 ? [{ ll, xy: [p.x, p.y] as [number, number] }] : [];
      }));
      // Name the path being looked at, or else the one showing the most.
      const run = picked === c.id && v.kind === "card" ? runs[v.path] : runs.reduce((a, b) => (b.length > a.length ? b : a), []);
      if (!run?.length) continue;
      wanted.push({ c, ll: run.map((r) => r.ll), showing: run.length, req: { id: c.id, w: tagWidth(shortName(c.name)), h: TAG_H, at: run.map((r) => r.xy) } });
    }
    inView.value = wanted.map((x) => x.c.id);
    const show = v.kind === "browse" ? wanted.sort((a, b) => b.showing - a.showing) : wanted.filter((x) => x.c.id === picked);
    const spots = placeTags(show.map((x) => x.req), area, taken);
    const keep = new Set(spots.map((s) => s.id));
    for (const [id, t] of this.tags) if (!keep.has(id)) { t.marker.remove(); this.tags.delete(id); }
    for (const s of spots) {
      const x = show.find((y) => y.c.id === s.id)!, at = x.ll[s.i];
      const look = `${at}|${s.above}|${s.dx}|${picked === s.id}`;
      const old = this.tags.get(s.id);
      if (old?.spot === look) continue;
      old?.marker.remove();
      this.tags.set(s.id, { spot: look, marker: new maplibregl.Marker({ element: this.tag(x.c, s, picked === s.id), anchor: s.above ? "bottom" : "top" }).setLngLat(at).addTo(this.m) });
    }
  }

  private tag(c: Connector, s: { above: boolean; dx: number }, picked: boolean): HTMLElement {
    const el = document.createElement("div");
    el.className = `conn-tag${s.above ? "" : " below"}${picked ? " picked" : ""}`;
    const b = document.createElement("button");
    b.style.transform = `translateX(${Math.round(s.dx)}px)`;
    b.append(Object.assign(document.createElement("span"), { textContent: shortName(c.name) }));
    b.setAttribute("aria-label", `${c.name}: details`);
    b.addEventListener("click", (e) => {
      e.stopPropagation(); // or the map would take it for a tap beside the line
      const best = this.samplesOf(c).map((path) => path.filter((ll) => this.onScreen(ll)).length);
      if (!picked) selectPath(c.id, best.indexOf(Math.max(...best)));
    });
    el.append(b);
    return el;
  }

  private onScreen(ll: LonLat): boolean {
    const p = this.m.project(ll), { area } = this.area();
    return p.x > area.x0 && p.x < area.x1 && p.y > area.y0 && p.y < area.y1;
  }

  // ---- "which one?" numbers ----

  private showNumbers(v: View) {
    for (const n of this.numbers) n.remove();
    this.numbers = [];
    if (v.kind !== "choose") return;
    const away = NUMBER_AWAY_PX * this.mv.metresPerPixel();
    const used: LonLat[] = [];
    v.hits.forEach((h, i) => {
      const p = connectorById(h.id)?.paths[h.path];
      if (!p) return;
      // Along the line, away from the tap and from the other numbers.
      const spots = [-away, away, -away * 1.6, away * 1.6, 0].map((d) => pointOnLine(p, Math.min(p.cum[p.cum.length - 1], Math.max(0, h.m + d))));
      const room = (ll: LonLat) => Math.min(away * 0.9, ...used.map((u) => haversine(...u, ...ll)), haversine(...v.at, ...ll) * 1.2);
      const ll = spots.reduce((a, b) => (room(b) > room(a) * 1.05 ? b : a));
      used.push(ll);
      const el = document.createElement("div");
      el.className = "conn-number";
      el.textContent = String(i + 1);
      el.setAttribute("aria-hidden", "true"); // the list in the panel says the same
      el.addEventListener("click", (e) => { e.stopPropagation(); selectPath(h.id, h.path); });
      this.numbers.push(new maplibregl.Marker({ element: el }).setLngLat(ll).addTo(this.m));
    });
    const dot = Object.assign(document.createElement("div"), { className: "conn-touch" });
    this.numbers.push(new maplibregl.Marker({ element: dot }).setLngLat(v.at).addTo(this.m));
  }

  // ---- the two ends of a section ----

  private showEnds(part: Part | null) {
    if (!part) {
      for (const e of this.ends) e.marker.remove();
      this.ends = [];
      return;
    }
    if (!this.ends.length) this.ends = (["off", "on"] as End[]).map((end) => this.makeEnd(end));
    for (const e of this.ends) {
      const m = part[e.end], where = whereOn(part.path, m);
      if (!this.dragging) e.marker.setLngLat(pointOnLine(part.path, m));
      e.label.textContent = where.exact ? where.text : e.end === "on" ? "Get on" : "Get off";
      e.el.setAttribute("aria-valuenow", String(Math.round(m)));
      e.el.setAttribute("aria-valuemax", String(Math.round(part.path.cum[part.path.cum.length - 1])));
      e.el.setAttribute("aria-valuetext", where.text);
    }
    this.placeEndLabels(part);
  }

  /** Labels point away from each other, and stay on the screen. */
  private placeEndLabels(part: Part) {
    const width = this.m.getContainer().clientWidth;
    const y = Object.fromEntries(this.ends.map((e) => [e.end, this.m.project(pointOnLine(part.path, part[e.end])).y]));
    for (const e of this.ends) {
      const above = y.on === y.off ? e.end === "on" : y[e.end] < y[e.end === "on" ? "off" : "on"];
      const half = tagWidth(e.label.textContent ?? "") / 2, x = this.m.project(pointOnLine(part.path, part[e.end])).x;
      e.label.className = `conn-end-label${above ? "" : " below"}`;
      e.label.style.marginLeft = `${Math.round(Math.max(half + 6 - x, Math.min(0, width - 6 - half - x)))}px`;
    }
  }

  private makeEnd(end: End) {
    const el = document.createElement("div");
    el.className = `conn-end conn-end-${end}`;
    el.tabIndex = 0;
    el.setAttribute("role", "slider");
    el.setAttribute("aria-label", end === "on" ? "Where you get on. Arrow keys move it" : "Where you get off. Arrow keys move it");
    el.setAttribute("aria-valuemin", "0");
    el.append(Object.assign(document.createElement("i"), { className: "conn-knob" }));
    const label = document.createElement("span");
    label.className = "conn-end-label";
    label.setAttribute("aria-hidden", "true");
    el.append(label);
    el.addEventListener("click", (e) => e.stopPropagation());
    el.addEventListener("keydown", (e) => {
      const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation(); // the map pans with the arrow keys
      stepEnd(end, dir);
    });
    const marker = new maplibregl.Marker({ element: el, draggable: true });
    marker.on("dragstart", () => { this.dragging = true; el.classList.add("held"); });
    marker.on("drag", () => {
      const ll = marker.getLngLat();
      const on = dragEnd(end, [ll.lng, ll.lat]);
      if (on) marker.setLngLat(on);
    });
    marker.on("dragend", () => { this.dragging = false; el.classList.remove("held"); });
    marker.setLngLat([103.8, 1.35]).addTo(this.m);
    return { end, marker, el, label };
  }

  /** Bring the end that a button just moved into the clear part of the map. */
  reveal(ll: LonLat) {
    if (this.dragging) return;
    const { area } = this.area();
    this.mv.reveal(ll, { top: area.y0, bottom: this.m.getContainer().clientHeight - area.y1 });
  }

  stop() {
    this.gone = true;
    this.m.off("moveend", this.onMoved);
    this.m.off("move", this.onMove);
    for (const t of this.tags.values()) t.marker.remove();
    this.showNumbers({ kind: "browse" });
    this.showEnds(null);
    inView.value = [];
    for (const id of LAYERS) if (this.m.getLayer(id)) this.m.removeLayer(id);
    for (const id of [LINES, REST, PICKED]) if (this.m.getSource(id)) this.m.removeSource(id);
    this.mv.setQuiet(false);
  }
}
