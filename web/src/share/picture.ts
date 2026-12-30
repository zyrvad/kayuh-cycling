/** Draws a shared route as a picture, 1080 px wide: A on the map, B as a line of stops, C as a shape. */
import { basemap, GROUND } from "./basemap.ts";
import {
  elide, ellipsize, fitView, placeLabels, spaceRows, spreadMarkers, wrap, wrapCut,
  type Box, type LabelItem, type Marker, type View, type XY,
} from "./layout.ts";
import { kmLabel, pathFact, rentalFact, stretch, timeLabel, type ShareEnd, type ShareRoute } from "./shareRoute.ts";

export type Style = "a" | "b" | "c";
export const STYLES: { id: Style; name: string; h: number }[] = [
  { id: "a", name: "Map", h: 1350 }, { id: "b", name: "Line", h: 1920 }, { id: "c", name: "Shape", h: 1080 },
];
const W = 1080;
const PAD = 56;

/** Always Kayuh green, never the rider's bike operator colour. */
const C = {
  green: "#17804F", deep: "#0F5E39", ink: "#15201A", ink2: "#2F3A34", muted: "#56615B", dark: "#1D2A23", line: "#E2E6E0", track: "#DDE2DC",
  other: "#A9B2AC", orange: "#E0752D", paper: "#F5F6F1", pale: "#E4F5EA", pine: "#0B3D26",
};
const FONT = "Figtree, system-ui, sans-serif";

type Ctx = CanvasRenderingContext2D;
interface TextOpts { size: number; weight?: number; fill?: string; align?: CanvasTextAlign; spacing?: number; halo?: number }

function setFont(g: Ctx, o: TextOpts) {
  g.font = `${o.weight ?? 600} ${o.size}px ${FONT}`;
  if ("letterSpacing" in g) g.letterSpacing = `${o.spacing ?? 0}px`;
}
function measurer(g: Ctx, o: TextOpts) {
  return (s: string) => { setFont(g, o); return g.measureText(s).width; };
}
function text(g: Ctx, s: string, x: number, y: number, o: TextOpts): number {
  setFont(g, o);
  g.textAlign = o.align ?? "left";
  g.textBaseline = "alphabetic";
  if (o.halo) {
    g.strokeStyle = "#fff"; g.lineWidth = o.halo; g.lineJoin = "round";
    g.strokeText(s, x, y);
  }
  g.fillStyle = o.fill ?? C.ink;
  g.fillText(s, x, y);
  return g.measureText(s).width;
}
/** The largest size, down to `min`, at which the text fits in `lines` lines of `max` px; cut short if it never does. */
function fitText(g: Ctx, s: string, max: number, lines: number, o: TextOpts, min: number): { lines: string[]; size: number } {
  for (let size = o.size; size >= min; size -= 4) {
    const w = wrap(s, max, lines, measurer(g, { ...o, size }));
    if (w) return { lines: w, size };
  }
  return { lines: wrapCut(s, max, lines, measurer(g, { ...o, size: min })), size: min };
}

function circle(g: Ctx, x: number, y: number, r: number, fill: string | null, stroke?: string, w = 0) {
  g.beginPath();
  g.arc(x, y, r, 0, 2 * Math.PI);
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = w; g.stroke(); }
}
function roundRect(g: Ctx, b: Box, r: number, fill: string, stroke?: string, w = 0) {
  g.beginPath();
  g.roundRect(b.x, b.y, b.w, b.h, r);
  g.fillStyle = fill;
  g.fill();
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = w; g.stroke(); }
}
function path(g: Ctx, line: XY[], color: string, w: number) {
  g.beginPath();
  line.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.strokeStyle = color; g.lineWidth = w; g.lineCap = "round"; g.lineJoin = "round";
  g.stroke();
}

// ------------------------------------------------------------ pieces

