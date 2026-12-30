// Replays of what happened on the first real ride: position, compass and finger events against a map that, like
// MapLibre, only ever does the last move it was told.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LonLat } from "@kayuh/router";
import { angleDiff } from "../src/heading.ts";
import { HeadingTracker, type HeadingFix } from "../src/headingTracker.ts";
import { deliberateTwist, FOLLOW_RESUME_MS, RideCamera, type CameraMode } from "../src/rideCamera.ts";

const HOME: LonLat = [103.85, 1.3];
const north = (ll: LonLat, m: number): LonLat => [ll[0], ll[1] + m / 111_195];
const east = (ll: LonLat, m: number): LonLat => [ll[0] + m / (111_195 * Math.cos((ll[1] * Math.PI) / 180)), ll[1]];

function rig() {
  const m = { center: { lng: HOME[0], lat: HOME[1] }, zoom: 16, bearing: 0, moves: 0 };
  let now = 0, hidden = false, id = 0;
  const frames = new Map<number, (t: number) => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const camera = new RideCamera({
    getCenter: () => m.center, getZoom: () => m.zoom, getBearing: () => m.bearing,
    jumpTo: (to) => { m.center = { lng: to.center[0], lat: to.center[1] }; m.zoom = to.zoom; m.bearing = to.bearing; m.moves++; },
  }, {
    frame: (cb) => { frames.set(++id, cb); return id; },
    cancelFrame: (i) => { frames.delete(i); },
    after: (cb, ms) => { timers.set(++id, { at: now + ms, cb }); return id; },
    cancel: (i) => { timers.delete(i as number); },
    hidden: () => hidden,
  });
  const state = { away: false, mode: "free" as CameraMode };
  camera.onAway = (a) => (state.away = a);
  camera.onMode = (x) => (state.mode = x);
  return {
    m, camera, state, frames,
    hide: (h: boolean) => (hidden = h),
    /** Run time forward in 16 ms frames, calling `each` before every one. */
    run(ms: number, each?: (t: number) => void) {
      for (const end = now + ms; now < end;) {
        now += 16;
        each?.(now);
        for (const [i, t] of [...timers]) if (t.at <= now) { timers.delete(i); t.cb(); }
        const due = [...frames.values()];
        frames.clear();
        for (const f of due) f(now);
      }
    },
    pan(to: LonLat, zoom = 16) { camera.explore(); m.center = { lng: to[0], lat: to[1] }; m.zoom = zoom; camera.release(); },
    offM(ll: LonLat) { return Math.hypot((m.center.lng - ll[0]) * 111_195, (m.center.lat - ll[1]) * 111_195); },
  };
}

test("re-centre lands in the next frame while the compass is turning every 16 ms, with no new fix", () => {
  const r = rig();
  r.camera.setMode("heading");
  r.camera.follow(HOME);
  r.run(500);
  r.pan(north(HOME, 900));
  r.camera.recentre();
  let deg = 0;
  r.run(16, () => r.camera.setHeading((deg += 3)));
  assert.ok(r.offM(HOME) < 1, `${r.offM(HOME)} m off`);
  assert.equal(r.state.away, false);
  // Position stays put and the map keeps turning with the compass.
  r.run(1000, () => r.camera.setHeading((deg = Math.min(180, deg + 3))));
  r.run(1500);
  assert.ok(r.offM(HOME) < 1);
  assert.ok(Math.abs(angleDiff(r.m.bearing, 180)) < 1, `bearing ${r.m.bearing}`);
});

test("re-centre from far out jumps straight back to a riding zoom", () => {
  const r = rig();
  r.camera.follow(HOME);
  r.run(100);
  r.pan(east(HOME, 9000), 11);
  r.camera.recentre();
  r.run(16);
  assert.ok(r.offM(HOME) < 1);
  assert.equal(r.m.zoom, 16);
});

test("while the rider is looking around, neither GPS nor compass moves the map", () => {
  const r = rig();
  r.camera.setMode("heading");
  r.camera.follow(HOME);
  r.run(100);
  r.pan(north(HOME, 500));
  const moves = r.m.moves;
  r.run(FOLLOW_RESUME_MS - 500, (t) => { r.camera.setHeading(t % 360); r.camera.follow(HOME); });
  assert.equal(r.m.moves, moves);
  assert.equal(r.state.away, true);
});

