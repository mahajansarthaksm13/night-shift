import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readRunLog, redact, RunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";

const dir = mkdtempSync(join(tmpdir(), "night-shift-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function newStore(name) {
  const store = new StateStore(join(dir, `${name}.sqlite`));
  store.createNight({ id: "n1", startedAt: "2026-12-19T22:00:00.000Z", deadline: "2026-12-20T06:00:00.000Z" });
  return store;
}

test("a finished step is replayed from disk, not run again", async () => {
  const store = newStore("steps");
  let runs = 0;
  const first = await store.step("n1", "scan", async () => ({ found: ++runs }));
  const second = await store.step("n1", "scan", async () => ({ found: ++runs }));
  assert.deepEqual(first, { result: { found: 1 }, replayed: false });
  assert.deepEqual(second, { result: { found: 1 }, replayed: true });
  store.close();
});

test("a step that started but never finished runs again after a restart", async () => {
  const path = join(dir, "crash.sqlite");
  const store = new StateStore(path);
  store.createNight({ id: "n1", startedAt: "a", deadline: "b" });
  await assert.rejects(store.step("n1", "flaky", async () => {
    throw new Error("killed");
  }));
  store.close();
  const reopened = new StateStore(path);
  assert.equal(reopened.stepRecord("n1", "flaky").status, "running");
  const rerun = await reopened.step("n1", "flaky", async () => "ok");
  assert.deepEqual(rerun, { result: "ok", replayed: false });
  reopened.close();
});

test("the queue keeps one row per package and version, and merges detail", () => {
  const store = newStore("queue");
  const item = { name: "alpha", target: "1.0.1", current: "1.0.0", risk: "patch", riskRank: 1 };
  assert.equal(store.enqueue("n1", [item]), 1);
  assert.equal(store.enqueue("n1", [item]), 0);
  store.updateItem("n1", "alpha", "1.0.1", { status: "upgrading", detail: { a: 1 } });
  const updated = store.updateItem("n1", "alpha", "1.0.1", { detail: { b: 2 } });
  assert.equal(updated.status, "upgrading");
  assert.deepEqual(updated.detail, { a: 1, b: 2 });
  assert.equal(store.nextActive("n1").name, "alpha");
  store.updateItem("n1", "alpha", "1.0.1", { status: "ready" });
  assert.equal(store.nextActive("n1"), undefined);
  assert.throws(() => store.updateItem("n1", "nope", "1", {}), /no queue item/);
  store.close();
});

test("nights, spend, notes and checkpoints persist", () => {
  const store = newStore("night");
  assert.equal(store.openNight().id, "n1");
  store.addTirionSpend("n1", 1_250_000);
  store.addTirionSpend("n1", 250_000);
  store.markTirionCapHit("n1");
  const night = store.night("n1");
  assert.equal(night.tirionSpentUsd, 1.5);
  assert.equal(night.tirionCalls, 2);
  assert.ok(night.tirionCapHitAt);
  store.addNote("n1", "k", { agent: "a", kind: "x", message: "m" });
  store.addNote("n1", "k", { agent: "a", kind: "x", message: "again" });
  assert.deepEqual(store.notes("n1").map((note) => note.message), ["m"]);
  store.saveCheckpoint("w", "n1", "run-1", { phase: "after_superstep", nextNodeIds: ["b"] });
  assert.deepEqual(store.loadCheckpoint("w").checkpoint.nextNodeIds, ["b"]);
  assert.equal(store.loadCheckpoint("missing"), undefined);
  store.updateNight("n1", { phase: "done" });
  assert.equal(store.openNight(), undefined);
  store.close();
});

test("redact hides secret keys and known secret values", () => {
  const value = redact({ token: "abc", nested: { note: "used ghp_123 here", list: ["ghp_123"] }, count: 2 }, ["ghp_123"]);
  assert.deepEqual(value, { token: "[redacted]", nested: { note: "used [redacted] here", list: ["[redacted]"] }, count: 2 });
});

test("the run log appends timestamped lines, redacts, and continues its sequence", () => {
  const runsDir = join(dir, "runs");
  const log = new RunLog({ runsDir, nightId: "n1", secrets: ["s3cret"], now: () => new Date("2026-12-19T22:00:00Z") });
  log.write("scout", "scan", "started", { detail: "token s3cret", authorization: "x" });
  appendFileSync(log.path, '{"torn": ');
  const again = new RunLog({ runsDir, nightId: "n1" });
  const entry = again.write("scout", "scan", "finished");
  const entries = readRunLog(log.path);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].detail, "token [redacted]");
  assert.equal(entries[0].authorization, "[redacted]");
  assert.equal(entries[0].ts, "2026-12-19T22:00:00.000Z");
  assert.equal(entry.seq, 2);
  assert.deepEqual(readRunLog(join(dir, "missing.jsonl")), []);
});