const badge = (g: Ctx, x: number, y: number, size: number, fill = C.dark, edge?: string, w = 0) => {
  roundRect(g, { x: x - size / 2, y: y - size / 2, w: size, h: size }, size * 0.25, fill, edge, w);
  const s = Math.round(size * 0.74);
  text(g, "P", x, y + s * 0.36, { size: s, weight: 800, fill: "#fff", align: "center" });
};

/** The connector-loop mark (docs/brand), `size` px tall, with the name beside it. */
function logo(g: Ctx, x: number, y: number, size: number, stroke: string, word: string) {
  g.save();
  g.translate(x, y);
  g.scale(size / 296, size / 296);
  g.translate(-140, -110);
  g.strokeStyle = stroke; g.lineWidth = 42; g.lineCap = "round"; g.lineJoin = "round";
  g.stroke(new Path2D("M322 168C272 204 222 240 180 270C222 312 268 350 312 386C268 396 218 392 176 392V128"));
  circle(g, 322, 168, 32, C.orange);
  g.restore();
  text(g, "Kayuh", x + size * 1.27, y + size * 0.8, { size: Math.round(size * 0.82), weight: 800, fill: word });
}

/** OpenFreeMap asks for its own credit in pictures as well (openfreemap.org), so it is there whenever its map is. */
const credits = (g: Ctx, y: number, fill: string, withMap: boolean, size = 21) => {
  text(g, "© OpenStreetMap contributors · data.gov.sg · NParks · LTA", W - PAD, withMap ? y : y + size * 0.6, { size, weight: 500, fill, align: "right" });
  if (withMap) text(g, "Map: OpenFreeMap © OpenMapTiles", W - PAD, y + size * 1.3, { size, weight: 500, fill, align: "right" });
};

interface Mark extends Marker { kind: "start" | "end" | "stop" | "park"; n: number; soft?: boolean }
interface Sizes { stop: number; start: number; end: number; park: number }

/** With more markers than this the parking squares go, or they hide the route: the picture still says how many there are. */
const MAX_MARKS = 14;

/** Everything marked on the map, kept inside `bounds` and off each other. */
function marksFor(r: ShareRoute, view: View, bounds: Box, s: Sizes): Mark[] {
  const parks = r.stops.length + r.parks.length > MAX_MARKS ? [] : r.parks;
  const at = (kind: Mark["kind"], ll: [number, number], radius: number, n = 0, extra: Partial<Mark> = {}): Mark => {
    const [x, y] = view.project(ll);
    return { kind, n, x, y, r: radius, ...extra };
  };
  const soft = Math.max(s.start * 1.6, Math.min(58, 110 * view.pxPerM));
  const list = [
    // The soft circle sits where the shared line begins, not over the real start.
    at("start", r.start.ll, r.start.hidden ? soft : r.loop ? s.end : s.start, 0, { soft: r.start.hidden, fixed: true }),
    ...(r.loop ? [] : [at("end", r.end.ll, r.end.hidden ? soft : s.end, 0, { soft: r.end.hidden, fixed: true })]),
    ...r.stops.map((p, i) => at("stop", p.ll, s.stop, i + 1)),
    ...parks.map((p) => at("park", p.ll, s.park)),
  ];
  // Soft circles mark an area, so other markers may sit on them.
  const solid = spreadMarkers(list.filter((m) => !m.soft), bounds);
  return [...list.filter((m) => m.soft), ...solid];
}

