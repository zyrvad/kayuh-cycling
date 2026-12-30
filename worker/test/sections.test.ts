import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { app, type Env } from "../src/index.ts";
import { testDb } from "./d1shim.ts";
import { encodePolyline } from "../src/polyline.ts";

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
const line = encodePolyline([[103.9, 1.4], [103.91, 1.41]]);
const section = { after: 0, name: "Punggol Waterway", id: "punggol-waterway", line };
const sent = [{ ...section, name: "  Punggol\nWaterway ", extra: "x" }, { after: 1, name: "Lorong Halus", id: null, line }];
const clean = [section, { after: 1, name: "Lorong Halus", line }];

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
    (await call("GET", "/api/routes")).json.routes[0].sections,
    (await call("GET", `/api/routes/${id}`)).json.route.sections,
    (await call("GET", `/api/share/${token}`)).json.route.sections,
    (await call("GET", `/api/crews/${crew.id}/routes`, undefined, BOB)).json.routes[0].sections,
    (await call("GET", `/api/group-rides/${ride.id}`, undefined, BOB)).json.route.sections,
  ] };
}

const post = (extra: object) => call("POST", "/api/routes", { ...route, ...extra });

test("sections are cleaned and round-trip on every read path", async () => {
  const { read } = await readEverywhere({ sections: sent });
  assert.deepEqual(await read(), Array(5).fill(clean));
});

test("routes saved without sections, as older rows were, or with an empty list read as null", async () => {
  for (const extra of [{}, { sections: null }, { sections: [] }]) {
    env = { DB: testDb(), DEV_AUTH: "1" };
    const { read } = await readEverywhere(extra);
    assert.deepEqual(await read(), Array(5).fill(null));
  }
});

test("bad sections are rejected", async () => {
  const one = (o: object) => [{ ...section, ...o }];
  const bad: unknown[] = [
    "abc", { 0: section }, [null], ["x"], Array(11).fill(section),
    ...[-1, 2, 0.5, "0", undefined].map((after) => one({ after })),
    [{ ...section, after: 1 }, section],
    ...["", "  ", "x".repeat(81), 1, undefined].map((name) => one({ name })),
    ...["Punggol", "a b", "-a", "a".repeat(81), 1, ""].map((id) => one({ id })),
    ...[undefined, 1, "", "abc def", line.slice(0, -1), encodePolyline([[103.9, 1.4]]),
      encodePolyline([[103.9, 1.4], [101.7, 3.1]]), line + "??".repeat(2000)].map((l) => one({ line: l })),
  ];
  for (const sections of bad) {
    const r = await post({ sections });
    assert.equal(r.status, 400, JSON.stringify(sections));
    assert.match(r.json.error, /sections|JSON object/);
  }
  assert.equal((await post({ mode: "loop", sections: [section] })).status, 400);
});

test("sections at the limits are accepted", async () => {
  const long = line + "??".repeat((4000 - line.length) >> 1);
  const sections = Array(10).fill({ after: 1, name: "x".repeat(80), id: "a".repeat(80), line: long });
  assert.equal((await post({ sections })).status, 201);
});

test("changing the points drops sections that weren't changed with them", async () => {
  const { id, ride, read } = await readEverywhere({ sections: sent });
  const moved = JSON.stringify(route.points.slice().reverse());
  await env.DB.prepare("UPDATE routes SET points = ? WHERE id = ?").bind(moved, id).run();
  await env.DB.prepare("UPDATE group_rides SET points = ? WHERE id = ?").bind(moved, ride).run();
  assert.deepEqual(await read(), Array(5).fill(null));
  // New points with new sections keep them.
  await env.DB.prepare("UPDATE routes SET points = ?, sections = ? WHERE id = ?").bind(JSON.stringify(route.points), JSON.stringify([section]), id).run();
  assert.deepEqual((await call("GET", `/api/routes/${id}`)).json.route.sections, [section]);
});

test("a malformed stored value reads as null instead of failing", async () => {
  const { id, ride, read } = await readEverywhere({ sections: sent });
  for (const raw of ["not json", '"abc"', "{}", "[1]", "[{}]", JSON.stringify([{ ...section, after: 5 }]), JSON.stringify([{ ...section, line: "x" }])]) {
    await env.DB.prepare("UPDATE routes SET sections = ? WHERE id = ?").bind(raw, id).run();
    await env.DB.prepare("UPDATE group_rides SET sections = ? WHERE id = ?").bind(raw, ride).run();
    assert.deepEqual(await read(), Array(5).fill(null), raw);
  }
});
