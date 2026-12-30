import assert from "node:assert/strict";
import test from "node:test";
import { haversine, type Leg, type LonLat, type RouteResult } from "@kayuh/router";
import { fitView, placeLabels, spaceRows, spreadMarkers, wrap, elide, type LabelItem, type XY } from "../src/share/layout.ts";
import { APPLE_MAX, appleLink, GOOGLE_MAX, googleLink, leftOutText, pickWaypoints } from "../src/share/mapLinks.ts";
import { caption, fileName, hideByDefault, movedEnds, pathFact, rackName, rentalFact, shareGpx, shareRoute, stretch, timeLabel, type ShareSource } from "../src/share/shareRoute.ts";

const M = 1 / 111_195;
/** A point east and north of a corner of Punggol, in metres. */
const at = (x: number, y: number): LonLat => [103.9 + x * M, 1.4 + y * M];
/** A route through these corners, with a point every 20 m, riding legs ending at `parks` (indexes of corners). */
function routeOf(corners: [number, number][], parks: number[] = [], rack = "HDB rack · 823654_1 (sheltered)"): RouteResult {
  const coords: LonLat[] = [at(...corners[0])];
  const ends: number[] = [];
  for (let i = 1; i < corners.length; i++) {
    const [ax, ay] = corners[i - 1], [bx, by] = corners[i];
    const n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / 20));
    for (let k = 1; k <= n; k++) coords.push(at(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n));
    if (parks.includes(i)) ends.push(coords.length - 1);
  }
  ends.push(coords.length - 1);
  const cumM = [0];
  for (let i = 1; i < coords.length; i++) cumM.push(cumM[i - 1] + haversine(...coords[i - 1], ...coords[i]));
  const stop = (i: number, kind: "start" | "end" | "park") => ({ kind, lon: coords[i][0], lat: coords[i][1], name: rack, walkM: 120 });
  let from = 0;
  const legs = ends.map((to, i): Leg => {
    const leg = { from: stop(from, i ? "park" : "start"), to: stop(to, i === ends.length - 1 ? "end" : "park"), distanceM: cumM[to] - cumM[from], timeS: 600, overCap: false, startIndex: from, endIndex: to };
    from = to;
    return leg;
  });
  const total = cumM[cumM.length - 1];
  return {
    profile: "nicest", coords, cumM, distanceM: total, tierM: [total, 0, 0, 0, 0, 0], timeS: 3660, walkS: 0, signals: 0, lights: [], crossings: 0,
    segments: [{ tier: 0, from: 0, to: coords.length - 1 }], legs, instructions: [], warnings: [], steps: [], vias: [],
  };
}
const source = (route: RouteResult, points: [string, [number, number]][], extra: Partial<ShareSource> = {}): ShareSource => ({
  name: `${points[0][0]} → ${points[points.length - 1][0]}`, route, points: points.map(([label, [x, y]]) => ({ label, ll: at(x, y) })), capMinutes: 30, ...extra,
});
const HIDE = { hide: true, startArea: "Punggol MRT", endArea: null }, SHOW = { hide: false };
/** Every pair of coordinates written anywhere in the output. */
const numbers = (s: string): LonLat[] => {
  const n = [...s.replace(/%2C|%7C/g, " ").matchAll(/\d+\.\d{4,}/g)].map((m) => Number(m[0]));
  const lat = n.filter((v) => v < 2), lon = n.filter((v) => v > 100);
  assert.equal(lat.length, lon.length);
  return lon.map((v, i) => [v, lat[i]]);
};
const far = (src: ShareSource, secret: LonLat[], m = 100) => {
  const r = shareRoute(src, HIDE);
  const out = { google: googleLink(r).url, apple: appleLink(r).url, gpx: shareGpx(r), file: fileName(r, "gpx"), caption: caption(r), title: r.title };
  for (const [what, text] of Object.entries(out)) {
    assert.doesNotMatch(text, /my.?location/i, what);
    for (const p of numbers(text)) for (const s of secret) assert.ok(haversine(...p, ...s) > m, `${what} comes within ${Math.round(haversine(...p, ...s))} m of the start`);
  }
  for (const p of [...r.coords, r.start.ll, r.end.ll, ...r.stops.map((s) => s.ll), ...r.parks.map((s) => s.ll)]) for (const s of secret) assert.ok(haversine(...p, ...s) > m);
  return { r, out };
};