function drawMarks(g: Ctx, marks: Mark[], loop: boolean, look: { stop: string; stopText: string; edge: string; line: string; start: string; soft: string; park: string }) {
  for (const m of marks) {
    if (!m.soft) continue;
    circle(g, m.x, m.y, m.r, look.soft);
    g.setLineDash([9, 8]);
    circle(g, m.x, m.y, m.r, null, m.kind === "end" && !loop ? C.orange : look.line, 4);
    g.setLineDash([]);
  }
  for (const m of marks) {
    if (!m.from) continue;
    path(g, [m.from, [m.x, m.y]], look.edge, 8);
    path(g, [m.from, [m.x, m.y]], m.kind === "park" ? look.park : look.stop, 4);
    circle(g, m.from[0], m.from[1], 7, m.kind === "park" ? look.park : look.stop, look.edge, 3);
  }
  const order = { park: 0, end: 1, stop: 2, start: 3 };
  for (const m of marks.filter((x) => !x.soft).sort((a, b) => order[a.kind] - order[b.kind])) {
    if (m.kind === "park") badge(g, m.x, m.y, m.r * 2 - 4, look.park, look.edge, 4);
    else if (m.kind === "stop") {
      circle(g, m.x, m.y, m.r - 2, look.stop, look.edge, 5);
      const size = Math.round(m.r * (m.n > 9 ? 0.98 : 1.12));
      text(g, String(m.n), m.x, m.y + size * 0.36, { size, weight: 800, fill: look.stopText, align: "center" });
    } else if (m.kind === "end" || loop) circle(g, m.x, m.y, m.r - 5, C.orange, "#fff", 9);
    else circle(g, m.x, m.y, m.r - 5, look.start, look.line, 10);
  }
}

/** Start, numbered stops and finish, for the list beside or under a map. */
interface Entry { kind: "start" | "stop" | "end" | "more"; n: number; name: string; soft?: boolean }
export function entries(r: ShareRoute, max: number): Entry[] {
  const stops = r.stops.map((s, i): Entry => ({ kind: "stop", n: i + 1, name: s.name ?? `Stop ${i + 1}` }));
  const room = Math.max(1, max - (r.loop ? 1 : 2));
  return [
    { kind: "start", n: 0, name: startName(r), soft: r.start.hidden },
    ...elide(stops, room).map((s): Entry => ("more" in s ? { kind: "more", n: 0, name: `and ${s.more} more stop${s.more === 1 ? "" : "s"}` } : s)),
    ...(r.loop ? [] : [{ kind: "end" as const, n: 0, name: endName(r.end, "Finish") }]),
  ];
}
/** "Start:" over "Punggol MRT", or "Start near" over it when that is all it says. */
function named(what: string, e: ShareEnd): { prefix?: string; text: string } {
  if (!e.name) return { text: what };
  const near = e.hidden || /^near /i.test(e.name);
  return { prefix: `${what}${near ? " near" : ":"}`, text: e.name.replace(/^near /i, "") };
}
const endName = (e: ShareEnd, fallback: string) => (e.name ? (e.hidden ? `Near ${e.name}` : e.name) : fallback);
const startName = (r: ShareRoute) => endName(r.start, r.loop ? "Start and finish" : "Start");

// ------------------------------------------------------------ A: the map

const LIGHT = { stop: C.dark, stopText: "#fff", edge: "#fff", line: C.green, start: "#fff", soft: "rgba(23,128,79,.22)", park: C.dark };

