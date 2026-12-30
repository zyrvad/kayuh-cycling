import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createContext, DEFAULT_PREFS as prefs, F_BWD, F_FWD, finishGraph, haversine, PCN, planRoute, PoiIndex, type LonLat, type PlanRequest, type Poi } from "@kayuh/router";
import { isStillOpen, loadActiveRide, rideEndAt, saveActiveRide, type ActiveRide } from "../src/activeRide.ts";
import {
  applyRoute, freeLeftS, legNumber, pauseRide, rankParking, recorderFor, reopenRide, restartLeg, restRequest, resumeRide, rideTimeS, setAside, undoLeg, withTrack,
} from "../src/rideLegs.ts";
import { parkingLabel } from "../src/pointNames.ts";
import { deliver, finishRide, KEY as QUEUE, queuedRides, queueRide, rideRecord, sendQueuedRides, type NewRide, type RideServer } from "../src/rideSave.ts";
import { analyse, decodeTrack, encodeTrack, TrackRecorder } from "../src/track.ts";
import { continueTrip, deleteTrip, finishLater, KEY as TRIPS, listTrips, MAX_TRIPS, nextPartRide, saveTrip } from "../src/trips.ts";

const store = new Map<string, string>();
let quota = Infinity;
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (v.length > quota) throw new Error("QuotaExceededError");
    store.set(k, v);
  },
  removeItem: (k: string) => store.delete(k),
};
beforeEach(() => { store.clear(); quota = Infinity; });

// A straight connector heading east, a node every ~1.1 km, with parking at every second one.
const P: LonLat[] = Array.from({ length: 13 }, (_, i) => [103.8 + i * 0.01, 1.3]);
const pois: Poi[] = [2, 4, 6, 8, 10, 12].map((n) => ({ k: "parking", lon: P[n][0], lat: P[n][1], n: `P${n}`, s: "lta", c: 0, node: n, walk: 0 }));
const ctx = createContext(finishGraph({
  nodeCount: P.length, edgeCount: 12,
  nodeLon: Int32Array.from(P, (p) => Math.round(p[0] * 1e6)), nodeLat: Int32Array.from(P, (p) => Math.round(p[1] * 1e6)), nodeFlags: new Uint8Array(P.length),
  edgeFrom: Uint32Array.from({ length: 12 }, (_, i) => i), edgeTo: Uint32Array.from({ length: 12 }, (_, i) => i + 1),
  edgeLen: Float32Array.from({ length: 12 }, (_, i) => haversine(...P[i], ...P[i + 1])), edgeTier: new Uint8Array(12).fill(PCN),
  edgeFlags: new Uint8Array(12).fill(F_FWD | F_BWD), edgeName: new Uint32Array(12).fill(0xffffffff), edgeReason: new Uint32Array(12),
  geomStart: new Uint32Array(13), coords: new Int32Array(0), strings: [""],
}), new PoiIndex(pois));
const plan = (req: PlanRequest) => [planRoute(ctx, req, "nicest")];

const T0 = Date.parse("2026-12-30T23:50:00+08:00");
const MIN = 60_000;
function newRide(extra: Partial<ActiveRide> = {}): ActiveRide {
  const [route] = plan({ points: [P[0], P[7], P[12]], prefs, capMinutes: 30, snapToParking: false });
  return {
    route, name: "East", routeId: null, capMinutes: 30, startedAt: T0, legIndex: 0, legStart: T0, legsDone: 0,
    targets: [P[7], P[12]], sections: [], idx: 0, track: null, savedAt: T0, ...extra,
  };
}
const at = (r: ActiveRide, node: number): ActiveRide => ({ ...r, idx: r.route.coords.findIndex((c) => haversine(...c, ...P[node]) < 5) });
/** Ride along the connector at ~4 m/s from `fromM` metres east of the start. */
function ride(rec: TrackRecorder, fromMs: number, fromM: number, seconds: number) {
  for (let s = 0; s <= seconds; s++) rec.add([103.8 + (fromM + s * 4) / 111_160, 1.3], fromMs + s * 1000, null, 14.4, PCN);
}

