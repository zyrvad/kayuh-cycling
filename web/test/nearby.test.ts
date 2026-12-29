import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { parseGraph } from "@kayuh/router";
import { waysNear } from "../src/nearby.ts";

const gz = gunzipSync(readFileSync(new URL("../public/data/graph.bin.gz", import.meta.url)));
const graph = parseGraph(gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer);

test("finds the named paths around a point on the real map", () => {
  const near = waysNear(graph, 103.9100, 1.4050);
  assert.ok(near.some((w) => /punggol/i.test(w.name)), near.map((w) => w.name).join(", "));
  assert.ok(near.every((w, i) => w.dist <= 250 && (i === 0 || w.dist >= near[i - 1].dist)));
  assert.ok(!near.some((w) => /^cycling path network$/i.test(w.name)));
  assert.deepEqual(waysNear(graph, 103.65, 1.1), []);
});