async function drawA(g: Ctx, r: ShareRoute) {
  const H = 1350;
  const title = fitText(g, r.title, W - 2 * PAD, 2, { size: 82, weight: 800, spacing: -2 }, 58);
  const titleH = 40 + title.lines.length * title.size;
  const fact = pathFact(r), rental = rentalFact(r);
  let nameFont: TextOpts = { size: 36, weight: 700 };

  const attempt = (padX: number, bandH: number, padY = 78) => {
    const mapH = H - bandH;
    const box: Box = { x: padX, y: titleH + padY, w: W - 2 * padX, h: mapH - titleH - 2 * padY };
    const view = fitView(r.coords, W, mapH, box);
    const line = r.coords.map(view.project);
    const marks = marksFor(r, view, { x: 20, y: titleH + 16, w: W - 40, h: mapH - titleH - 32 }, { stop: r.stops.length > 8 ? 27 : 32, start: 25, end: 30, park: 22 });
    return { mapH, view, line, marks };
  };

  // Names on the map if they all fit, or else the numbers with a list under it.
  const plain = 286 + (rental ? 44 : 0);
  let plan = attempt(170, plain), labels: ReturnType<typeof placeLabels> = null;
  if (r.stops.length <= 6 && r.stops.every((s) => s.name)) {
    // First as designed, then with more room at the sides, then a little smaller and closer to the route.
    for (const [padX, size, cover] of [[170, 36, 72], [230, 36, 72], [200, 33, 100], [260, 33, 110]]) {
      plan = attempt(padX, plain);
      nameFont = { size, weight: 700 };
      const items = plan.marks.flatMap((m): LabelItem[] => {
        const base = { x: m.x, y: m.y, r: m.r };
        if (m.kind === "stop") return [{ ...base, text: r.stops[m.n - 1].name! }];
        if (m.kind === "start") {
          return [{ ...base, ...named(r.loop ? "Start and finish" : "Start", r.start) }];
        }
        return m.kind === "end" ? [{ ...base, ...named("Finish", r.end) }] : [];
      });
      labels = placeLabels(items, {
        bounds: { x: 26, y: titleH + 20, w: W - 52, h: plan.mapH - titleH - 36 },
        line: plan.line, markers: plan.marks, measure: measurer(g, nameFont), lineH: size + 3, maxW: 340, cover,
      });
      if (labels) break;
    }
  }
  const list = labels ? [] : entries(r, 18);
  // A few long names get the full width.
  const cols = list.length > 4 ? 2 : 1;
  const rows = Math.ceil(list.length / cols), rowH = rows > 6 ? 40 : 46;
  if (!labels) plan = attempt(96, plain + rows * rowH + 14, 52);
  const { mapH, view, line, marks } = plan;

  const map = await basemap(view, W, mapH, "light");
  if (map) g.drawImage(map, 0, 0); else { g.fillStyle = GROUND.light; g.fillRect(0, 0, W, mapH); }
  const fade = g.createLinearGradient(0, 0, 0, titleH + 46);
  fade.addColorStop(0, "rgba(238,242,240,.96)"); fade.addColorStop(0.72, "rgba(238,242,240,.82)"); fade.addColorStop(1, "rgba(238,242,240,0)");
  g.fillStyle = fade;
  g.fillRect(0, 0, W, titleH + 46);

  path(g, line, "#fff", 30);
  path(g, line, C.green, 18);
  drawMarks(g, marks, r.loop, LIGHT);
  labels?.forEach((l) => l.lines.forEach((s, i) => text(g, s, l.x, l.y + (nameFont.size + 3) * i + nameFont.size * 0.89, { ...nameFont, align: l.align, halo: 10 })));
  title.lines.forEach((s, i) => text(g, s, PAD, 30 + title.size * (i + 1), { size: title.size, weight: 800, spacing: -2 }));

  g.fillStyle = "#fff";
  g.fillRect(0, mapH, W, H - mapH);
  const w = text(g, kmLabel(r.distanceM), PAD, mapH + 92, { size: 84, weight: 800, spacing: -2 });
  text(g, timeLabel(r.timeS), PAD + w + 44, mapH + 92, { size: 84, weight: 800, spacing: -2 });
  roundRect(g, { x: PAD, y: mapH + 122, w: W - 2 * PAD, h: 14 }, 7, C.track);
  roundRect(g, { x: PAD, y: mapH + 122, w: Math.max(14, (W - 2 * PAD) * fact.share), h: 14 }, 7, C.green);
  text(g, fact.text, PAD, mapH + 184, { size: 38, weight: 700, fill: C.deep });
  let y = mapH + 184;
  if (rental) {
    y += 50;
    badge(g, PAD + 18, y - 13, 38);
    text(g, rental, PAD + 52, y, { size: 36, weight: 600, fill: C.ink2 });
  }
  if (list.length) {
    const colW = (W - 2 * PAD) / cols, font: TextOpts = { size: rowH > 40 ? 32 : 29, weight: 600 };
    y += 18;
    list.forEach((e, i) => {
      const x = PAD + Math.floor(i / rows) * colW, cy = y + (i % rows) * rowH + rowH / 2;
      bullet(g, e, x + 18, cy, 16, r.loop, LIGHT);
      text(g, ellipsize(e.name, colW - 64, measurer(g, font)), x + 46, cy + font.size * 0.35, { ...font, fill: e.kind === "more" ? C.muted : C.ink });
    });
  }
  g.fillStyle = C.line;
  g.fillRect(PAD, H - 82, W - 2 * PAD, 2);
  logo(g, PAD, H - 62, 42, C.green, C.deep);
  credits(g, H - 45, C.muted, !!map);
}

