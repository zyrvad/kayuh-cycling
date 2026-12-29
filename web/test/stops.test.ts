import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { LonLat, Poi } from "@kayuh/router";
import type { NamedWay } from "../src/nearby.ts";

// state.ts talks to the router worker and the page. Stand-ins for both, so the real planner state can be driven here.
const PUNGGOL: LonLat = [103.9022, 1.4052];
const pois: Partial<Poi>[] = [{ k: "mrt", n: "Punggol", lon: PUNGGOL[0], lat: PUNGGOL[1] }];
let ways: NamedWay[] = [];
let planned: LonLat[][] = [];
let holdPlans = false;
const held: (() => void)[] = [];
const route = (points: LonLat[]) => ({
  profile: "nicest", coords: points, distanceM: 1000, timeS: 300, tierM: [1000, 0, 0, 0, 0, 0], legs: [{}], vias: points.slice(1, -1),
});
(globalThis as any).Worker = class {
  onmessage: (e: unknown) => void = () => {};
  postMessage({ id, msg }: any) {
    const reply = (result: unknown) => queueMicrotask(() => this.onmessage({ data: { id, ok: true, result } }));
    if (msg.type === "pois") reply(pois);
    else if (msg.type === "waysNear") reply(ways);
    else if (msg.type === "plan") {
      planned.push(msg.req.points);
      const go = () => reply([route(msg.req.points)]);
      if (holdPlans) held.push(go); else go();
    } else if (msg.type === "loops") reply([route([msg.req.start, [103.91, 1.41], [103.92, 1.4], msg.req.start])]);
  }
};
(globalThis as any).window = globalThis;
(globalThis as any).document = {
  documentElement: { style: { setProperty() {} } }, querySelector: () => null, addEventListener() {},
};
let sent: any = null;
(globalThis as any).fetch = async (_path: string, init: any) => {
  sent = JSON.parse(init.body);
  return { ok: true, status: 200, json: async () => ({ id: "saved-1" }) };
};

const s = await import("../src/state.ts");
const r = await import("../src/savedRoutes.ts");
const stops = await import("../src/stops.ts");
const names = await import("../src/pointNames.ts");
const places = await import("../src/places.ts");
const settle = () => new Promise((done) => setTimeout(done, 5));
const labels = () => s.points.value.map((p) => p?.label ?? null);

const A = { ll: [103.90, 1.40] as LonLat, label: "Punggol Park" };
const B = { ll: [103.95, 1.38] as LonLat, label: "Pasir Ris Park" };
const C = { ll: [103.92, 1.39] as LonLat, label: "Coney Island" };

beforeEach(async () => {
  s.cancelPick();
  s.mode.value = "ab";
  s.sharedName.value = null;
  s.points.value = [A, B];
  ways = [];
  holdPlans = false;
  await settle();
  planned = [];
});

test("a new stop is active, stays out of the list, and keeps the route", async () => {
  const before = s.results.value;
  assert.equal(before.length, 1);
  s.toggleNewStop();
  await settle();
  assert.deepEqual(s.target.value, { kind: "insert", at: 1 });
  assert.equal(stops.rowsOf(s.points.value, s.target.value).filter((x) => x.active).length, 1);
  assert.deepEqual(labels(), ["Punggol Park", "Pasir Ris Park"]);
  assert.equal(s.results.value, before);
  assert.equal(planned.length, 0);

  s.place(C);
  await settle();
  assert.deepEqual(labels(), ["Punggol Park", "Coney Island", "Pasir Ris Park"]);
  assert.deepEqual(planned, [[A.ll, C.ll, B.ll]]);
  assert.equal(s.target.value, null);
  assert.deepEqual(s.justSet.value, { at: 1, label: "Coney Island" });
});

test("cancelling, or pressing + again, leaves no empty stop", () => {
  s.toggleNewStop();
  s.cancelPick();
  assert.deepEqual(labels(), ["Punggol Park", "Pasir Ris Park"]);
  s.toggleNewStop();
  s.toggleNewStop();
  assert.equal(s.target.value, null);
  assert.deepEqual(labels(), ["Punggol Park", "Pasir Ris Park"]);
});