// ------------------------------------------------------------ hide exact start

test("hidden by default from My location or an unnamed place, not from a named one", () => {
  const r = routeOf([[0, 0], [4000, 0]]);
  const by = (a: string, b = "Coney Island") => hideByDefault(source(r, [[a, [0, 0]], [b, [4000, 0]]]));
  for (const a of ["My location", "Dropped pin", "Near Punggol MRT", "Stop 1", " "]) assert.ok(by(a), a);
  assert.ok(!by("Punggol MRT"));
  assert.ok(by("Punggol MRT", "My location"), "riding home");
});

test("the start is cut from every output, and moves about 200 m along", () => {
  const src = source(routeOf([[0, 0], [3000, 0], [3000, 3000]], [1]), [["My location", [0, 0]], ["Lorong Halus", [3000, 0]], ["Coney Island", [3000, 3000]]]);
  const { r, out } = far(src, [at(0, 0)]);
  assert.ok(r.hiddenM >= 200 && r.hiddenM < 260);
  assert.equal(r.title, "Ride to Coney Island");
  assert.ok(r.start.hidden && !r.end.hidden);
  assert.equal(r.start.name, "Punggol MRT");
  assert.match(out.gpx, /Start: near Punggol MRT/);
  assert.equal(r.distanceM, src.route.distanceM, "the rider's real numbers stay");
  assert.equal(r.stops.length, 1);
});

test("a rack a walk away: the route passing the place itself is cut too", () => {
  // The rack is 200 m from home, and the ride sets off past the front door.
  const src = source(routeOf([[0, 0], [4000, 0]]), [["My location", [200, 0]], ["Coney Island", [4000, 0]]]);
  far(src, [at(200, 0), at(0, 0)]);
});

test("a loop is cut at both ends, and a stop or rack by the start is left out", () => {
  const src = source(
    routeOf([[0, 0], [2000, 0], [2000, 2000], [120, 120], [0, 2000], [0, 0]], [1, 3]),
    [["My location", [0, 0]], ["Waterway", [2000, 0]], ["My block", [120, 120]], ["My location", [0, 0]]],
  );
  const { r } = far(src, [at(0, 0)]);
  assert.ok(r.loop && r.end.hidden);
  assert.deepEqual(r.stops.map((s) => s.name), ["Waterway"]);
  assert.equal(r.parks.length, 1);
  assert.equal(r.parkCount, 2);
  assert.match(r.title, /^\d+\.\d km loop near Punggol MRT$/);
});

test("the start coordinate is dropped when the route passes it again on the way", () => {
  const src = source(routeOf([[0, 0], [2000, 0], [-2000, 0]]), [["My location", [0, 0]], ["Far side", [-2000, 0]]]);
  const r = shareRoute(src, HIDE);
  assert.ok(r.coords.every((p) => haversine(...p, ...at(0, 0)) >= 25));
  assert.ok(!shareGpx(r).includes(at(0, 0)[0].toFixed(6)));
});

test("riding home: a finish at My location is cut as well", () => {
  const src = source(routeOf([[0, 0], [4000, 0]]), [["Punggol MRT", [0, 0]], ["My location", [4000, 0]]]);
  const { r } = far(src, [at(0, 0), at(4000, 0)]);
  assert.ok(r.end.hidden && !r.loop);
});

test("My location is never written out, even with the start showing", () => {
  const r = shareRoute(source(routeOf([[0, 0], [4000, 0]]), [["My location", [0, 0]], ["Coney Island", [4000, 0]]]), SHOW);
  assert.equal(r.title, "Ride to Coney Island");
  assert.equal(r.start.name, null);
  assert.deepEqual(r.coords[0], at(0, 0));
  assert.doesNotMatch(shareGpx(r) + caption(r) + fileName(r, "png"), /my.?location/i);
  const named = shareRoute(source(routeOf([[0, 0], [4000, 0]]), [["My location", [0, 0]], ["Coney Island", [4000, 0]]], { name: "Home from My location" }), SHOW);
  assert.doesNotMatch(named.title, /my location/i);
});

