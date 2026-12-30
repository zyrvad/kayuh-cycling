import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cutLine, haversine, lineLength, type LonLat } from "@kayuh/router";
import {
  choices, connectorsNear, locateSection, makePath, nearestOnLine, nextStep, parseConnectors, pathLength, placeTags, places, shortName, stepPoints, whereOn,
  type Box, type TagRequest,
} from "../src/connectors.ts";
import { leftToRide } from "../src/rideSections.ts";

const data = parseConnectors(JSON.parse(readFileSync(new URL("../public/data/connectors.json", import.meta.url), "utf8")));
const waterway = data.connectors.find((c) => c.id === "punggol-waterway")!;
/** About `m` metres east (and north) of a corner in Punggol. */
const at = (e: number, n = 0): LonLat => [103.9 + e / 111_164, 1.4 + n / 111_195];

test("every path can be cut into a section and found again, whichever way it is ridden", () => {
  let paths = 0;
  for (const c of data.connectors) c.paths.forEach((p) => {
    const L = pathLength(p);
    assert.ok(Math.abs(L - p.m) < 0.03 * p.m + 15, `${c.id}: ${L} m drawn, ${p.m} m stated`);
    if (L < 500) return;
    paths++;
    for (const [on, off] of [[0.3 * L, 0.7 * L], [0.7 * L, 0.3 * L]]) {
      const line = cutLine(p.line, on, off);
      assert.ok(Math.abs(lineLength(line) - 0.4 * L) < 2);
      const hit = locateSection(data, { id: c.id, name: c.name, line });
      assert.ok(hit, c.id);
      // A path that doubles back can match in two places. The same stretch of ground will do.
      const again = cutLine(c.paths[hit.path].line, hit.on, hit.off);
      assert.ok(haversine(...again[0], ...line[0]) < 40 && haversine(...again.at(-1)!, ...line.at(-1)!) < 40, c.id);
    }
  });
  assert.ok(paths > 100);
});

test("all of a path is found again as all of it, and a connector that is gone is not found", () => {
  const p = waterway.paths[0];
  assert.deepEqual(locateSection(data, { id: waterway.id, name: waterway.name, line: p.line }), { connector: waterway, path: 0, on: 0, off: pathLength(p) });
  const back = locateSection(data, { id: "renamed", name: waterway.name, line: p.line.slice().reverse() })!;
  assert.deepEqual([back.path, back.on, back.off], [0, pathLength(p), 0]);
  assert.equal(locateSection(data, { id: "x", name: "Gone", line: p.line }), null);
  assert.equal(locateSection(data, { id: waterway.id, name: waterway.name, line: [[103.7, 1.3], [103.71, 1.3]] }), null);
});

test("a dragged end stays on its side of a path that doubles back", () => {
  const hairpin = makePath([at(0), at(1000), at(1000, 60), at(0, 60)]);
  assert.ok(Math.abs(nearestOnLine(hairpin, at(500, 32)).m - 1560) < 5); // nearer the far bank by a hair
  assert.ok(Math.abs(nearestOnLine(hairpin, at(500, 32), 480).m - 500) < 5);
});

test("steps stop at the named places and both true ends, and by distance where there are none", () => {
  const named = makePath([at(0), at(2000)], 2000, [{ m: 25, name: "Bridge" }, { m: 700, name: "Park" }, { m: 1990, name: "Park" }]);
  assert.deepEqual(places(named).map((k) => [Math.round(k.m), k.name]), [[0, "Bridge"], [700, "Park"], [Math.round(pathLength(named)), "Park"]]);
  const L = pathLength(named), stops = stepPoints(named);
  assert.ok(stops.includes(0) && stops.includes(700) && stops.includes(L));
  assert.equal(nextStep(stops, 0, 1, 0, L), 250);
  assert.equal(nextStep(stops, L, 1, 0, L), null);
  assert.equal(nextStep(stops, 700, -1, 650, L), null); // not past the other end
  assert.deepEqual(whereOn(named, 690), { text: "Park", exact: true });
  assert.equal(whereOn(named, 900).text, "200 m from Park");
  const plain = makePath([at(0), at(1500)]);
  assert.deepEqual(places(plain).map((k) => k.name), ["West end", "East end"]);
  assert.deepEqual(stepPoints(plain).slice(0, -1), [0, 250, 500, 750, 1000, 1250]);
  assert.equal(whereOn(plain, 300).text, "300 m from west end");
});