test("after 8 s following resumes by moving the map, and only then is the rider no longer away", () => {
  const r = rig();
  r.camera.follow(HOME);
  r.run(100);
  r.pan(north(HOME, 300));
  r.run(FOLLOW_RESUME_MS + 100);
  assert.equal(r.state.away, true, "still on the way back");
  r.run(2000);
  assert.ok(r.offM(HOME) < 2, `${r.offM(HOME)} m off`);
  assert.equal(r.state.away, false);
});

test("a pinch with a 25 degree twist, then re-centre, stays in heading mode", () => {
  const r = rig();
  r.camera.setMode("heading");
  r.camera.setHeading(90);
  r.camera.follow(HOME);
  r.run(2000);
  assert.equal(deliberateTwist(25, 1), false);
  assert.equal(deliberateTwist(-40, 1), false);
  r.pan(north(HOME, 200), 14);
  r.m.bearing = 115;
  r.camera.recentre();
  r.run(16);
  assert.equal(r.state.mode, "heading");
  assert.equal(r.m.bearing, 90);
});

test("a deliberate twist holds through auto-resume until re-centre or the compass button", () => {
  const r = rig();
  r.camera.setMode("heading");
  r.camera.setHeading(90);
  r.camera.follow(HOME);
  r.run(2000);
  assert.equal(deliberateTwist(60, 0), true);
  r.camera.explore();
  r.m.bearing = 200;
  r.camera.userRotated();
  r.camera.release();
  r.run(FOLLOW_RESUME_MS + 3000);
  assert.equal(r.m.bearing, 200);
  r.camera.recentre();
  r.run(16);
  assert.equal(r.state.mode, "heading");
  assert.equal(r.m.bearing, 90);
});

test("no frames when nothing changes, when the page is hidden, or after the ride", () => {
  const r = rig();
  r.camera.setMode("heading");
  r.camera.setHeading(0);
  r.camera.follow(HOME);
  r.run(1000);
  r.camera.setHeading(2);
  r.camera.follow(HOME);
  assert.equal(r.frames.size, 0);
  r.hide(true);
  r.camera.follow(north(HOME, 50));
  assert.equal(r.frames.size, 0);
  r.hide(false);
  r.camera.wake();
  r.run(2000);
  assert.ok(r.offM(north(HOME, 50)) < 2);
  r.camera.end();
  r.pan(east(HOME, 500));
  r.run(FOLLOW_RESUME_MS + 1000);
  assert.ok(r.offM(east(HOME, 500)) < 1);
});

// ---- heading ----

const fix = (ll: LonLat, s: number, more: Partial<HeadingFix> = {}): HeadingFix =>
  ({ ll, t: s * 1000, now: s * 1000, kmh: null, course: null, accuracy: 8, route: null, ...more });
const off = (a: number | null, b: number) => Math.abs(angleDiff(a!, b));

test("riding against the planned direction faces the way you ride", () => {
  const h = new HeadingTracker();
  for (let s = 0; s < 8; s++) h.fix(fix(north(HOME, -4 * s), s, { kmh: 14, course: 180, route: 0 }));
  assert.equal(h.heading, 180);
  h.fix(fix(north(HOME, -32), 8, { kmh: 14, course: 170, route: 190 }));
  assert.equal(h.heading, 180, "a route that agrees steadies it");
});

test("with no course or speed (null or -1), recent fixes give the direction", () => {
  for (const course of [null, -1]) {
    const h = new HeadingTracker();
    for (let s = 0; s < 8; s++) h.fix(fix(east(HOME, 4 * s), s, { kmh: course, course }));
    assert.ok(off(h.heading, 90) < 1, `${h.heading}`);
    assert.equal(h.source, "track");
  }
});

test("crossing 5 km/h back and forth doesn't flap between compass and movement", () => {
  const h = new HeadingTracker();
  for (let s = 0; s < 4; s++) h.fix(fix(north(HOME, 2 * s), s, { kmh: 9, course: 0 }));
  for (let s = 4; s < 20; s++) {
    h.compass(120, 10, s * 1000 - 500);
    h.fix(fix(north(HOME, 2 * s), s, { kmh: s % 2 ? 4.5 : 5.5, course: 0 }));
    assert.equal(h.moving, true);
    assert.equal(h.heading, 0);
  }
});

test("an invalid or poor compass is ignored: the last heading holds", () => {
  const h = new HeadingTracker();
  for (let s = 0; s < 4; s++) h.fix(fix(north(HOME, 4 * s), s, { kmh: 14, course: 0 }));
  h.fix(fix(north(HOME, 14), 4, { kmh: 0 }));
  for (const acc of [-1, 45]) {
    h.compass(200, acc, 4500);
    h.fix(fix(north(HOME, 14), 5, { kmh: 0 }));
    assert.equal(h.heading, 0);
  }
  h.compass(200, 10, 6000);
  assert.equal(h.heading, 200);
});