function bullet(g: Ctx, e: Entry, x: number, y: number, r: number, loop: boolean, look: { stop: string; stopText: string; start: string; line: string; soft: string }) {
  if (e.kind === "stop") {
    circle(g, x, y, r, look.stop);
    const size = Math.round(r * (e.n > 9 ? 1.05 : 1.2));
    text(g, String(e.n), x, y + size * 0.36, { size, weight: 800, fill: look.stopText, align: "center" });
  } else if (e.soft) circle(g, x, y, r - 4, look.soft, look.line, 4);
  else if (e.kind === "end" || (e.kind === "start" && loop)) circle(g, x, y, r - 3, C.orange, "#fff", 4);
  else if (e.kind === "start") circle(g, x, y, r - 5, look.start, look.line, 6);
}

// ------------------------------------------------------------ B: the line

interface Row { kind: "start" | "stop" | "end" | "park" | "more"; name: string; sub: string | null; atM: number; label: string }

/** Row sizes from roomy to tight: the first set that fits is used. */
const ROWS = [
  { stop: 62, stopSub: 110, park: 60, parkSub: 92, name: 48, sub: 30, parkName: 36, subs: true, parkSubs: true, parks: true },
  { stop: 60, stopSub: 104, park: 56, parkSub: 56, name: 46, sub: 30, parkName: 34, subs: true, parkSubs: false, parks: true },
  { stop: 58, stopSub: 58, park: 48, parkSub: 48, name: 42, sub: 28, parkName: 32, subs: false, parkSubs: false, parks: true },
  { stop: 47, stopSub: 47, park: 41, parkSub: 41, name: 36, sub: 26, parkName: 28, subs: false, parkSubs: false, parks: true },
  { stop: 46, stopSub: 46, park: 0, parkSub: 0, name: 36, sub: 26, parkName: 28, subs: false, parkSubs: false, parks: false },
];