test("a typed address doesn't come back in the title or labels once hidden", () => {
  const src = source(routeOf([[0, 0], [4000, 0]]), [["12 Jalan Kayu", [0, 0]], ["Coney Island", [4000, 0]]]);
  const { r, out } = far(src, [at(0, 0)]);
  assert.doesNotMatch(JSON.stringify([r.title, r.start.name, out]), /Jalan Kayu/);
  assert.equal(shareRoute(src, SHOW).title, "12 Jalan Kayu to Coney Island");
});

test("very short routes keep a line to draw", () => {
  const r = shareRoute(source(routeOf([[0, 0], [300, 0]]), [["My location", [0, 0]], ["Shop", [300, 0]]]), HIDE);
  assert.ok(r.coords.length >= 2 && r.hiddenM <= 101 && r.hiddenM > 90);
  const loop = shareRoute(source(routeOf([[0, 0], [300, 0], [0, 0]]), [["My location", [0, 0]], ["My location", [0, 0]]]), HIDE);
  assert.ok(loop.coords.length >= 2 && loop.end.atM > loop.start.atM);
});

test("areas are looked up from the moved ends", () => {
  const src = source(routeOf([[0, 0], [4000, 0]]), [["My location", [0, 0]], ["Coney Island", [4000, 0]]]);
  assert.ok(haversine(...movedEnds(src).start, ...at(0, 0)) >= 195);
  assert.equal(movedEnds(src).end, null);
});

// ------------------------------------------------------------ facts

test("stops sit where they are ridden, in order, on a route that doubles back", () => {
  const r = shareRoute(source(routeOf([[0, 0], [3000, 0], [0, 100]]), [["A", [0, 0]], ["Far", [3000, 0]], ["Back", [1500, 60]], ["B", [0, 100]]]), SHOW);
  assert.ok(Math.abs(r.stops[0].atM - 3000) < 30);
  assert.ok(Math.abs(r.stops[1].atM - 4500) < 30);
});

test("a stop the route passes twice counts before the section that follows it", () => {
  const route = routeOf([[0, 0], [2000, 0], [2000, 1500], [2000, 0], [4000, 0]]);
  const src = source(route, [["A", [0, 0]], ["Junction", [2000, 0]], ["B", [4000, 0]]], { sections: [{ after: 1, name: "Waterway (north)", line: [at(2000, 100), at(2000, 1400)] }] });
  const r = shareRoute(src, SHOW);
  assert.ok(Math.abs(r.stops[0].atM - 2000) < 30);
  assert.equal(stretch(r, r.stops[0].atM, r.end.atM), "then along Waterway");
});

test("only says what the route supports", () => {
  const route = routeOf([[0, 0], [4000, 0]], [1]);
  route.tierM = [2000, 1000, 0, 1000, 0, 0];
  route.segments = [{ tier: 0, from: 0, to: 110 }, { tier: 1, from: 110, to: 150 }, { tier: 3, from: 150, to: 200 }];
  const src = source(route, [["A", [0, 0]], ["B", [4000, 0]]]);
  const line = [at(500, 0), at(1500, 0)];
  const on = shareRoute({ ...src, sections: [{ after: 0, name: "Punggol Waterway", line }] }, SHOW);
  assert.equal(stretch(on, 0, 4000), "then along Punggol Waterway");
  const off = shareRoute({ ...src, sections: [{ after: 0, name: "Elsewhere", line: [at(500, 900), at(1500, 900)] }] }, SHOW);
  assert.equal(stretch(off, 0, 4000), "then 4.0 km, mostly on park connectors");
  assert.deepEqual(pathFact(off), { text: "75% on park connectors and cycling paths", share: 0.75 });
  assert.equal(rentalFact(off), "1 parking stop, so each rental ride stays under 30 min");
  assert.equal(rentalFact({ ...off, underCap: false }), "1 parking stop for rental bikes");
  assert.equal(rentalFact(shareRoute({ ...src, capMinutes: null }, SHOW)), null);
  assert.equal(rackName("HDB rack · 823654_1 (sheltered)"), "HDB rack, S823654");
  assert.deepEqual([600, 3600, 3660].map(timeLabel), ["10 min", "1 h", "1 h 1 min"]);
});