test("a tap finds the connector under it, and asks when several are close", () => {
  const on = waterway.paths[0].line[40];
  const hits = connectorsNear(data.connectors, on, 60);
  assert.equal(hits[0].id, "punggol-waterway");
  assert.equal(connectorsNear(data.connectors, [103.8, 1.2], 60).length, 0);
  const h = (id: string, d: number) => ({ id, path: 0, d, m: 0 });
  assert.deepEqual(choices([h("a", 2), h("b", 55)], 60).map((x) => x.id), ["a"]);
  assert.deepEqual(choices([h("a", 2), h("b", 20)], 60).map((x) => x.id), ["a", "b"]);
  assert.equal(choices(["a", "b", "c", "d", "e", "f"].map((x) => h(x, 1)), 60).length, 5);
});

test("name tags never overlap or leave the clear part of the map, and the first ones asked for come first", () => {
  const area: Box = { x0: 0, y0: 100, x1: 375, y1: 560 }, pin: Box = { x0: 150, y0: 200, x1: 200, y1: 250 };
  const line = (x: number, y: number): [number, number][] => Array.from({ length: 12 }, (_, i) => [x + i * 9, y + i * 4]);
  const requests: TagRequest[] = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, w: 90 + (i % 5) * 18, h: 44, at: line((i * 53) % 330, 110 + ((i * 71) % 420)) }));
  const spots = placeTags(requests, area, [pin]);
  assert.ok(spots.length >= 6 && spots.length <= 12, `${spots.length}`);
  assert.equal(spots[0].id, "c0");
  const boxes = [pin, ...spots.map((s) => s.box)];
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(!(a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1))));
  for (const { box } of spots) assert.ok(box.x0 >= area.x0 && box.x1 <= area.x1 && box.y0 >= area.y0 && box.y1 <= area.y1);
  assert.deepEqual(placeTags([{ id: "off", w: 90, h: 44, at: [] }], area), []);
});

test("short names stay recognisable", () => {
  assert.deepEqual(["Lorong Halus Park Connector", "Punggol Park Connector", "Punggol Park", "Punggol Promenade Nature Walk",
    "Whampoa Park Connector (opposite bank)", "Bukit Panjang Park Connector (Woodlands Road to KJE)"].map(shortName),
  ["Lorong Halus", "Punggol PC", "Punggol Park", "Nature Walk", "Whampoa PC (far bank)", "Bukit Panjang"]);
});

// A ride east: 0 to 1 km to the first stop, along a connector from 1.5 to 3.5 km, the second stop at 4 km, then 5 km.
const ride = {
  coords: Array.from({ length: 51 }, (_, i) => at(i * 100)), targets: [at(1000), at(4000), at(5000)],
  sections: [{ after: 1, name: "Waterway", line: [at(1500), at(3500)] }],
};

test("a new route part way through keeps only what isn't ridden yet", () => {
  const before = leftToRide({ ...ride, idx: 5, here: at(500, 80) });
  assert.equal(before.targets.length, 3);
  assert.deepEqual(before.sections, ride.sections);
  const past = leftToRide({ ...ride, idx: 12, here: at(1200, 80) });
  assert.equal(past.targets.length, 2);
  assert.equal(past.sections[0].after, 0); // straight after where the rider is now
  assert.ok(Math.abs(lineLength(past.sections[0].line) - 2000) < 5);
});

test("off course on a section, only the rest of it is kept, from beside the rider", () => {
  const { targets, sections } = leftToRide({ ...ride, idx: 20, here: at(2400, 90) });
  assert.equal(targets.length, 2);
  assert.ok(Math.abs(lineLength(sections[0].line) - 1100) < 15, `${lineLength(sections[0].line)}`);
  assert.ok(haversine(...sections[0].line.at(-1)!, ...at(3500)) < 2);
  assert.equal(leftToRide({ ...ride, idx: 36, here: at(3650, 90) }).sections.length, 0);
  assert.equal(leftToRide({ ...ride, idx: 34, here: at(3470, 90) }).sections.length, 0); // 30 m left: let it go
});