async function drawB(g: Ctx, r: ShareRoute) {
  const H = 1920;
  g.fillStyle = C.paper;
  g.fillRect(0, 0, W, H);

  // A small map in the corner, so the line has a place.
  const X = 680, MW = W - X, MH = 650;
  const view = fitView(r.coords, MW, MH, { x: 50, y: 250, w: MW - 100, h: MH - 310 });
  const map = await basemap(view, MW, MH, "light");
  g.save();
  g.beginPath();
  g.roundRect(X, -10, MW + 10, MH + 10, [0, 0, 0, 44]);
  g.clip();
  if (map) g.drawImage(map, X, 0); else { g.fillStyle = "#E9EDE6"; g.fillRect(X, 0, MW, MH); }
  g.translate(X, 0);
  const line = r.coords.map(view.project);
  path(g, line, "#fff", 15);
  path(g, line, C.green, 9);
  drawMarks(g, marksFor({ ...r, stops: [], parks: [] }, view, { x: 0, y: 0, w: MW, h: MH }, { stop: 0, start: 15, end: 18, park: 0 }), r.loop, LIGHT);
  g.restore();

  const title = fitText(g, r.title, X - PAD - 36, 3, { size: 68, weight: 800, spacing: -1.5 }, 48);
  let y = 246;
  for (const s of title.lines) text(g, s, PAD, (y += title.size * 1.06), { size: title.size, weight: 800, spacing: -1.5 });
  const big: TextOpts = { size: 54, weight: 800, spacing: -1, fill: C.deep };
  y += 88;
  const kmW = text(g, kmLabel(r.distanceM), PAD, y, big);
  text(g, timeLabel(r.timeS), PAD + kmW + 26, y, big);
  const small: TextOpts = { size: 34, weight: 600, fill: C.ink2 };
  y += 6;
  for (const s of wrapCut(pathFact(r).text, X - PAD - 30, 2, measurer(g, small))) text(g, s, PAD, (y += 44), small);
  const rental = rentalFact(r, true);
  if (rental) { y += 56; badge(g, PAD + 18, y - 12, 36); text(g, rental, PAD + 50, y, small); }

  // The line itself, between the header and the credits.
  const top = Math.max(750, y + 96), bottom = 1566;
  const marks: Row[] = [
    { kind: "start", name: startName(r), sub: null, atM: r.start.atM, label: r.start.name ? "Start" : "" },
    ...r.stops.map((s, i): Row => ({ kind: "stop", name: s.name ?? `Stop ${i + 1}`, sub: null, atM: s.atM, label: kmLabel(s.atM) })),
    { kind: "end", name: r.loop ? (r.start.name ? `Back ${r.start.hidden ? "near" : "to"} ${r.start.name.replace(/^Near /, "near ")}` : "Back to the start") : endName(r.end, "Finish"), sub: null, atM: r.end.atM, label: kmLabel(r.distanceM) },
  ];
  for (let i = 0; i < marks.length - 1; i++) marks[i].sub = stretch(r, marks[i].atM, marks[i + 1].atM);
  const parks = r.parks.map((p): Row => ({ kind: "park", name: p.name ?? "Bike parking", sub: `Park here, free ${r.capMinutes} min starts again`, atM: p.atM, label: "" }));
  const minOf = (row: Row, k: (typeof ROWS)[number]) => (row.kind === "park" ? (k.parkSubs ? k.parkSub : k.park) : row.sub && k.subs ? k.stopSub : k.stop);
  let look = ROWS[0], rows: Row[] = [];
  for (look of ROWS) {
    rows = [...marks, ...(look.parks ? parks : [])].sort((p, q) => p.atM - q.atM || (p.kind === "end" ? 1 : q.kind === "end" ? -1 : 0));
    if (rows.slice(0, -1).reduce((s, x) => s + minOf(x, look), 0) <= bottom - top) break;
  }
  const max = Math.floor((bottom - top) / look.stop) + 1;
  if (!look.parks && rows.length > max) {
    rows = elide(rows, max).map((x, i, all): Row => ("more" in x
      ? { kind: "more", name: `and ${x.more} more stops`, sub: null, atM: ((all[i - 1] as Row).atM + (all[i + 1] as Row).atM) / 2, label: "" } : x));
  }
  const ys = spaceRows(rows.map((x) => ({ min: minOf(x, look), atM: x.atM })), bottom - top).map((v) => v + top);

  const LX = 250;
  path(g, [[LX, ys[0]], [LX, ys[ys.length - 1]]], C.green, 34);
  // Grey where the way isn't a park connector or a cycling path.
  const yAt = (m: number) => {
    let i = 1;
    while (i < rows.length - 1 && rows[i].atM < m) i++;
    const a = rows[i - 1].atM, b = rows[i].atM;
    return ys[i - 1] + (ys[i] - ys[i - 1]) * (b > a ? Math.min(1, Math.max(0, (m - a) / (b - a))) : 0);
  };
  // Bits closer than a few pixels are drawn as one, or left out: thin stripes only look like a fault.
  const grey: [number, number][] = [];
  for (const t of r.tiers) {
    if (t.tier <= 1) continue;
    const from = yAt(t.fromM), to = yAt(t.toM), prev = grey[grey.length - 1];
    if (prev && from - prev[1] < 5) prev[1] = to; else grey.push([from, to]);
  }
  g.fillStyle = C.other;
  for (const [from, to] of grey) if (to - from >= 6) g.fillRect(LX - 17, from, 34, to - from);

  const k = look.name / 48, nameW = W - PAD - 312;
  rows.forEach((row, i) => {
    const cy = ys[i], park = row.kind === "park", heavy = row.kind === "start" || row.kind === "end";
    if (row.kind === "start") circle(g, LX, cy, 26 * Math.max(0.8, k), r.start.hidden ? "#D5E8DC" : "#fff", C.green, 13 * k);
    else if (row.kind === "end") circle(g, LX, cy, 31 * Math.max(0.8, k), C.orange, "#fff", 11 * k);
    else if (park) badge(g, LX, cy, 46 * k, C.dark, "#fff", 5);
    else if (row.kind === "more") for (const d of [-11, 0, 11]) circle(g, LX, cy + d, 3.5, "#fff");
    else circle(g, LX, cy, 22 * Math.max(0.75, k), "#fff", C.dark, 9 * k);
    const size = park ? look.parkName : look.name;
    const font: TextOpts = { size, weight: heavy ? 800 : park || row.kind === "more" ? 600 : 700, fill: park || row.kind === "more" ? C.ink2 : C.ink };
    const sub = park ? look.parkSubs && row.sub : look.subs && row.sub;
    const base = cy + size * 0.35 - (sub ? (park ? 14 : 12) : 0);
    text(g, ellipsize(row.name, nameW, measurer(g, font)), 312, base, font);
    if (sub) {
      const f: TextOpts = park ? { size: 28, weight: 500, fill: C.muted } : { size: look.sub, weight: 600, fill: C.green };
      text(g, ellipsize(sub, nameW, measurer(g, f)), 312, base + (park ? 36 : 40), f);
    }
    if (row.label) text(g, row.label, 196, cy + 11, { size: Math.round(32 * Math.max(0.85, k)), weight: 600, fill: C.muted, align: "right" });
  });
  logo(g, PAD, 1652, 46, C.green, C.deep);
  credits(g, 1666, C.muted, !!map);
}