// ------------------------------------------------------------ map links

const many = (n: number) => source(
  routeOf(Array.from({ length: n + 2 }, (_, i): [number, number] => [i * 800, i % 2 ? 400 : 0])),
  Array.from({ length: n + 2 }, (_, i): [string, [number, number]] => [`Place ${i}`, [i * 800, i % 2 ? 400 : 0]]),
);

test("Google gets at most 3 places, Apple 10, and what is left out is said", () => {
  for (const n of [0, 1, 3, 4, 8, 14]) {
    const r = shareRoute(many(n), SHOW);
    const g = googleLink(r), a = appleLink(r);
    const gu = new URL(g.url), au = new URL(a.url);
    assert.ok((gu.searchParams.get("waypoints")?.split("|").length ?? 0) <= GOOGLE_MAX);
    assert.ok(au.searchParams.getAll("waypoint").length <= APPLE_MAX);
    assert.equal(g.leftOut, Math.max(0, n - 3));
    assert.equal(a.leftOut, Math.max(0, n - 10));
    assert.ok(g.url.length < 2048 && a.url.length < 2048);
  }
  assert.equal(leftOutText(googleLink(shareRoute(many(8), SHOW))), "Takes 3 stops, so 5 of your 8 are left out");
  assert.equal(leftOutText(googleLink(shareRoute(many(3), SHOW))), null);
});

test("link formats", () => {
  const r = shareRoute(source(routeOf([[0, 0], [2000, 0], [4000, 0]]), [["A", [0, 0]], ["Mid", [2000, 0]], ["B", [4000, 0]]]), SHOW);
  assert.match(googleLink(r).url, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&origin=1\.40000%2C103\.90000&destination=1\.4\d+%2C103\.9\d+&waypoints=1\.4\d+%2C103\.9\d+&travelmode=bicycling$/);
  assert.match(appleLink(r).url, /^https:\/\/maps\.apple\.com\/directions\?source=1\.40000%2C103\.90000&destination=1\.4\d+%2C103\.9\d+&waypoint=1\.4\d+%2C103\.9\d+&mode=cycling$/);
});

test("stops are chosen evenly and stay in riding order", () => {
  const r = shareRoute(many(9), SHOW);
  const { points } = pickWaypoints(r, 3);
  assert.deepEqual(points.map((p) => r.stops.findIndex((s) => s.atM === p.atM)), [2, 4, 7]);
});

test("spare places go to a connector section, then to where the route bulges", () => {
  const src = source(routeOf([[0, 0], [0, 2000], [4000, 2000], [4000, 0]]), [["A", [0, 0]], ["B", [4000, 0]]], { sections: [{ after: 0, name: "Waterway", line: [at(1000, 2000), at(3000, 2000)] }] });
  const { points } = pickWaypoints(shareRoute(src, SHOW), 3);
  assert.equal(points.length, 3);
  assert.ok(points.some((p) => haversine(...p.ll, ...at(2000, 2000)) < 30), "middle of the section");
  assert.ok(points.some((p) => haversine(...p.ll, ...at(0, 2000)) < 60) && points.some((p) => haversine(...p.ll, ...at(4000, 2000)) < 60), "both corners");
  assert.equal(pickWaypoints(shareRoute(source(routeOf([[0, 0], [4000, 0]]), [["A", [0, 0]], ["B", [4000, 0]]]), SHOW), 3).points.length, 0, "a straight way needs none");
});