test("a new leg before, at and after the planned parking", () => {
  const base = newRide();
  const first = base.route.legs[0].to;
  const parkNode = P.findIndex((p) => haversine(...p, first.lon, first.lat) < 5);
  assert.ok(base.route.legs.length > 1 && parkNode > 1);
  for (const [node, sameLeg] of [[parkNode - 1, true], [parkNode, false], [parkNode + 1, false]] as const) {
    const r = at(base, node);
    const rec = new TrackRecorder(T0);
    ride(rec, T0, 0, 30);
    const now = T0 + 20 * MIN;
    const { ride: fresh } = restartLeg(r, now, rec);
    assert.equal(legNumber(fresh), 2);
    assert.equal(fresh.legStart, now);
    assert.equal(fresh.legIndex, sameLeg ? 0 : 1);
    assert.equal(rec.legStarts.at(-1), rec.samples.length);
    const rest = restRequest(fresh, P[node], now, prefs);
    assert.equal(rest.request.onBike!.usedS, 0);
    assert.deepEqual(rest.targets, node >= 7 ? [P[12]] : [P[7], P[12]]);
    const next = applyRoute(fresh, plan(rest.request), rest)!;
    assert.equal(legNumber(next), 2);
    assert.ok(haversine(...next.route.coords[0], ...P[node]) < 5);
    // A route that arrives after another leg began is ignored.
    assert.equal(applyRoute(restartLeg(fresh, now + MIN).ride, plan(rest.request), rest), null);
  }
});

test("a new leg inside a connector section keeps the unridden part", () => {
  const r = at(newRide({ targets: [P[12]], sections: [{ after: 0, name: "S", line: [P[2], P[9]] }] }), 4);
  const { ride: fresh } = restartLeg(r, T0 + MIN);
  const rest = restRequest(fresh, P[4], T0 + MIN, prefs);
  assert.equal(rest.sections.length, 1);
  assert.ok(haversine(...rest.sections[0].line[0], ...P[4]) < 30);
  assert.ok(haversine(...rest.sections[0].line.at(-1)!, ...P[9]) < 5);
  assert.equal(rest.request.along!.length, 1);
});

test("undo puts back the leg, timer, route, stops and recorder", () => {
  const r = at(newRide(), 3);
  const rec = new TrackRecorder(T0);
  ride(rec, T0, 0, 10);
  const { ride: fresh, undo } = restartLeg(r, T0 + 10 * MIN, rec);
  const rest = restRequest(fresh, P[3], T0 + 10 * MIN, prefs);
  const next = applyRoute(fresh, plan(rest.request), rest)!;
  const back = undoLeg(next, undo, rec);
  for (const k of ["route", "targets", "sections", "idx", "legIndex", "legStart", "legsDone"] as const) assert.deepEqual(back[k], r[k], k);
  assert.deepEqual(rec.legStarts, [0]);
});

test("another parking spot: ranked, then routed to within this leg", () => {
  const r = at(newRide(), 1);
  const spots = rankParking(pois, { here: P[1], route: r.route, idx: r.idx!, freeLeftS: 700, speedKmh: 13 });
  assert.equal(spots[0].name, "P2");
  assert.ok(spots[0].fits && spots.some((s) => !s.fits));
  assert.ok(spots.every((s) => s.offRouteM < 5));
  const rest = restRequest({ ...r, sections: [{ after: 0, name: "S", line: [P[3], P[5]] }] }, P[1], T0 + MIN, prefs, { spot: P[4] });
  assert.equal(rest.request.parkAt, 1);
  assert.equal(rest.request.along![0].after, 1);
  assert.equal(rest.sections[0].after, 0);
  const next = applyRoute(r, plan(rest.request), rest)!;
  assert.ok(haversine(next.route.legs[0].to.lon, next.route.legs[0].to.lat, ...P[4]) < 5);
  assert.deepEqual(next.targets, [P[7], P[12]]);
  assert.equal(restRequest(at(next, 0), P[2], T0 + 2 * MIN, prefs).request.parkAt, 1, "a re-route still goes to the spot");
  assert.equal(restartLeg(at(next, 3), T0 + 9 * MIN).ride.spot, null, "parking elsewhere drops it");
});

