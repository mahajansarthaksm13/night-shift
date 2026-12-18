import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { openGate, pollGates } from "../src/agents/gatekeeper.mjs";
import { buildReport, headline } from "../src/agents/reporter.mjs";
import { RunLog, readRunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";
import { createFakeExec, fakeClock, readEffects, testConfig } from "./helpers/fake-env.mjs";

const roots = [];
const stores = [];
after(() => {
  stores.forEach((store) => store.close());
  roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
});

const TOKEN = "github_pat_secret";
const SONAR = { hostUrl: "https://sonarcloud.io", projectKey: "me_fixture", token: "sonar_secret" };

function fakeGithub() {
  const readied = [];
  let number = 6;
  return {
    readied,
    findOpenPullRequest: async () => undefined,
    createDraftPullRequest: async ({ branch }) => {
      number += 1;
      return { number, html_url: `https://github.com/me/fixture/pull/${number}`, node_id: `PR_${number}`, branch };
    },
    getPullRequest: async (n) => ({ number: n, draft: true, node_id: `PR_${n}` }),
    markReadyForReview: async (id) => readied.push(id)
  };
}

function gateFetch(statuses) {
  return async (url) => {
    const pr = new URL(url).searchParams.get("pullRequest");
    const status = statuses[pr];
    if (status === 404) return { status: 404, ok: false, json: async () => ({}) };
    const conditions = status === "ERROR" ? [{ status: "ERROR", metricKey: "new_coverage", actualValue: "41.0", errorThreshold: "80" }] : [];
    return { status: 200, ok: true, json: async () => ({ projectStatus: { status, conditions } }) };
  };
}

function setup(statuses) {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-gate-"));
  roots.push(dir);
  const config = testConfig(dir, { openPullRequests: true, github: { token: TOKEN, repo: "me/fixture" }, sonar: SONAR, secrets: [TOKEN] });
  const store = new StateStore(config.stateDb);
  stores.push(store);
  store.createNight({ id: "n1", startedAt: "2026-12-19T22:00:00.000Z", deadline: "2026-12-20T06:00:00.000Z" });
  const clock = fakeClock("2026-12-19T23:00:00Z");
  const github = fakeGithub();
  const log = new RunLog({ runsDir: config.runsDir, nightId: "n1", secrets: config.secrets });
  const ctx = { config, store, exec: createFakeExec(dir), model: echoModel(), clock, github, fetch: gateFetch(statuses), log, nightId: "n1" };
  for (const [name, target] of [["alpha", "1.0.1"], ["beta", "1.3.0"], ["gamma", "3.0.0"]]) {
    store.enqueue("n1", [{ name, target, current: "1.0.0", risk: "minor", riskRank: 2 }]);
    store.updateItem("n1", name, target, { status: "tests_passed", branch: `night-shift/${name}-${target}` });
  }
  return { dir, ctx, store, github, clock, log };
}

test("only a green gate makes a draft PR ready; red and silent gates stay drafts", async () => {
  const { dir, ctx, store, github, clock, log } = setup({ 7: "OK", 8: "ERROR", 9: 404 });
  for (const item of store.items("n1")) await openGate(ctx, item);
  assert.deepEqual(store.items("n1").map((item) => item.status), ["awaiting_gate", "awaiting_gate", "awaiting_gate"]);

  await pollGates(ctx);
  const byName = Object.fromEntries(store.items("n1").map((item) => [item.name, item]));
  assert.equal(byName.alpha.status, "ready");
  assert.deepEqual(github.readied, ["PR_7"]);
  assert.equal(byName.beta.status, "gate_failed");
  assert.match(byName.beta.reason, /new_coverage 41\.0 \(limit 80\)/);
  assert.equal(byName.gamma.status, "awaiting_gate");

  clock.advance(91 * 60_000);
  await pollGates(ctx);
  assert.equal(store.item("n1", "gamma", "3.0.0").status, "gate_timeout");

  // The token reaches git only through its environment and never the log.
  const pushes = readEffects(dir).filter((effect) => effect.command === "git" && effect.args[0] === "push");
  assert.equal(pushes.length, 3);
  assert.ok(pushes.every((push) => !JSON.stringify(push.args).includes(TOKEN)));
  assert.ok(!JSON.stringify(readRunLog(log.path)).includes(TOKEN));
});

test("without Sonar settings the gate is reported as unknown, and PRs can be turned off", async () => {
  const { ctx, store } = setup({});
  ctx.config.sonar = { hostUrl: "https://sonarcloud.io" };
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  await pollGates(ctx);
  assert.equal(store.item("n1", "alpha", "1.0.1").status, "gate_unknown");
  ctx.config.openPullRequests = false;
  const local = await openGate(ctx, store.item("n1", "beta", "1.3.0"));
  assert.equal(local.status, "local_only");
});

const item = (overrides) => ({
  name: "pkg",
  target: "2.0.0",
  current: "1.0.0",
  risk: "major",
  attempts: 0,
  detail: {},
  ...overrides
});

test("the report opens with a one-line headline and links every PR's gate", () => {
  const items = [
    item({ name: "alpha", status: "ready", prNumber: 7, prUrl: "https://github.com/me/fixture/pull/7", gate: "OK", attempts: 1 }),
    item({ name: "beta", status: "gate_failed", prNumber: 8, prUrl: "https://github.com/me/fixture/pull/8", gate: "ERROR", reason: "quality gate failed", detail: { gateConditions: [{ metricKey: "new_coverage", actualValue: "41", errorThreshold: "80" }] } }),
    item({ name: "gamma", status: "needs_human", reason: "tests | still fail" }),
    item({ name: "delta", status: "skipped", reason: "prerelease" }),
    item({ name: "eps", status: "error", reason: "workflow failed" })
  ];
  const entries = [
    { ts: "2026-12-19T22:00:00.000Z", pid: 1, agent: "night-shift", step: "night", event: "process.started" },
    { ts: "2026-12-19T22:20:00.000Z", pid: 1, agent: "scout", step: "write_queue", event: "queue.updated", added: 0 },
    { ts: "2026-12-19T22:30:00.000Z", pid: 1, agent: "upgrader", step: "alpha@2.0.0", event: "tirion.call.finished", costUsd: 0.3 },
    { ts: "2026-12-20T04:41:00.000Z", pid: 2, agent: "reporter", step: "report", event: "report.publishing" }
  ];
  const config = { fixerEngine: "tirion", tirion: { nightCapUsd: 5 }, sonar: SONAR };
  const night = { id: "n1", startedAt: "s", deadline: "d", tirionCalls: 1, tirionSpentUsd: 0.3, tirionCapHitAt: null };
  const report = buildReport({ night, items, notes: [{ ts: "t", agent: "upgrader", kind: "cost_cap", message: "cap" }], entries, config, logFile: "runs/n1.jsonl" });
  const lines = report.split("\n");
  assert.equal(lines[0], "**1 PRs ready · 2 need you · 1 broken · 6h 41m unattended**");
  assert.match(report, /\[OK\]\(https:\/\/sonarcloud\.io\/summary\/new_code\?id=me_fixture&pullRequest=7\)/);
  assert.match(report, /\[ERROR\]\(https:\/\/sonarcloud\.io\/summary\/new_code\?id=me_fixture&pullRequest=8\)/);
  assert.match(report, /new_coverage=41 \(limit 80\)/);
  assert.match(report, /tests \\\| still fail/);
  assert.match(report, /## Skipped by the Scout[\s\S]*delta/);
  assert.match(report, /## Run log verification[\s\S]*FAIL: 4 entries over 6h 41m/);
  assert.doesNotMatch(report, /queue\.updated/);
  assert.match(report, /tirion\.call\.finished/);
  assert.equal(headline([], { durationMs: 0 }), "0 PRs ready · 0 need you · 0 broken · 0h 00m unattended");
});