test("a loop still gets a shape", () => {
  const src = source(routeOf([[0, 0], [2000, 0], [2000, 2000], [0, 2000], [0, 0]]), [["Punggol MRT", [0, 0]]], { name: "8 km loop from Punggol MRT" });
  const r = shareRoute(src, SHOW);
  assert.equal(r.title, "8.0 km loop from Punggol MRT");
  assert.equal(pickWaypoints(r, 3).points.length, 3);
});

// ------------------------------------------------------------ arranging the picture

const measure = (s: string) => s.length * 18;
const BOUNDS = { x: 0, y: 0, w: 1080, h: 1000 };
const line: XY[] = [[200, 800], [500, 300], [900, 700]];
const label = (x: number, y: number, text: string): LabelItem => ({ x, y, r: 30, text });
const place = (items: LabelItem[]) => placeLabels(items, { bounds: BOUNDS, line, markers: items, measure, lineH: 40, maxW: 340 });

test("names never overlap each other, a marker or the edge", () => {
  const items = [label(200, 800, "Punggol MRT"), label(500, 300, "Punggol Waterway Park"), label(560, 380, "Lorong Halus Bridge"), label(900, 700, "Coney Island")];
  const out = place(items)!;
  assert.equal(out.length, 4);
  out.forEach((a, i) => {
    assert.ok(a.box.x >= 0 && a.box.y >= 0 && a.box.x + a.box.w <= 1080 && a.box.y + a.box.h <= 1000);
    for (const b of out.slice(i + 1)) assert.ok(a.box.x + a.box.w <= b.box.x || b.box.x + b.box.w <= a.box.x || a.box.y + a.box.h <= b.box.y || b.box.y + b.box.h <= a.box.y);
    for (const m of items) assert.ok(a.box.x + a.box.w <= m.x - 30 || a.box.x >= m.x + 30 || a.box.y + a.box.h <= m.y - 30 || a.box.y >= m.y + 30);
  });
});

test("falls back to the list when the names can't all fit", () => {
  assert.equal(place(Array.from({ length: 9 }, (_, i) => label(500 + (i % 3) * 64, 400 + Math.floor(i / 3) * 64, `Punggol Waterway Park ${i}`))), null);
});

test("a very long name is cut, not dropped", () => {
  const [l] = place([label(540, 860, "National Parks Board Horticulture Park Visitor Services Centre and Garden Shop of Singapore")])!;
  assert.ok(l.lines.length <= 3 && l.lines.every((s) => measure(s) <= 340) && l.lines[l.lines.length - 1].endsWith("…"));
});

test("markers on the same spot are spread apart and remember it", () => {
  const out = spreadMarkers([{ x: 100, y: 100, r: 30, fixed: true }, { x: 100, y: 100, r: 30 }, { x: 105, y: 100, r: 20 }], BOUNDS);
  assert.deepEqual([out[0].x, out[0].y], [100, 100]);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(Math.hypot(out[i].x - out[j].x, out[i].y - out[j].y) >= out[i].r + out[j].r - 1);
  assert.deepEqual(out[1].from, [100, 100]);
});

test("the route fills its part of the picture and stays inside", () => {
  const area = { x: 100, y: 200, w: 500, h: 600 };
  const pts = [at(0, 0), at(3000, 1000), at(500, 5000)].map((p) => fitView([at(0, 0), at(3000, 1000), at(500, 5000)], 1080, 1350, area).project(p));
  for (const [x, y] of pts) assert.ok(x >= 99.9 && x <= 600.1 && y >= 199.9 && y <= 800.1);
  assert.ok(Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1])) > 595);
});

test("lists and rows", () => {
  assert.deepEqual(wrap("Punggol Waterway Park", 260, 2, measure), ["Punggol", "Waterway Park"]);
  assert.deepEqual(elide([1, 2, 3, 4, 5, 6], 4), [1, 2, { more: 3 }, 6]);
  const ys = spaceRows([{ min: 50, atM: 0 }, { min: 50, atM: 1000 }, { min: 50, atM: 5000 }], 500);
  assert.deepEqual(ys, [0, 130, 500]);
});