test("two pauses, across midnight, app closed while paused, both sameRental choices", () => {
  let r = newRide();
  let rec = recorderFor(r);
  ride(rec, T0, 0, 300);
  r = pauseRide(withTrack(r, rec), T0 + 5 * MIN);
  assert.equal(pauseRide(r, T0 + 9 * MIN).pausedAt, T0 + 5 * MIN);
  assert.equal(rideTimeS(r, T0 + 60 * MIN), 300);
  saveActiveRide(r);
  // App closed; opened again after midnight, 30 minutes later.
  r = loadActiveRide()!;
  rec = recorderFor(r);
  const same = resumeRide(r, T0 + 35 * MIN, true, rec);
  assert.equal(same.undo, null);
  r = same.ride;
  assert.equal(freeLeftS(r, T0 + 35 * MIN), -5 * 60, "the rental kept running");
  // Closed again before the next fix: the gap mark is kept.
  saveActiveRide(withTrack(r, rec));
  r = loadActiveRide()!;
  rec = recorderFor(r);
  ride(rec, T0 + 35 * MIN, 3000, 300); // 1.8 km further on: walked or taken, not ridden
  r = pauseRide(withTrack(r, rec), T0 + 40 * MIN);
  const other = resumeRide(r, T0 + 70 * MIN, false, rec);
  r = other.ride;
  assert.equal(legNumber(r), 2);
  assert.equal(freeLeftS(r, T0 + 70 * MIN), 30 * 60);
  ride(rec, T0 + 70 * MIN, 4200, 300);
  assert.equal(rideTimeS(r, T0 + 75 * MIN), 15 * 60);

  const track = rec.toJSON()!;
  assert.ok(track.t.every((d) => d >= 0));
  const samples = decodeTrack(track);
  assert.equal(samples.filter((s) => s.gap).length, 2);
  assert.equal(samples.at(-1)!.t, 75 * 60, "sample times stay true to the clock");
  const a = analyse(samples, track.L);
  assert.ok(Math.abs(a.distanceM - 3600) < 60, String(a.distanceM));
  assert.ok(Math.abs(a.elapsedS - 900) <= 5 && Math.abs(a.movingS - 900) <= 5);
  assert.ok(Math.abs(a.avgKmh - 14.4) < 0.5);
  assert.equal(a.stops, 0);
  assert.ok(a.bests["1000"]! > 230 && a.bests["1000"]! < 270);
  assert.ok(a.splits.every((s) => s.kmh > 13 && s.kmh < 16));
  assert.equal(a.legs.length, 2);
  assert.ok(a.legs.every((l) => l.elapsedS <= 610));
  const body = rideRecord(r, rec, { name: r.name, endAt: T0 + 75 * MIN });
  assert.equal(body.timeS, 900);
  assert.equal(body.predictedS, Math.round((r.route.timeS / r.route.distanceM) * body.distanceM));

  assert.equal(undoLeg(r, other.undo!, rec).legStart, T0);
});

test("own bike: the pause doesn't count on the leg timer; a pause of days fits the server's limit", () => {
  const r = resumeRide(pauseRide(newRide({ capMinutes: null }), T0 + MIN), T0 + 11 * MIN, true).ride;
  assert.equal(r.legStart, T0 + 10 * MIN);
  const rec = new TrackRecorder(T0);
  ride(rec, T0, 0, 10);
  rec.gap();
  ride(rec, T0 + 72 * 3600_000, 100, 10);
  const t = encodeTrack(rec.samples, rec.legStarts)!.t;
  assert.ok(t.reduce((a, b) => a + b, 0) <= 48 * 3600);
});

test("old stored rides still load; one left open is offered, not dropped", () => {
  const old = newRide({ savedAt: Date.now() - 20 * 3600_000 });
  delete old.sections; delete old.idx;
  store.set("kayuh.activeRide", JSON.stringify(old));
  const r = loadActiveRide()!;
  assert.ok(isStillOpen(r));
  assert.equal(rideEndAt(r), r.savedAt);
  assert.equal(rideTimeS(r, r.startedAt + 1000), 1);
  const back = reopenRide({ ...r, savedAt: T0 + MIN }, T0 + 24 * 3600_000, false).ride;
  assert.equal(rideTimeS(back, T0 + 24 * 3600_000), 60);
  store.set("kayuh.activeRide", "{broken");
  assert.equal(loadActiveRide(), null);
});

const body = (n = 0): NewRide => ({
  name: "Ride", riddenAt: new Date(T0 + n).toISOString(), distanceM: 1000 + n, timeS: 300, tierM: [0, 0, 0, 0, 0, 0], polyline: "abc", source: "recorded",
});
function server() {
  const rides: { id: string; riddenAt: string; distanceM: number }[] = [];
  const s = {
    rides: async () => { if (s.mode === "offline") throw new Error("offline"); return rides; },
    logRide: async (r: NewRide) => {
      if (s.mode === "offline") throw new Error("offline");
      if (s.mode === "refuse") throw Object.assign(new Error("bad"), { status: 400 });
      if (s.mode === "portal") return {};
      rides.push({ id: `r${rides.length}`, riddenAt: r.riddenAt, distanceM: r.distanceM });
      if (s.mode === "lost") throw new Error("reply lost");
      return { id: rides.at(-1)!.id };
    },
    mode: "ok" as "ok" | "offline" | "lost" | "refuse" | "portal",
    saved: rides,
  };
  return s satisfies RideServer;
}