test("a route saved or ridden with a new stop still empty is the route on screen", () => {
  s.toggleNewStop();
  const saved = r.toNewRoute(s.results.value[0]);
  assert.deepEqual(saved.points, [A.ll, B.ll]);
  assert.equal(saved.pointNames!.length, saved.points.length);
  assert.deepEqual(s.buildActiveRide(s.results.value[0]).targets.at(-1), B.ll);
});

test("only one row is active, and changing a place keeps the old one until there is a new one", () => {
  s.toggleNewStop();
  s.changePoint(1);
  const rows = stops.rowsOf(s.points.value, s.target.value);
  assert.deepEqual(rows.map((x) => x.active), [false, true]);
  s.cancelPick();
  assert.deepEqual(labels(), ["Punggol Park", "Pasir Ris Park"]);
  s.changePoint(1);
  s.place(C);
  assert.deepEqual(labels(), ["Punggol Park", "Coney Island"]);
});

test("an empty start or destination is active by itself and can't be cancelled away", async () => {
  s.points.value = [null, null];
  assert.deepEqual(s.target.value, { kind: "set", at: 0 });
  assert.equal(stops.canCancel(s.points.value, s.target.value), false);
  s.place(A);
  assert.deepEqual(s.target.value, { kind: "set", at: 1 });
  await settle();
  assert.equal(s.results.value.length, 0);
  assert.equal(s.planning.value, false);
  s.place(B);
  assert.equal(s.target.value, null);
});

test("clearing the destination mid-plan doesn't leave the planner busy", async () => {
  holdPlans = true;
  s.points.value = [A, C];
  assert.equal(s.planning.value, true);
  s.removePoint(1);
  assert.equal(s.planning.value, false);
  held.splice(0).forEach((go) => go());
  await settle();
  assert.equal(s.results.value.length, 0);
});

test("freeform keeps extending until Done", () => {
  s.mode.value = "freeform";
  s.points.value = [A, null];
  s.place(B, true);
  assert.deepEqual(s.target.value, { kind: "extend" });
  s.place(C, true);
  assert.deepEqual(labels(), ["Punggol Park", "Pasir Ris Park", "Coney Island"]);
  assert.deepEqual(s.target.value, { kind: "extend" });
  s.cancelPick();
  assert.equal(s.target.value, null);
  assert.equal(s.points.value.length, 3);
});

test("reordering and removing carry the new stop along", () => {
  s.points.value = [A, C, B];
  s.toggleNewStop(); // rows: A, C, (new), B
  s.movePoint(0, 3); // rows: C, (new), B, A
  assert.deepEqual(labels(), ["Coney Island", "Pasir Ris Park", "Punggol Park"]);
  assert.deepEqual(s.target.value, { kind: "insert", at: 1 });
  s.removePoint(0);
  assert.deepEqual(s.target.value, { kind: "insert", at: 0 });
  s.place(C);
  assert.deepEqual(labels(), ["Coney Island", "Pasir Ris Park", "Punggol Park"]);
});

test("any change to the route clears Saved, but a better name doesn't", async () => {
  s.savedRouteId.value = "x";
  s.reverseRoute();
  assert.equal(s.savedRouteId.value, null);
  assert.deepEqual(labels(), ["Pasir Ris Park", "Punggol Park"]);
  await settle();
  planned = [];
  s.savedRouteId.value = "x";
  s.points.value = s.points.value.map((p) => ({ ...p!, label: "Renamed" }));
  await settle();
  assert.equal(s.savedRouteId.value, "x");
  assert.equal(planned.length, 0);
});

test("map taps and dragged pins get a landmark's name, and two don't read the same", async () => {
  ways = [{ name: "Punggol Waterway", tier: 0, dist: 90 }, { name: "Punggol Park Connector", tier: 0, dist: 200 }];
  s.toggleNewStop();
  s.place({ ll: [103.9100, 1.4120], label: names.UNNAMED }, true);
  await settle();
  assert.equal(labels()[1], "Near Punggol Waterway");
  s.dragPoint(0, [103.9101, 1.4121]);
  await settle();
  assert.equal(labels()[0], "Near Punggol Park Connector");
});

