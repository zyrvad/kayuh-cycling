import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { app, type Env } from "../src/index.ts";
import { testDb } from "./d1shim.ts";

const ALICE = "alice@example.com", BOB = "bob@example.com";
let env: Env;

beforeEach(() => {
  env = { DB: testDb(), DEV_AUTH: "1" };
});

async function call(method: string, path: string, body?: unknown, as = ALICE) {
  const headers = { "Content-Type": "application/json", "X-Dev-Email": as };
  const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: res.status, json: (await res.json()) as any };
}

const route = {
  name: "r", mode: "ab", profile: "nicest", points: [[103.9135, 1.3016], [103.95, 1.35], [103.9876, 1.3893]],
  prefs: { speedKmh: 13, footpathAversion: 0.5, crossingAversion: 0.5 },
  distanceM: 1, timeS: 1, tierM: [1, 0, 0, 0, 0, 0], legs: 1, polyline: "_p~iF~ps|U",
};
const names = ["  Punggol\nPoint ", "   ", null];
const clean = ["Punggol Point", null, null];

/** Save a route and a group ride, then read them back every way a route's points are returned. */
async function readEverywhere(extra: object) {
  const crew = (await call("POST", "/api/crews", { name: "c" })).json;
  await call("POST", "/api/crews/join", { code: crew.inviteCode }, BOB);
  const { id } = (await call("POST", "/api/routes", { ...route, ...extra })).json;
  const { token } = (await call("POST", `/api/routes/${id}/share`, {})).json;
  await call("POST", `/api/crews/${crew.id}/routes`, { routeId: id });
  const ride = (await call("POST", `/api/crews/${crew.id}/group-rides`, {
    title: "t", startsAt: new Date(Date.now() + 86400_000).toISOString(),
    meet: { lon: 103.9, lat: 1.3, name: "m" }, route: { ...route, ...extra },
  })).json;
  return { id, ride: ride.id, read: async () => [
    (await call("GET", "/api/routes")).json.routes[0].pointNames,
    (await call("GET", `/api/routes/${id}`)).json.route.pointNames,
    (await call("GET", `/api/share/${token}`)).json.route.pointNames,
    (await call("GET", `/api/crews/${crew.id}/routes`, undefined, BOB)).json.routes[0].pointNames,
    (await call("GET", `/api/group-rides/${ride.id}`, undefined, BOB)).json.route.pointNames,
  ] };
}

test("stop names are trimmed and round-trip on every read path", async () => {
  const { read } = await readEverywhere({ pointNames: names });
  assert.deepEqual(await read(), Array(5).fill(clean));
});

test("routes saved without names, as older rows were, read as null", async () => {
  const { read } = await readEverywhere({});
  assert.deepEqual(await read(), Array(5).fill(null));
});

test("bad names are rejected", async () => {
  const bad = [["a"], ["a", "b", "c", "d"], ["x".repeat(81), null, null], [1, null, null], [{}, null, null], "abc", { 0: "a" }];
  for (const pointNames of bad) {
    const r = await call("POST", "/api/routes", { ...route, pointNames });
    assert.equal(r.status, 400, JSON.stringify(pointNames));
    assert.match(r.json.error, /pointNames/);
  }
  assert.equal((await call("POST", "/api/routes", { ...route, pointNames: ["x".repeat(80), null, null] })).status, 201);
});

test("changing the points drops names that weren't changed with them", async () => {
  const { id, ride, read } = await readEverywhere({ pointNames: names });
  const moved = JSON.stringify(route.points.slice().reverse());
  await env.DB.prepare("UPDATE routes SET points = ? WHERE id = ?").bind(moved, id).run();
  await env.DB.prepare("UPDATE group_rides SET points = ? WHERE id = ?").bind(moved, ride).run();
  assert.deepEqual(await read(), Array(5).fill(null));
  // New points with new names keep them.
  await env.DB.prepare("UPDATE routes SET points = ?, point_names = ? WHERE id = ?").bind(JSON.stringify(route.points), '["a",null,null]', id).run();
  assert.deepEqual((await call("GET", `/api/routes/${id}`)).json.route.pointNames, ["a", null, null]);
});

test("a malformed stored value reads as null instead of failing", async () => {
  const { id, ride, read } = await readEverywhere({ pointNames: names });
  for (const raw of ["not json", '"abc"', "{}", '["only one"]', "[1,2,3]"]) {
    await env.DB.prepare("UPDATE routes SET point_names = ? WHERE id = ?").bind(raw, id).run();
    await env.DB.prepare("UPDATE group_rides SET point_names = ? WHERE id = ?").bind(raw, ride).run();
    assert.deepEqual(await read(), Array(5).fill(null), raw);
  }
});