test("a failed save is kept and retried", async () => {
  const s = server();
  saveActiveRide(newRide());
  assert.ok(finishRide(body(), newRide()).queued);
  assert.equal(loadActiveRide(), null);
  for (const mode of ["offline", "portal"] as const) {
    s.mode = mode;
    assert.equal((await sendQueuedRides({ server: s })).waiting.length, 1);
  }
  s.mode = "ok";
  const done = await sendQueuedRides({ server: s });
  assert.deepEqual([done.saved[0].rideId, done.waiting.length, s.saved.length], ["r0", 0, 1]);
});

test("a reply lost after the server saved doesn't save it twice; two senders at once don't either", async () => {
  const s = server();
  s.mode = "lost";
  queueRide(body());
  assert.equal((await sendQueuedRides({ server: s })).waiting.length, 1);
  s.mode = "ok";
  const [a, b] = await Promise.all([sendQueuedRides({ server: s }), sendQueuedRides({ server: s })]);
  assert.equal(a, b);
  assert.deepEqual([s.saved.length, queuedRides().length], [1, 0]);
});

test("a refused ride waits for a retry by hand; full storage is reported and the ride stays", async () => {
  const s = server();
  s.mode = "refuse";
  queueRide(body());
  await sendQueuedRides({ server: s });
  s.mode = "ok";
  assert.equal((await sendQueuedRides({ server: s })).saved.length, 0);
  assert.equal((await sendQueuedRides({ server: s, force: true })).saved.length, 1);
  saveActiveRide(newRide());
  quota = 10;
  assert.equal(queueRide(body(1)), null);
  const before = store.get("kayuh.activeRide");
  quota = before!.length + 50;
  assert.deepEqual(finishRide({ ...body(1), polyline: "x".repeat(quota) }, newRide()), { queued: null, error: "full" });
  assert.ok(loadActiveRide());
  store.set(QUEUE, "{broken");
  assert.deepEqual(queuedRides(), []);
});

test("finish later, then continue as parts 2 and 3", () => {
  let r = newRide({ stopNames: [{ ll: P[12], name: "Changi" }] });
  let now = T0;
  for (const [part, node] of [[1, 3], [2, 8]] as const) {
    r = at(r, node);
    saveActiveRide(r);
    const rec = recorderFor(r);
    ride(rec, now, (node - 3) * 1112, 100);
    const done = finishLater(r, rec, P[node], prefs, { now: now + 100_000 });
    assert.ok("trip" in done);
    assert.equal(done.queued.ride.name, `East, part ${part}`);
    assert.equal(loadActiveRide(), null);
    assert.equal(listTrips().length, 1);
    const [trip] = listTrips();
    assert.equal(trip.part, part);
    assert.equal(trip.stops.at(-1)!.name, "Changi");
    assert.equal(trip.stops.length, node < 7 ? 2 : 1);
    now += 24 * 3600_000;
    const c = continueTrip(trip, P[node]);
    assert.equal(c.far, false);
    r = { ...nextPartRide(c, plan({ ...c.request!, snapToParking: false })[0], now), savedAt: now };
    assert.equal(r.part, part + 1);
  }
  const [trip] = listTrips();
  assert.ok(trip.doneM > 700 && trip.leftM > 0);
  assert.equal(continueTrip(trip, P[0]).far, true);
  assert.equal(continueTrip(trip, P[0]).destinationOnly, true);
  assert.equal(continueTrip(trip, P[12]).request, null);
  deleteTrip(trip.id);
  assert.deepEqual(listTrips(), []);
});

