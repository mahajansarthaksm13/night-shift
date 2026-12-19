import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { runNight } from "../src/night-shift.mjs";
import { readRunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";
import { createFakeExec, fakeClock, OUTDATED, readEffects, testConfig } from "./helpers/fake-env.mjs";

const roots = [];
const stores = [];
after(() => {
  stores.forEach((store) => store.close());
  roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function deps(execOptions, configOverrides = {}, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-night-"));
  roots.push(dir);
  const config = testConfig(dir, configOverrides);
  const store = new StateStore(config.stateDb);
  stores.push(store);
  return {
    dir,
    deps: {
      config,
      store,
      exec: createFakeExec(dir, { outdated: OUTDATED, ...execOptions }),
      model: { provider: echoModel(), live: false },
      clock: fakeClock("2026-12-20T04:00:00"),
      echo: false,
      ...extra
    }
  };
}

test("a dirty checkout is never touched: the night goes straight to the report", async () => {
  const { dir, deps: d } = deps({ dirty: () => true });
  const result = await runNight(d);
  assert.equal(result.phase, "done");
  assert.equal(readEffects(dir).some((e) => e.command === "npm"), false);
  assert.match(d.store.notes(result.nightId)[0].message, /uncommitted changes/);
  assert.match(readFileSync(d.config.reportPath, "utf8"), /uncommitted changes/);
});

test("a short night opens PRs, waits for gates in watch mode, follows new commits, and reports", async () => {
  let sha = "sha-base";
  const readied = [];
  const github = {
    findOpenPullRequest: async () => undefined,
    createDraftPullRequest: async ({ branch }) => ({ number: branch.includes("alpha") ? 1 : 2, html_url: `https://github.com/me/f/pull/${branch}`, node_id: branch }),
    getPullRequest: async (n) => ({ draft: true, node_id: `PR_${n}` }),
    markReadyForReview: async (id) => readied.push(id)
  };
  let polls = 0;
  const fetch = async () => {
    polls += 1;
    if (polls === 1) sha = "sha-new"; // a teammate pushes to main while the night watches
    const status = polls < 3 ? "NONE" : "OK";
    return { status: 200, ok: true, json: async () => ({ projectStatus: { status, conditions: [] } }) };
  };
  const { dir, deps: d } = deps(
    { behavior: { alpha: "pass", beta: "pass", gamma: "fail" }, baseSha: () => sha },
    {
      openPullRequests: true,
      github: { token: "tok", repo: "me/f" },
      sonar: { hostUrl: "https://sonarcloud.io", projectKey: "k", token: "s" },
      secrets: ["tok", "s"]
    },
    { github, fetch }
  );
  const result = await runNight(d);
  assert.equal(result.phase, "done");
  const status = Object.fromEntries(d.store.items(result.nightId).map((item) => [item.name, item.status]));
  assert.deepEqual(status, { alpha: "ready", beta: "ready", gamma: "needs_human", delta: "skipped" });
  assert.deepEqual(readied.sort(), ["PR_1", "PR_2"]);
  const entries = readRunLog(join(d.config.runsDir, `${result.nightId}.jsonl`));
  assert.ok(entries.some((e) => e.event === "watch.base_moved" && e.newCommits === 2));
  assert.ok(entries.some((e) => e.event === "heartbeat"));
  assert.equal(d.store.night(result.nightId).baseSha, "sha-new");
  const gitCalls = readEffects(dir).filter((e) => e.command === "git").map((e) => e.args.join(" "));
  assert.equal(gitCalls.find((call) => call.startsWith("fetch")), "fetch --prune origin", "preflight prunes stale tracking refs first");
  const report = readFileSync(d.config.reportPath, "utf8");
  assert.match(report.split("\n")[0], /^\*\*2 PRs ready · 1 need you · 0 broken · 2h 00m unattended\*\*$/);
  assert.match(report, /\[OK\]\(https:\/\/sonarcloud\.io\/summary\/new_code\?id=k&pullRequest=1\)/);
});

test("an aborted run stops and keeps its phase for the next start", async () => {
  const controller = new AbortController();
  const { deps: d } = deps({ behavior: { alpha: "pass", beta: "pass", gamma: "pass" } });
  d.clock.sleep = async () => controller.abort();
  const result = await runNight(d, { signal: controller.signal });
  assert.equal(result.phase, "watch");
  const again = await runNight({ ...d, clock: fakeClock("2026-12-20T06:30:00") });
  assert.equal(again.nightId, result.nightId);
  assert.equal(again.phase, "done");
});