test("a U-turn comes round within two fixes", () => {
  for (const withCourse of [true, false]) {
    const h = new HeadingTracker();
    for (let s = 0; s <= 6; s++) h.fix(fix(north(HOME, 5 * s), s, withCourse ? { kmh: 18, course: 0 } : {}));
    for (let s = 1; s <= 4; s++) {
      h.fix(fix(north(HOME, 30 - 5 * s), 6 + s, withCourse ? { kmh: 18, course: 180, route: 0 } : { route: 0 }));
      if (s >= (withCourse ? 1 : 4)) assert.ok(off(h.heading, 180) < 1, `${withCourse} ${s}: ${h.heading}`);
    }
  }
});

test("GPS wobble at a red light doesn't turn the map, with or without speed", () => {
  for (const kmh of [1.5, null]) {
    const h = new HeadingTracker();
    for (let s = 0; s < 6; s++) h.fix(fix(north(HOME, 4 * s), s, { kmh: 14, course: 0 }));
    for (let s = 6; s < 60; s++) {
      h.fix(fix(east(north(HOME, 20 + ((s * 7) % 5)), ((s * 11) % 7) - 3), s, { kmh, course: kmh === null ? null : (s * 97) % 360 }));
      if (s > 9) assert.equal(h.moving, false);
    }
    // Without speed, the first seconds of the stop still count as riding: a few degrees of slack.
    assert.ok(off(h.heading, 0) < (kmh === null ? 15 : 1), `${kmh}: ${h.heading}`);
  }
});

test("a phone mounted at an angle: the learned offset keeps the heading when stopped", () => {
  const h = new HeadingTracker();
  const ride = (compass: (s: number) => number) => {
    for (let s = 0; s < 15; s++) { h.compass(compass(s), 10, s * 1000); h.fix(fix(north(HOME, 4 * s), s, { kmh: 14, course: 0 })); }
    h.fix(fix(north(HOME, 56), 15, { kmh: 0 }));
    h.compass(compass(15), 10, 15_100);
    return h.heading;
  };
  assert.ok(off(ride(() => 320), 0) < 2, "without the offset this is 40 degrees wrong");
  const loose = new HeadingTracker();
  for (let s = 0; s < 15; s++) { loose.compass((s * 77) % 360, 10, s * 1000); loose.fix(fix(north(HOME, 4 * s), s, { kmh: 14, course: 0 })); }
  loose.fix(fix(north(HOME, 56), 15, { kmh: 0 }));
  loose.compass(250, 10, 17_000);
  assert.equal(loose.heading, 250, "a phone loose in a pocket gives no offset");
});

test("a 90 degree turn takes about a second, smoothly; compass jitter doesn't move the map", () => {
  const r = rig(), h = new HeadingTracker();
  r.camera.setMode("heading");
  const feed = (deg: number, t: number) => { const x = h.compass(deg, 10, t); if (x !== null) r.camera.setHeading(x); };
  r.run(2000, (t) => feed(0, t));
  let last = r.m.bearing;
  const turn = (t: number) => { feed(90, t); assert.ok(r.m.bearing >= last - 0.01 && r.m.bearing - last < 10, "no jerks"); last = r.m.bearing; };
  r.run(500, turn);
  assert.ok(r.m.bearing < 80, `not instant: ${r.m.bearing}`);
  r.run(800, turn);
  assert.ok(r.m.bearing > 82, `${r.m.bearing}`);
  r.run(1000, turn);
  assert.ok(off(r.m.bearing, 90) < 1);
  const moves = r.m.moves;
  r.run(2000, (t) => feed(90 + (t % 32 ? 2 : -2), t));
  assert.equal(r.m.moves, moves);
});

test("the debug log keeps inputs and source for a few minutes, never positions", () => {
  const log: import("../src/headingTracker.ts").HeadingLog[] = [];
  const h = new HeadingTracker(log);
  for (let s = 0; s < 600; s++) h.fix(fix(north(HOME, 4 * s), s, { kmh: 14, course: 0 }));
  assert.ok(log.length <= 301);
  assert.equal(log.at(-1)!.source, "course");
  assert.ok(!JSON.stringify(log).includes("103.8"));
});
