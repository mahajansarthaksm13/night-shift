import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";
import { verifyLog } from "../src/verify-log.mjs";
import { readEffects } from "./helpers/fake-env.mjs";

const RUNNER = fileURLToPath(new URL("./helpers/run-fake-night.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "night-shift-plug-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function startNight(env = {}) {
  const child = spawn(process.execPath, [RUNNER, dir], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal, stdout, stderr })));
  return { child, exited };
}

const isTestOn = (branchPart) => (effect) => effect.command === "npm" && effect.args[0] === "test" && effect.branch.includes(branchPart);
const installs = (name) => readEffects(dir).filter((e) => e.command === "npm" && e.args[0] === "install" && e.args[1]?.startsWith(`${name}@`));

test("a night killed with SIGKILL mid-step resumes from its last completed step", { timeout: 180_000 }, async () => {
  // 1. Run until beta's tests are running, then pull the plug.
  const first = startNight({ NS_TEST_HANG: "beta" });
  const started = Date.now();
  while (!readEffects(dir).some(isTestOn("/beta-"))) {
    assert.ok(Date.now() - started < 120_000, "the first process never reached beta's tests");
    assert.equal(first.child.exitCode, null, "the first process exited early");
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  first.child.kill("SIGKILL");
  const killed = await first.exited;
  assert.equal(killed.code === 0, false, "the first process must not finish normally");

  const beforeResume = new StateStore(join(dir, "state.sqlite"));
  const nightId = beforeResume.openNight().id;
  const saved = beforeResume.loadCheckpoint(`${nightId}:upgrade:beta@1.3.0`);
  assert.deepEqual(saved.checkpoint.nextNodeIds, ["test_0"], "the last saved checkpoint is just before beta's test step");
  assert.equal(beforeResume.item(nightId, "alpha", "1.0.1").status, "local_only");
  beforeResume.close();

  // 2. Restart: the same night continues and finishes.
  const second = await startNight().exited;
  assert.equal(second.code, 0, second.stderr);

  // Completed steps ran once; only the step that was running at the kill ran again.
  assert.equal(installs("alpha").length, 1, "alpha was upgraded once");
  assert.equal(installs("beta").length, 1, "beta's install finished before the kill and was not repeated");
  assert.equal(readEffects(dir).filter(isTestOn("/beta-")).length, 2, "beta's interrupted test step ran again");
  const outdatedCalls = readEffects(dir).filter((e) => e.command === "npm" && e.args[0] === "outdated").length;

  const store = new StateStore(join(dir, "state.sqlite"));
  const status = Object.fromEntries(store.items(nightId).map((item) => [item.name, item.status]));
  assert.deepEqual(status, { alpha: "local_only", beta: "local_only", gamma: "needs_human", delta: "skipped" });
  assert.equal(store.night(nightId).phase, "done");
  store.close();

  // Watch mode ran every 30 minutes until 06:00, re-running the Scout each time; the first Scout pass did not repeat.
  const entries = readRunLog(join(dir, "runs", `${nightId}.jsonl`));
  const checks = entries.filter((e) => e.event === "watch.check").length;
  assert.ok(checks >= 14, `expected about 15 watch checks, got ${checks}`);
  assert.equal(outdatedCalls, 1 + checks);

  // The log proves an unattended night across the restart.
  const verify = verifyLog(entries);
  assert.equal(verify.ok, true, JSON.stringify(verify));
  assert.equal(verify.restarts, 1);

  const report = readFileSync(join(dir, "MORNING_REPORT.md"), "utf8");
  assert.match(report.split("\n")[0], /^\*\*0 PRs ready · 3 need you · 0 broken · \d+h \d{2}m unattended\*\*$/);
  assert.match(report, /## Needs you/);
  assert.match(report, /gamma/);
  assert.match(report, /## Unattended proof[\s\S]*\*\*PASS\*\*[\s\S]*\| Process restarts \| 1 /);
  assert.match(report, /<details>/);
  assert.ok(existsSync(join(dir, "runs", `${nightId}.MORNING_REPORT.md`)));
});
