import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { app, type Env } from "../src/index.ts";
import { createOneMap, NotConfigured, oneMap } from "../src/onemap.ts";
import { testDb } from "./d1shim.ts";

const HOUR = 3600_000;
const PASSWORD = "test-password-do-not-leak";
let env: Env;
let clock: number;
let logins: number;
let used: string[]; // Authorization header of each search
let loginStatus: number;
let searchStatus: (token: string) => number;
let results: unknown[];

beforeEach(() => {
  env = { DB: testDb(), ONEMAP_EMAIL: "rider@example.test", ONEMAP_PASSWORD: PASSWORD };
  clock = 1_800_000_000_000;
  logins = 0;
  used = [];
  loginStatus = 200;
  searchStatus = () => 200;
  results = [];
  oneMap.reset();
});

const fake = (async (url: string, init: RequestInit) => {
  assert.ok(init.signal, "upstream calls have a timeout");
  if (String(url).includes("getToken")) {
    logins++;
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body as string), { email: env.ONEMAP_EMAIL, password: PASSWORD });
    if (loginStatus !== 200) return new Response(`{"message":"bad ${PASSWORD}"}`, { status: loginStatus });
    return Response.json({ access_token: `tok${logins}`, expiry_timestamp: String((clock + 72 * HOUR) / 1000) });
  }
  const token = (init.headers as Record<string, string>).Authorization;
  used.push(token);
  return Response.json({ results }, { status: searchStatus(token) });
}) as typeof fetch;

const make = () => createOneMap({ fetch: fake, now: () => clock });
const stored = async () => (await env.DB.prepare("SELECT token FROM service_tokens").first<{ token: string }>())?.token ?? null;

test("first search logs in, stores the token (never the password) and maps results", async () => {
  const r = { SEARCHVAL: "CHANGI VILLAGE", BUILDING: "CHANGI VILLAGE", ADDRESS: "CHANGI VILLAGE", POSTAL: "NIL", LATITUDE: "1.3887", LONGITUDE: "103.988" };
  results = [r, { ...r, LATITUDE: "1.38871", LONGITUDE: "103.98801" }];
  const places = await make().search("changi village", env);
  assert.deepEqual(places, [{ name: "Changi Village", address: "Changi Village", postal: "", lat: 1.3887, lon: 103.988 }]);
  assert.deepEqual([logins, used, await stored()], [1, ["tok1"], "tok1"]);
  const rows = await env.DB.prepare("SELECT * FROM service_tokens").all();
  assert.ok(!JSON.stringify(rows.results).includes(PASSWORD));
});

test("the token is reused from memory, and from D1 after an isolate restart", async () => {
  const one = make();
  await one.search("aa", env);
  await env.DB.prepare("DELETE FROM service_tokens").run();
  await one.search("bb", env);
  assert.equal(logins, 1, "memory");
  one.reset();
  await one.search("cc", env);
  assert.equal(logins, 2);
  await make().search("dd", env);
  assert.deepEqual([logins, used.at(-1)], [2, "tok2"], "D1");
});

test("renews with less than 12 hours left", async () => {
  const one = make();
  await one.search("aa", env);
  clock += 60 * HOUR;
  await one.search("bb", env);
  assert.equal(logins, 1, "exactly 12 hours left is still fine");
  clock += 1000;
  await one.search("cc", env);
  assert.deepEqual([logins, used.at(-1), await stored()], [2, "tok2", "tok2"]);
});

test("a failed early renewal keeps the still-valid token, until it expires", async () => {
  const one = make();
  await one.search("aa", env);
  clock += 61 * HOUR;
  loginStatus = 401;
  await one.search("bb", env);
  await one.search("cc", env);
  assert.deepEqual([logins, used.at(-1)], [2, "tok1"], "no second attempt within 60 s");
  clock += 12 * HOUR;
  await assert.rejects(one.search("dd", env), /login 401/);
});

for (const status of [401, 403]) {
  test(`search ${status}: one new login and one retry`, async () => {
    const one = make();
    await one.search("aa", env);
    searchStatus = (t) => (t === "tok1" ? status : 200);
    await one.search("bb", env);
    assert.deepEqual([logins, used, await stored()], [2, ["tok1", "tok1", "tok2"], "tok2"]);
  });
}

test("a second 401 is an error, with no loop and no login storm", async () => {
  const one = make();
  searchStatus = () => 401;
  await assert.rejects(one.search("aa", env), /search 401/);
  assert.deepEqual([logins, used.length], [2, 2]);
  await assert.rejects(one.search("bb", env));
  assert.deepEqual([logins, used.length], [2, 3]);
});

test("bad credentials wait 60 s before the next attempt", async () => {
  const one = make();
  loginStatus = 404;
  await assert.rejects(one.search("aa", env), /login 404/);
  clock += 59_000;
  await assert.rejects(one.search("bb", env), /waiting/);
  assert.deepEqual([logins, used.length], [1, 0]);
  clock += 1000;
  loginStatus = 200;
  await one.search("cc", env);
  assert.equal(logins, 2);
});

test("missing secrets", async () => {
  await assert.rejects(make().search("aa", { DB: env.DB }), NotConfigured);
  await assert.rejects(make().search("aa", { DB: env.DB, ONEMAP_EMAIL: "rider@example.test" }), NotConfigured);
  assert.equal(logins, 0);
  const res = await app.request("/api/search?q=changi", {}, { DB: env.DB });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Place search isn't set up yet" });
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("concurrent searches cause one login", async () => {
  const one = make();
  await Promise.all(["aa", "bb", "cc", "dd"].map((q) => one.search(q, env)));
  assert.deepEqual([logins, used.length], [1, 4]);
  searchStatus = (t) => (t === "tok1" ? 401 : 200);
  await Promise.all(["ee", "ff", "gg"].map((q) => one.search(q, env)));
  assert.equal(logins, 2);
});

test("a broken D1 does not stop search", async () => {
  const broken = { prepare: () => { throw new Error("D1 down"); } } as unknown as D1Database;
  await make().search("aa", { ...env, DB: broken });
  assert.deepEqual(used, ["tok1"]);
});

test("/api/search: success is cached, errors leak no secret or token", async (t) => {
  t.mock.method(globalThis, "fetch", fake);
  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => logged.push(a.map(String).join(" ")));
  clock = Date.now();
  const get = () => app.request("/api/search?q=changi", {}, env);
  const ok = await get();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Cache-Control"), "public, max-age=86400");
  assert.deepEqual(await ok.json(), { places: [] });
  searchStatus = () => 401;
  loginStatus = 401;
  const bad = await get();
  assert.equal(bad.status, 502);
  assert.equal(bad.headers.get("Cache-Control"), "no-store");
  const text = await bad.text();
  assert.deepEqual(JSON.parse(text), { error: "Place search is unavailable right now" });
  for (const secret of [PASSWORD, env.ONEMAP_EMAIL!, "tok1"]) assert.ok(!(text + logged.join("\n")).includes(secret));
});
