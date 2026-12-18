import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { callBudget, findNumber, parseResultJson, tirionArgs, workdirProblem } from "../src/agents/tirion-fixer.mjs";
import { runUpgrade } from "../src/agents/upgrader.mjs";
import { readRunLog, RunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";
import { createFakeExec, fakeClock, readEffects, testConfig } from "./helpers/fake-env.mjs";

const roots = [];
const stores = [];
after(() => {
  stores.forEach((store) => store.close());
  roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
});

const GAMMA = { name: "gamma", target: "3.0.0", current: "2.0.0", risk: "major", riskRank: 3 };

function setup({ behavior, tirion, config: overrides = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-upgrade-"));
  roots.push(dir);
  const config = testConfig(dir, { fixerEngine: "tirion", ...overrides });
  const store = new StateStore(config.stateDb);
  stores.push(store);
  store.createNight({ id: "n1", startedAt: "2026-12-19T22:00:00.000Z", deadline: "2026-12-20T06:00:00.000Z" });
  store.enqueue("n1", [GAMMA]);
  const calls = [];
  const exec = createFakeExec(dir, {
    behavior,
    tirion: (args, options) => {
      calls.push({ args, options });
      return tirion(args, options);
    }
  });
  const log = new RunLog({ runsDir: config.runsDir, nightId: "n1" });
  const ctx = { config, store, exec, model: echoModel(), modelLive: false, clock: fakeClock("2026-12-19T22:00:00Z"), log, nightId: "n1" };
  return { dir, ctx, store, calls, log };
}

test("a failing upgrade is fixed by a headless Tirion call, which is logged with its cost", async () => {
  const behavior = { gamma: "fail" };
  const { dir, ctx, store, calls, log } = setup({
    behavior,
    tirion: () => {
      behavior.gamma = "pass";
      const result = { exit_code: 0, exit_classification: "success", outcome: { status: "completed" }, session_id: "s1", cost: { estimated_usd_micros: 420_000 } };
      return { code: 0, stdout: JSON.stringify(result), stderr: "" };
    }
  });
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(item.status, "tests_passed");
  assert.equal(item.attempts, 1);
  assert.equal(store.night("n1").tirionSpentUsd, 0.42);

  assert.equal(calls.length, 1);
  const [{ args, options }] = calls;
  assert.equal(options.cwd, ctx.config.targetDir);
  assert.equal(args[args.indexOf("-C") + 1], ctx.config.targetDir);
  assert.equal(args[args.indexOf("--prompt-permission-mode") + 1], "fail-on-ask");
  assert.equal(args[args.indexOf("--access") + 1], "workspace");
  assert.equal(args[args.indexOf("--format") + 1], "result-json");
  assert.equal(args[args.indexOf("--timeout") + 1], "600");
  assert.ok(!args.includes("auto-approve-ask") && !args.includes("full") && !args.includes("off"));
  assert.equal(options.env.TIRION_SESSION_COST_CAP_USD, "1.50");
  assert.match(options.input, /gamma was upgraded from 2\.0\.0 to 3\.0\.0/);

  const finished = readRunLog(log.path).find((entry) => entry.event === "tirion.call.finished");
  assert.equal(finished.costUsd, 0.42);
  assert.equal(finished.sessionId, "s1");
  const tests = readEffects(dir).filter((effect) => effect.command === "npm" && effect.args[0] === "test");
  assert.equal(tests.length, 2, "test_0 failed, test_1 passed, test_2 and test_3 had nothing to do");
});

test("the night cost cap stops Tirion and becomes a report entry", async () => {
  const { ctx, store, calls, log } = setup({
    behavior: { gamma: "fail" },
    config: { tirion: { bin: "tirion", timeoutSeconds: 600, nightCapUsd: 0.5, callCapUsd: 1.5, shellSandbox: "required" } },
    // No cost in the result and no session: the call is charged its whole budget.
    tirion: () => ({ code: 1, stdout: "not json", stderr: "" })
  });
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.TIRION_SESSION_COST_CAP_USD, "0.50");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /after 1 fix attempt/);
  assert.equal(store.night("n1").tirionSpentUsd, 0.5);
  assert.ok(store.night("n1").tirionCapHitAt);
  assert.equal(store.notes("n1")[0].kind, "cost_cap");
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "tirion.cap_reached"));
});

test("Tirion is never started outside a separate fixture checkout", async () => {
  const { ctx, store, calls } = setup({ behavior: { gamma: "fail" }, tirion: () => ({ code: 0, stdout: "{}", stderr: "" }) });
  ctx.config.projectRoot = join(ctx.config.targetDir, "..");
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(calls.length, 0);
  assert.match(item.reason, /no fix attempted: Tirion not started: TARGET_REPO_DIR is inside the night-shift project/);
});

test("work-directory rules", () => {
  const home = join(tmpdir(), "home-x");
  assert.match(workdirProblem(undefined, "/p", home), /absolute/);
  assert.match(workdirProblem("relative/dir", "/p", home), /absolute/);
  assert.match(workdirProblem(home, join(tmpdir(), "project"), home), /home folder/);
  assert.match(workdirProblem(tmpdir(), join(tmpdir(), "project-y"), home), /home folder/);
  assert.match(workdirProblem(join(tmpdir(), "no-git-here"), join(tmpdir(), "project-y"), home), /not the root of a git checkout/);
});

test("result parsing and budgets", () => {
  assert.equal(findNumber({ a: { b: [{ estimated_usd_micros: 5 }] } }, "estimated_usd_micros"), 5);
  assert.equal(findNumber(null, "x"), undefined);
  assert.deepEqual(parseResultJson('warning: x\n{"ok": true}'), { ok: true });
  assert.equal(parseResultJson("nothing"), undefined);
  assert.equal(parseResultJson("{broken"), undefined);
  const config = { tirion: { nightCapUsd: 5, callCapUsd: 1.5 } };
  assert.equal(callBudget(config, { tirionSpentUsd: 4.2 }).toFixed(2), "0.80");
  assert.equal(callBudget(config, { tirionSpentUsd: 0 }), 1.5);
  const args = tirionArgs({ targetDir: "/t", tirion: { shellSandbox: "required", timeoutSeconds: 600 } }, "/tmp/last.txt");
  assert.equal(args[args.indexOf("--shell-sandbox") + 1], "required");
  assert.equal(args[args.indexOf("--output-last-message") + 1], "/tmp/last.txt");
});