test("trips: at most 20, damaged data is safe", () => {
  store.set(TRIPS, "nonsense");
  assert.deepEqual(listTrips(), []);
  const t = { id: "0", name: "T", stops: [{ ll: P[1], name: null }], sections: [], prefs, capMinutes: 30, routeId: null, profile: "nicest" as const,
    part: 1, doneM: 0, leftM: 1, from: P[0], createdAt: 0, updatedAt: 0 };
  for (let i = 0; i < MAX_TRIPS; i++) assert.equal(saveTrip({ ...t, id: String(i) }), "saved");
  assert.equal(store.get(`${TRIPS}.damaged`), "nonsense");
  assert.equal(saveTrip({ ...t, id: "extra" }), "full");
  assert.equal(saveTrip(t), "saved");
  saveActiveRide(newRide());
  assert.deepEqual(finishLater(newRide(), new TrackRecorder(T0), P[0], prefs, { now: T0 }), { error: "full" });
  assert.ok(loadActiveRide() && !queuedRides().length);
  store.set(TRIPS, JSON.stringify({ v: 1, trips: [t, { id: 5 }, null] }));
  assert.equal(listTrips().length, 1);
});

test("another parking spot: with a rack every 50 m, the choices are spread out", () => {
  const racks: Poi[] = Array.from({ length: 60 }, (_, i) => ({ k: "parking", lon: 103.8005 + i * 0.00045, lat: 1.3, n: `R${i}`, s: "hdb", c: 0, node: 0, walk: 0 }));
  const { route } = newRide();
  const list = rankParking(racks, { here: P[0], route, idx: 0, freeLeftS: 1800, speedKmh: 13, limit: 5 });
  assert.equal(list.length, 5);
  assert.ok(list[0].distanceM < 100, "the nearest one is still first");
  assert.ok(list[4].distanceM > 800, `and one is a good way on (${list.map((s) => s.distanceM)})`);
  assert.deepEqual(list.map((s) => s.distanceM), list.map((s) => s.distanceM).sort((a, b) => a - b));
  // Only close together: still five to choose from.
  assert.equal(rankParking(racks.slice(0, 12), { here: P[0], route, idx: 0, freeLeftS: null, speedKmh: 13, limit: 5 }).length, 5);
});

test("turning off to the MRT keeps the rest of the trip for later", () => {
  const r = at(newRide(), 4);
  const here = P[4];
  const mrt: LonLat = P[5];
  const p = restRequest(r, here, T0 + MIN, prefs, { to: [mrt] });
  const toMrt = applyRoute(setAside(r, here), plan(p.request), p)!;
  assert.deepEqual(toMrt.targets, [mrt]);
  // A second change of mind doesn't replace what was put aside.
  assert.deepEqual(setAside(toMrt, mrt).kept, toMrt.kept);
  const rec = new TrackRecorder(T0);
  ride(rec, T0, 0, 60);
  const later = finishLater({ ...toMrt, idx: toMrt.route.coords.length - 1 }, rec, mrt, prefs, { now: T0 + 5 * MIN });
  assert.ok("trip" in later);
  assert.deepEqual(later.trip.stops.map((s) => s.ll), [P[7], P[12]]);
  assert.deepEqual(later.trip.from, mrt);
  const left = haversine(...P[4], ...P[12]);
  assert.ok(Math.abs(later.trip.leftM - left) < 50, `${later.trip.leftM} of ${left}`);
  // The next part starts clean.
  assert.equal(nextPartRide(continueTrip(later.trip, mrt), r.route, T0).kept, undefined);
});

test("with no room on the phone, a ride can go straight to the server, once", async () => {
  const rec = new TrackRecorder(T0);
  ride(rec, T0, 0, 60);
  const record = rideRecord(newRide(), rec, { name: "x", endAt: T0 + MIN });
  const there: { id: string; riddenAt: string; distanceM: number }[] = [];
  let reply = false;
  const server: RideServer = {
    logRide: async (x) => { there.push({ id: `r${there.length}`, riddenAt: x.riddenAt, distanceM: x.distanceM }); if (!reply) throw new Error("reply lost"); return { id: there.at(-1)!.id }; },
    rides: async () => there,
  };
  let sent = false;
  await assert.rejects(deliver(record, false, server, () => { sent = true; }));
  assert.ok(sent);
  reply = true;
  assert.equal(await deliver(record, sent, server), "r0");
  assert.equal(there.length, 1);
  await assert.rejects(deliver(record, false, { ...server, logRide: async () => ({}) }), /confirm/);
});

test("rack codes are left out of parking names", () => {
  assert.equal(parkingLabel("HDB rack · S821302 (sheltered)"), "HDB rack (sheltered)");
  assert.equal(parkingLabel("HDB rack · 823654_1"), "HDB rack");
  assert.equal(parkingLabel("Yellow box · Bus Stop 65229"), "Yellow box · Bus Stop 65229");
  assert.equal(parkingLabel("NParks rack · Springleaf Nature Park"), "NParks rack · Springleaf Nature Park");
});