test("landmark names: the place itself, near it, the street, the area, then a plain fallback", () => {
  const mrt = [{ lon: 103.9, lat: 1.4, name: "Punggol", kind: "mrt" as const }];
  assert.equal(places.landmarkName([103.9001, 1.4], mrt, []), "Punggol MRT");
  assert.equal(places.landmarkName([103.9020, 1.4], mrt, []), "Near Punggol MRT");
  assert.equal(places.landmarkName([103.9100, 1.4], mrt, [{ name: "Punggol Field", tier: 5, dist: 60 }]), "Near Punggol Field");
  assert.equal(places.landmarkName([103.9100, 1.4], mrt, []), "Punggol area");
  assert.equal(places.landmarkName([103.6, 1.2], mrt, []), names.UNNAMED);
});

test("labels that only mean something to the rider are never sent", () => {
  assert.deepEqual(names.toPointNames(["My location", "Near my location", "Dropped pin", "Stop 2", "Loop point 3", "Back to start", " ", null, "Finish"]),
    Array(9).fill(null));
  assert.equal(names.toPointNames(["x".repeat(200)])[0]!.length, 80);
});

test("names are saved with the route and come back when it is opened", async () => {
  s.points.value = [{ ...A, label: "My location" }, C, { ll: [103.93, 1.39], label: names.UNNAMED }, B];
  await settle();
  await r.ensureSaved(s.results.value[0]);
  assert.deepEqual(sent.pointNames, [null, "Coney Island", null, "Pasir Ris Park"]);
  assert.equal(s.savedRouteId.value, "saved-1");

  s.toggleNewStop();
  r.openSaved({ id: "saved-1", ...sent });
  assert.equal(s.target.value, null);
  assert.equal(s.savedRouteId.value, "saved-1");
  await settle();
  assert.deepEqual([labels()[1], labels()[3]], ["Coney Island", "Pasir Ris Park"]);
  assert.equal(labels()[0], "Punggol area"); // was "My location": the nearest landmark instead
  assert.equal(s.savedRouteId.value, "saved-1");
});

test("older routes without names show landmarks, never Stop 1", async () => {
  ways = [{ name: "Punggol Waterway", tier: 0, dist: 90 }];
  const points: LonLat[] = [[103.91, 1.412], [103.92, 1.413], [103.93, 1.414]];
  r.openSaved({ id: "old", mode: "ab", name: "My location → Changi Village", points, distanceM: 9000 });
  await settle();
  assert.deepEqual(labels(), ["Near Punggol Waterway", "Near Punggol Waterway", "Changi Village"]);
  r.openGroupRoute({
    title: "Sunday spin", strictestCapMinutes: 30, meet: { name: "Punggol Settlement", lon: 103.91, lat: 1.412 },
    route: { name: "Start → End", points, pointNames: null, prefs: {} as any, distanceM: 9000, timeS: 1, tierM: [], legs: 1, polyline: "" },
  });
  await settle();
  assert.deepEqual(labels(), ["Punggol Settlement", "Near Punggol Waterway", "Near Punggol Waterway"]);
  assert.equal(s.sharedName.value, "Sunday spin");
});

test("a loop saves one name per point and reopens as a loop", async () => {
  s.mode.value = "loop";
  s.points.value = [A];
  await settle();
  const saved = r.toNewRoute(s.results.value[0]);
  assert.equal(saved.pointNames!.length, saved.points.length);
  assert.deepEqual(saved.pointNames, ["Punggol Park", null, null, "Punggol Park"]);
  const again = names.namedPoints(saved);
  assert.equal(again[0]!.label, "Punggol Park");
  assert.equal(again.at(-1)!.label, "Back to start");
  // A list of the wrong length can't be trusted to line up with the points.
  assert.equal(names.namedPoints({ ...saved, name: "x", pointNames: ["Wrong"] })[1]!.label, names.UNNAMED);
});
