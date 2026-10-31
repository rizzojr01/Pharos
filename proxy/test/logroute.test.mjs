import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Point the log dir at a temp dir BEFORE the module reads the env var.
const LOG_DIR = mkdtempSync(path.join(tmpdir(), "pharos-logs-"));
process.env.ROUTE_LOG_DIR = LOG_DIR;
const { handleLogRoute } = await import("../server.mjs");

const TRIP = {
  presetName: null,
  nlUtterance: "around the reservoir and back",
  route: { coords: [[-73.97, 40.77], [-73.96, 40.78]], backend: "osrm" },
  tune: { beaconCount: 2 },
};

test("valid trip is appended as one JSON line with id + timestamp", async () => {
  const { status, json } = await handleLogRoute(TRIP);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(json.id);
  const lines = readFileSync(path.join(LOG_DIR, "route-logs.jsonl"), "utf8")
    .trim()
    .split("\n");
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.id, json.id);
  assert.ok(last.receivedAt);
  assert.equal(last.nlUtterance, TRIP.nlUtterance);
  assert.deepEqual(last.route.coords, TRIP.route.coords);
});

test("second log gets a distinct id", async () => {
  const a = await handleLogRoute(TRIP);
  const b = await handleLogRoute(TRIP);
  assert.notEqual(a.json.id, b.json.id);
});

test("non-object body is a 400", async () => {
  for (const bad of [null, [], "trip", 7]) {
    const { status } = await handleLogRoute(bad);
    assert.equal(status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
});

test("missing route.coords is a 400", async () => {
  const { status, json } = await handleLogRoute({ nlUtterance: "walk" });
  assert.equal(status, 400);
  assert.match(json.message, /route\.coords/);
});