// ------------------------------------------------------------ C: the shape

async function drawC(g: Ctx, r: ShareRoute) {
  const H = 1080, RX = 638;
  const title = fitText(g, r.title, W - 2 * PAD, 2, { size: 84, weight: 800, spacing: -2 }, 56);
  const titleB = 40 + title.lines.length * title.size;
  const area: Box = { x: 88, y: titleB + 62, w: RX - 88 - 90, h: 940 - titleB - 62 };
  const view = fitView(r.coords, W, H, area);
  const map = await basemap(view, W, H, "green");
  if (map) g.drawImage(map, 0, 0); else { g.fillStyle = C.green; g.fillRect(0, 0, W, H); }
  const fade = g.createLinearGradient(540, 0, W, 0);
  fade.addColorStop(0, "rgba(23,128,79,0)"); fade.addColorStop(0.2, C.green);
  g.fillStyle = fade;
  g.fillRect(540, 0, 540, H);

  const line = r.coords.map(view.project);
  path(g, line, "#fff", 30);
  const bounds: Box = { x: 24, y: titleB + 20, w: RX - 60, h: 970 - titleB - 20 };
  drawMarks(g, marksFor(r, view, bounds, { stop: 29, start: 31, end: 33, park: 21 }), r.loop,
    { stop: "#fff", stopText: C.deep, edge: C.green, line: "#fff", start: C.green, soft: "rgba(255,255,255,.28)", park: C.pine });
  title.lines.forEach((s, i) => text(g, s, PAD, 38 + title.size * (i + 1), { size: title.size, weight: 800, spacing: -2, fill: "#fff" }));

  const colW = W - 40 - RX;
  let y = titleB + 176;
  const num = kmLabel(r.distanceM).replace(" km", "");
  let size = 156;
  while (size > 90 && measurer(g, { size, weight: 800, spacing: -6 })(num) > colW - 100) size -= 6;
  const w = text(g, num, RX, y, { size, weight: 800, spacing: -6, fill: "#fff" });
  text(g, "km", RX + w + 14, y, { size: 60, weight: 700, fill: "#fff" });
  text(g, timeLabel(r.timeS), RX + 6, (y += 66), { size: 50, weight: 700, fill: "#fff" });
  const small: TextOpts = { size: 34, weight: 600, fill: C.pale };
  y += 6;
  for (const s of wrapCut(pathFact(r).text, colW - 6, 2, measurer(g, small))) text(g, s, RX + 6, (y += 44), small);
  const rental = rentalFact(r, true);
  if (rental) { y += 50; badge(g, RX + 23, y - 12, 34, C.pine); text(g, rental, RX + 52, y, small); }

  // The places, as large as the room allows: two lines for a long name while there are few of them.
  const room = 966 - (y + 26);
  const fits = Math.floor(room / 31), list = entries(r, fits);
  const tight = Math.min(56, room / list.length);
  const nameW = colW - 48;
  const font: TextOpts = { size: tight >= 50 ? 33 : Math.max(25, Math.round(tight * 0.7)), weight: 600, fill: "#fff" };
  // A little smaller is better than cutting the end off a name.
  while (font.size > 28 && list.some((e) => measurer(g, font)(e.name) > nameW) && list.every((e) => measurer(g, { ...font, size: 28 })(e.name) <= nameW)) font.size--;
  const m = measurer(g, font);
  const lineH = font.size * 1.12;
  const one = list.map((e) => [ellipsize(e.name, nameW, m)]), two = list.map((e) => wrapCut(e.name, nameW, 2, m));
  const extra = two.reduce((s, l) => s + (l.length - 1) * lineH, 0);
  const lines = extra && tight * list.length + extra <= room ? two : one;
  y += 26;
  const k = Math.min(1, font.size / 33);
  list.forEach((e, i) => {
    const cy = y + tight / 2;
    bullet(g, e, RX + 22, cy, 17 * Math.max(0.8, k), r.loop, { stop: "#fff", stopText: C.deep, start: C.green, line: "#fff", soft: "rgba(255,255,255,.28)" });
    lines[i].forEach((s, j) => text(g, s, RX + 54, cy + font.size * 0.35 + j * lineH, { ...font, fill: e.kind === "more" ? C.pale : "#fff" }));
    y += tight + (lines[i].length - 1) * lineH;
  });

  logo(g, PAD, 1002, 46, "#fff", "#fff");
  credits(g, 1022, C.pale, !!map, 20);
}

// ------------------------------------------------------------ out

let queue: Promise<unknown> = Promise.resolve();

/** Figtree in every weight used, or whatever the phone has if it can't be loaded in time. */
const fonts = () => Promise.race([
  Promise.all([500, 600, 700, 800].map((w) => document.fonts.load(`${w} 48px Figtree`))),
  new Promise((r) => setTimeout(r, 4000)),
]).catch(() => {});

export function drawPicture(r: ShareRoute, style: Style): Promise<Blob> {
  const job = queue.catch(() => {}).then(async () => {
    await fonts();
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = STYLES.find((s) => s.id === style)!.h;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("Couldn't draw the picture on this phone");
    await { a: drawA, b: drawB, c: drawC }[style](g, r);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
    // Free the memory at once: iPhones keep canvases around for a while.
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error("Couldn't make the picture");
    return blob;
  });
  queue = job;
  return job;
}
