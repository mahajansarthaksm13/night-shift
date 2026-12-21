import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { readFileSync } from "node:fs";
import { GATE_POLL_RETRIES, openGate, pollGates } from "../src/agents/gatekeeper.mjs";
import {
  buildReport,
  fallbackNarrative,
  headline,
  narrativeProblems,
  nightCounts,
  PACKAGE_GROUPS,
  packageGroup,
  publishReport
} from "../src/agents/reporter.mjs";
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
  const labelled = [];
  const bodies = [];
  let number = 6;
  return {
    readied,
    labelled,
    bodies,
    addLabels: async (n, labels) => labelled.push([n, labels]),
    findOpenPullRequest: async () => undefined,
    createDraftPullRequest: async ({ branch, body }) => {
      bodies.push(body);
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

test("a security-sensitive fix stays a labelled draft even when tests and the gate pass", async () => {
  const { ctx, store, github, log } = setup({ 7: "OK", 8: "OK" });
  store.updateItem("n1", "alpha", "1.0.1", { detail: { securityReview: { summary: "sanitize (src/render.js:12)" } } });
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  await openGate(ctx, store.item("n1", "beta", "1.3.0"));
  assert.deepEqual(github.labelled, [[7, ["needs security review"]]], "only the sensitive PR is labelled");
  assert.match(github.bodies[0], /stays a draft labelled "needs security review" until a person reviews it/);

  await pollGates(ctx);
  const alpha = store.item("n1", "alpha", "1.0.1");
  assert.equal(alpha.status, "security_review");
  assert.equal(alpha.gate, "OK");
  assert.equal(
    alpha.reason,
    'tests and the SonarQube gate passed, but the fix touches security-sensitive code: sanitize (src/render.js:12). The PR stays a draft labelled "needs security review"'
  );
  assert.equal(store.item("n1", "beta", "1.3.0").status, "ready");
  assert.deepEqual(github.readied, ["PR_8"], "the held PR is never marked ready");
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "pr.held_for_security_review" && entry.pr === 7));
});

test("a label that cannot be added is said in the reason; the PR still stays a draft", async () => {
  const { ctx, store, github, log } = setup({ 7: "OK" });
  github.addLabels = async () => {
    throw new Error(`GitHub POST /repos/me/fixture/issues/7/labels failed: 403 Resource not accessible (${TOKEN})`);
  };
  store.updateItem("n1", "alpha", "1.0.1", { detail: { securityReview: { summary: "auth (src/login.js:3)" } } });
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  await pollGates(ctx);
  const alpha = store.item("n1", "alpha", "1.0.1");
  assert.equal(alpha.status, "security_review");
  assert.match(alpha.reason, /The PR stays a draft; adding the "needs security review" label failed: .*403 Resource not accessible/);
  assert.ok(!alpha.reason.includes(TOKEN));
  assert.deepEqual(github.readied, []);
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "pr.label_failed"));
});

function flakyFetch(failures, status = "OK") {
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    if (calls <= failures) throw new TypeError("fetch failed");
    return { status: 200, ok: true, json: async () => ({ projectStatus: { status, conditions: [] } }) };
  };
  return { fetch, calls: () => calls };
}

test("a gate poll that hits 'fetch failed' is retried with backoff before it gives up", async () => {
  const { ctx, store, clock, log } = setup({});
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  const flaky = flakyFetch(2);
  ctx.fetch = flaky.fetch;
  const before = clock.now().getTime();
  await pollGates(ctx);
  assert.equal(store.item("n1", "alpha", "1.0.1").status, "ready");
  assert.equal(flaky.calls(), 3);
  const retries = readRunLog(log.path).filter((entry) => entry.event === "gate.poll_retry");
  assert.deepEqual(retries.map((entry) => entry.delayMs), [2_000, 4_000]);
  assert.equal(clock.now().getTime() - before, 6_000, "the backoff waited 2 s, then 4 s");
  assert.ok(!readRunLog(log.path).some((entry) => entry.event === "gate.poll_failed"));

  await openGate(ctx, store.item("n1", "beta", "1.3.0"));
  const down = flakyFetch(Infinity);
  ctx.fetch = down.fetch;
  await pollGates(ctx);
  assert.equal(down.calls(), 1 + GATE_POLL_RETRIES);
  const failed = readRunLog(log.path).filter((entry) => entry.event === "gate.poll_failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /fetch failed/);
  assert.equal(store.item("n1", "beta", "1.3.0").status, "awaiting_gate");
});

test("other gate errors are not retried", async () => {
  const { ctx, store, log } = setup({});
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  let calls = 0;
  ctx.fetch = async () => {
    calls += 1;
    return { status: 401, ok: false, json: async () => ({}) };
  };
  await pollGates(ctx);
  assert.equal(calls, 1);
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "gate.poll_failed"));
});

test("with a live model, the Reporter's Omega agent opens the report with a narrative", async () => {
  const { ctx, store } = setup({});
  store.updateItem("n1", "alpha", "1.0.1", { status: "ready", prNumber: 7, prUrl: "https://github.com/me/fixture/pull/7", gate: "OK" });
  store.updateItem("n1", "gamma", "3.0.0", { status: "needs_human", reason: "tests still fail" });
  const model = scriptedModel({ id: "scripted-reporter", turns: ["Two upgrades are ready to merge. Look at gamma first: its tests still fail."] });
  Object.assign(ctx, { model, modelLive: true });
  const published = await publishReport(ctx);
  const report = readFileSync(published.path, "utf8");
  const lines = report.split("\n");
  assert.match(lines[0], /^\*\*1 PRs ready/);
  const shortAt = lines.indexOf("## In short");
  assert.ok(shortAt > 0 && shortAt < lines.findIndex((line) => line.startsWith("## ") && line !== "## In short"), "the narrative is the first section");
  assert.match(report, /Look at gamma first: its tests still fail\./);
  assert.equal(model.calls, 1);
  assert.equal(model.requests[0].maxOutputTokens, 200);
  assert.equal(model.requests[0].reasoningEffort, "low");
  const shown = JSON.stringify(model.requests[0].messages);
  assert.match(shown, /gamma/);
  assert.match(shown, /needs_human/);
});

test("an overlong, speculative narrative is replaced by a deterministic one-paragraph summary", async () => {
  const { ctx, store, log } = setup({});
  store.updateItem("n1", "alpha", "1.0.1", { status: "ready", prNumber: 7, prUrl: "https://github.com/me/fixture/pull/7", gate: "OK", detail: { testsPassed: true } });
  for (const name of ["beta", "gamma"]) {
    const target = name === "beta" ? "1.3.0" : "3.0.0";
    const branch = `night-shift/${name}-${target}`;
    store.updateItem("n1", name, target, {
      status: "error",
      reason: `tests passed, but pushing the branch failed: ! [rejected] ${branch} -> ${branch} (stale info)`
    });
  }
  const rambling = [
    "## Overnight summary",
    "",
    "- alpha is ready.",
    "- beta and gamma failed, probably because GitHub was having an outage or the token expired.",
    "",
    `${"This likely means the remote was reorganised overnight and more failures may follow. ".repeat(6)}`,
    "```",
    "git push --force",
    "```"
  ].join("\n");
  const stillLong = `alpha is ready. ${"beta and gamma failed with the same stale info error overnight. ".repeat(8)}`;
  const model = scriptedModel({ id: "rambling", turns: [rambling, stillLong] });
  Object.assign(ctx, { model, modelLive: true });
  const report = readFileSync((await publishReport(ctx)).path, "utf8");

  assert.equal(model.calls, 2, "one retry before the fallback");
  const retry = model.requests[1].messages.find((message) => message.role === "user").content;
  assert.match(retry, /Your previous reply broke these limits: \d+ words \(limit 80\); code block; \d+ sentences \(limit 4\); heading; list; more than one paragraph\./);
  assert.match(retry, /Rewrite it as one plain paragraph/);
  assert.equal(model.requests[1].maxOutputTokens, 200);

  const system = JSON.stringify(model.requests[0].messages);
  assert.match(system, /at most 4 sentences and at most 80 words/);
  assert.match(system, /quote it exactly/);
  assert.match(system, /Never guess/);
  const facts = JSON.parse(model.requests[0].messages.find((message) => message.role === "user").content);
  assert.deepEqual(
    facts.repeatedErrors.map(({ count, packages }) => ({ count, packages })),
    [{ count: 2, packages: ["beta", "gamma"] }],
    "the model is given the repeated error once, with its count"
  );

  const short = report.slice(report.indexOf("## In short\n\n") + 13, report.indexOf("\n\n## Summary"));
  assert.doesNotMatch(short, /probably|likely|outage|Overnight summary|git push --force/);
  assert.equal(
    short,
    "Overnight the Night Shift considered 3 upgrade(s): 1 upgraded cleanly and 2 broken. " +
      "SonarQube gates passed on 1 of 1 PRs. " +
      "2 packages (first beta) failed with " +
      "\"tests passed, but pushing the branch failed: ! [rejected] night-shift/beta-1.3.0 -> night-shift/beta-1.3.0 (stale info)\". " +
      "Details are in the sections below."
  );
  assert.deepEqual(narrativeProblems(short), []);
  const entries = readRunLog(log.path);
  assert.ok(entries.some((entry) => entry.event === "narrative.retry"));
  const rejected = entries.find((entry) => entry.event === "narrative.rejected");
  assert.ok(rejected.problems.some((problem) => /words \(limit 80\)/.test(problem)), "the retry was still too long");
  assert.ok(rejected.firstProblems.includes("heading") && rejected.firstProblems.includes("list") && rejected.firstProblems.includes("code block"));
});

test("a narrative that breaks the limits is used once its retry fits them", async () => {
  const { ctx, store, log } = setup({});
  store.updateItem("n1", "alpha", "1.0.1", { status: "ready", prNumber: 7, prUrl: "https://github.com/me/fixture/pull/7", gate: "OK" });
  const fixed = "alpha is ready to merge as PR #7.";
  const model = scriptedModel({ id: "retry", turns: ["One. Two. Three. Four. Five.", fixed] });
  Object.assign(ctx, { model, modelLive: true });
  const report = readFileSync((await publishReport(ctx)).path, "utf8");
  assert.match(report, /## In short\n\nalpha is ready to merge as PR #7\.\n/);
  assert.match(model.requests[1].messages.find((message) => message.role === "user").content, /5 sentences \(limit 4\)/);
  assert.ok(!readRunLog(log.path).some((entry) => entry.event === "narrative.rejected"));
});

test("the fallback summary counts clean, fixed and needs-you upgrades, Tirion's cost, gates and unattended time", () => {
  const verified = { fix_1: { ran: true, verdict: "fixed (tests verified by Gatekeeper)" }, testsPassed: true };
  const items = [
    ...Array.from({ length: 13 }, (_, index) => ({ name: `p${index}`, target: "2.0.0", status: "ready", prNumber: index + 1, gate: "OK", detail: { testsPassed: true } })),
    { name: "ajv", target: "8.20.0", status: "ready", prNumber: 20, gate: "OK", detail: verified },
    { name: "commander", target: "15.1.0", status: "ready", prNumber: 21, gate: "OK", detail: verified },
    { name: "marked", target: "18.4.2", status: "needs_human", reason: "tests still fail after 3 fix attempt(s)", detail: {} }
  ];
  const summary = fallbackNarrative(items, { tirionSpentUsd: 0.4567, durationMs: (7 * 60 + 26) * 60_000 });
  assert.equal(
    summary,
    "Overnight the Night Shift ran 7h 26m unattended over 16 upgrade(s): 13 upgraded cleanly, 2 ready after a Tirion fix and 1 needs a human. " +
      "Tirion's fixes cost $0.46 and SonarQube gates passed on 15 of 15 PRs. " +
      'marked failed with "tests still fail after 3 fix attempt(s)". Details are in the sections below.'
  );
  assert.deepEqual(narrativeProblems(summary), []);
});

test("the fallback puts every package in exactly one group, and calls a security hold a hold, not a failure", () => {
  const verified = { fix_1: { ran: true, verdict: "fixed (tests verified by Gatekeeper)" }, testsPassed: true };
  const items = [
    { name: "clean", target: "2.0.0", status: "ready", prNumber: 1, gate: "OK", detail: { testsPassed: true } },
    { name: "ajv", target: "8.20.0", status: "ready", prNumber: 2, gate: "OK", detail: verified },
    // Fixed by Tirion but held: counted once, as a security hold, not also as a fix that is ready.
    {
      name: "escape-html",
      target: "1.0.3",
      status: "security_review",
      prNumber: 3,
      gate: "OK",
      reason: "tests and the SonarQube gate passed, but the fix touches security-sensitive code",
      detail: { ...verified, securityReview: { summary: "escape (src/util.js:44)" } }
    },
    // A held fix whose gate also failed is still one security hold, not also a needs-human item.
    { name: "beta", target: "2.0.0", status: "gate_failed", prNumber: 4, gate: "ERROR", reason: "quality gate failed", detail: { securityReview: { summary: "sanitize (src/render.js:12)" } } },
    { name: "marked", target: "18.4.2", status: "needs_human", reason: "tests still fail after 3 fix attempt(s)", detail: {} },
    { name: "gamma", target: "3.0.0", status: "local_only", reason: "OPEN_PULL_REQUESTS is off", detail: { testsPassed: true } },
    { name: "eps", target: "2.0.0", status: "error", reason: "workflow failed", detail: {} },
    { name: "delta", target: "2.0.0-beta.1", status: "skipped", reason: "prerelease", detail: {} }
  ];
  assert.deepEqual(items.map(packageGroup), ["clean", "fixedAndReady", "securityHold", "securityHold", "needsHuman", "needsHuman", "broken", "skipped"]);
  const counts = nightCounts(items);
  assert.equal(PACKAGE_GROUPS.reduce((sum, group) => sum + counts[group], 0), counts.total, "the groups add up to the total");
  assert.equal(counts.tirionFixes, 2);

  const summary = fallbackNarrative(items, { tirionSpentUsd: 0.5, durationMs: 6 * 3_600_000 });
  assert.match(
    summary,
    /^Overnight the Night Shift ran 6h 00m unattended over 8 upgrade\(s\): 1 upgraded cleanly, 1 ready after a Tirion fix, 2 held for security review, 2 need a human, 1 broken and 1 skipped\. /
  );
  assert.match(summary, /2 packages \(first escape-html\) are held for security review\./);
  assert.doesNotMatch(summary, /escape-html failed|beta failed/, "a security hold is never called a failure");
  assert.deepEqual(narrativeProblems(summary), []);

  const one = fallbackNarrative(items.slice(0, 3), {});
  assert.equal(
    one,
    "Overnight the Night Shift considered 3 upgrade(s): 1 upgraded cleanly, 1 ready after a Tirion fix and 1 held for security review. " +
      "SonarQube gates passed on 3 of 3 PRs. escape-html is held for security review: escape (src/util.js:44). Details are in the sections below."
  );
});

test("the fallback's unattended time is the headline's, even when the narrative's own log lines come later", async () => {
  const { ctx, store } = setup({});
  const clock = fakeClock("2026-12-19T22:00:00Z");
  // Every log line is a minute after the one before, so lines written after the snapshot would show.
  ctx.log = new RunLog({
    runsDir: ctx.config.runsDir,
    nightId: "n1",
    now: () => {
      const at = clock.now();
      clock.advance(60_000);
      return at;
    }
  });
  ctx.log.write("night-shift", "night", "process.started");
  clock.advance(7 * 3_600_000);
  store.updateItem("n1", "alpha", "1.0.1", { status: "ready", prNumber: 7, gate: "OK" });
  Object.assign(ctx, { model: scriptedModel({ id: "down", turns: [new Error("no first byte within 120 s")] }), modelLive: true });
  const report = readFileSync((await publishReport(ctx)).path, "utf8");
  const headlineTime = /· (\d+h \d{2}m) unattended\*\*$/m.exec(report.split("\n")[0])[1];
  const narrativeTime = /ran (\d+h \d{2}m) unattended over/.exec(report)[1];
  assert.equal(headlineTime, "7h 01m");
  assert.equal(narrativeTime, headlineTime);
  assert.match(sectionOf(report, "Unattended proof"), /\| Span of the run log \| 7h 01m /);
});

test("narrative limits: sentences, words, headings, lists, code blocks and paragraphs", () => {
  assert.deepEqual(narrativeProblems("alpha is ready. beta failed with \"Error: x. y. z. w.\" once."), [], "full stops inside a quoted error do not count");
  assert.deepEqual(narrativeProblems("One. Two. Three. Four. Five."), ["5 sentences (limit 4)"]);
  assert.deepEqual(narrativeProblems("word ".repeat(81)), ["81 words (limit 80)"]);
  assert.deepEqual(narrativeProblems("First paragraph.\n\nSecond paragraph."), ["more than one paragraph"]);
  assert.deepEqual(narrativeProblems("1. one thing"), ["list"]);
  assert.deepEqual(narrativeProblems("   "), ["empty"]);
  const long = fallbackNarrative([{ name: "a", target: "2.0.0", status: "needs_human", reason: "word ".repeat(200) }]);
  assert.deepEqual(narrativeProblems(long), [], "the fallback always fits the limits");
  assert.equal(fallbackNarrative([]), "Overnight the Night Shift considered 0 upgrade(s). Details are in the sections below.");
});

const IN_SHORT_FALLBACK = "## In short\n\nOvernight the Night Shift considered 3 upgrade(s): 3 need a human. Details are in the sections below.\n";

for (const [kind, error] of [
  ["an error", new Error("provider down")],
  ["a first-byte timeout", Object.assign(new Error("Model stream stalled: no first byte within 120 s"), { code: "MODEL_STREAM_STALLED" })]
]) {
  test(`a narrative call that fails with ${kind} still opens the report with the fallback summary`, async () => {
    const { ctx, log } = setup({});
    const model = scriptedModel({ id: "down", turns: [error] });
    Object.assign(ctx, { model, modelLive: true });
    const report = readFileSync((await publishReport(ctx)).path, "utf8");
    assert.ok(report.includes(IN_SHORT_FALLBACK), report.slice(0, 400));
    assert.equal(model.calls, 1, "a failed call is not retried; the fallback is used at once");
    const entries = readRunLog(log.path);
    assert.ok(entries.some((entry) => entry.event === "narrative.failed" && entry.attempt === 1));
    const fallback = entries.find((entry) => entry.event === "narrative.fallback");
    assert.equal(fallback.reason, `model call failed: ${error.message}`);
    assert.equal(fallback.fallback, "deterministic summary");
  });
}

test("a retry call that fails also falls back, and the reason names both problems", async () => {
  const { ctx, log } = setup({});
  const model = scriptedModel({ id: "flaky", turns: ["One. Two. Three. Four. Five.", new Error("no first byte within 120 s")] });
  Object.assign(ctx, { model, modelLive: true });
  const report = readFileSync((await publishReport(ctx)).path, "utf8");
  assert.ok(report.includes(IN_SHORT_FALLBACK));
  assert.equal(model.calls, 2);
  const fallback = readRunLog(log.path).find((entry) => entry.event === "narrative.fallback");
  assert.equal(fallback.reason, "retry call failed: no first byte within 120 s; first reply broke the limits: 5 sentences (limit 4)");
});

test("the narrative uses its own provider (the longer first-byte limit) when there is one", async () => {
  const { ctx } = setup({});
  const narrativeModel = scriptedModel({ id: "gateway", turns: ["Three upgrades wait for their PRs."] });
  Object.assign(ctx, { model: echoModel("gateway"), narrativeModel, modelLive: true });
  const report = readFileSync((await publishReport(ctx)).path, "utf8");
  assert.equal(narrativeModel.calls, 1);
  assert.match(report, /## In short\n\nThree upgrades wait for their PRs\.\n/);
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

const SRC_DIFF = [
  "diff --git a/src/cli.js b/src/cli.js",
  "--- a/src/cli.js",
  "+++ b/src/cli.js",
  "@@ -16,3 +16,3 @@",
  "-    port: Number(program.port),",
  "+    port: Number(program.opts().port),"
].join("\n");
const MARKED_REASON =
  "tests still fail after 1 fix attempt(s); fixer said: I changed nothing, because restoring the XSS protection needs a sanitizer " +
  "dependency and a security decision. The `sanitize` option was removed in marked 8.";

const SECURITY_REASON =
  'tests and the SonarQube gate passed, but the fix touches security-sensitive code: escape (src/util.js:44). The PR stays a draft labelled "needs security review"';

function morningReport() {
  const items = [
    item({
      name: "alpha",
      status: "ready",
      prNumber: 7,
      prUrl: "https://github.com/me/fixture/pull/7",
      gate: "OK",
      attempts: 1,
      detail: { fix_1: { ran: true, engine: "tirion", costUsd: 0.3, durationMs: 51_000, verdict: "fixed (tests verified by Gatekeeper)" }, srcDiff: SRC_DIFF }
    }),
    item({ name: "zeta", status: "ready", prNumber: 9, prUrl: "https://github.com/me/fixture/pull/9", gate: "OK", risk: "patch" }),
    item({
      name: "beta",
      status: "gate_failed",
      branch: "night-shift/beta-2.0.0",
      prNumber: 8,
      prUrl: "https://github.com/me/fixture/pull/8",
      gate: "ERROR",
      reason: "quality gate failed: new_coverage 41 (limit 80); the PR stays a draft",
      detail: { securityReview: { summary: "sanitize (src/render.js:12)" } }
    }),
    item({
      name: "escape-html",
      target: "1.0.3",
      current: "1.0.2",
      risk: "patch",
      status: "security_review",
      prNumber: 10,
      prUrl: "https://github.com/me/fixture/pull/10",
      gate: "OK",
      attempts: 1,
      reason: SECURITY_REASON,
      detail: {
        fix_1: { ran: true, engine: "tirion", costUsd: 0.2, durationMs: 30_000, verdict: "fixed (tests verified by Gatekeeper)" },
        srcDiff: SRC_DIFF.replaceAll("cli.js", "util.js"),
        securityReview: { summary: "escape (src/util.js:44)" }
      }
    }),
    item({ name: "marked", target: "18.4.2", current: "4.3.0", status: "needs_human", branch: "night-shift/marked-18.4.2", attempts: 1, reason: MARKED_REASON }),
    item({ name: "gamma", status: "needs_human", reason: "tests | still fail" }),
    item({ name: "delta", status: "skipped", reason: "prerelease" }),
    item({ name: "eps", status: "error", reason: "workflow failed" })
  ];
  const at = (time) => `2026-12-19T${time}:00.000Z`;
  const entries = [
    { ts: at("15:30"), pid: 1, agent: "night-shift", step: "night", event: "process.started" },
    { ts: at("15:31"), pid: 1, agent: "scout", step: "write_queue", event: "queue.updated", added: 16 },
    { ts: at("15:40"), pid: 1, agent: "scout", step: "write_queue", event: "queue.updated", added: 0 },
    { ts: at("15:45"), pid: 1, agent: "upgrader", step: "alpha@2.0.0", event: "tirion.call.finished", costUsd: 0.3 },
    { ts: at("15:46"), pid: 1, agent: "upgrader", step: "alpha@2.0.0", event: "fix.verified", attempt: 1, engine: "tirion" },
    { ts: at("15:50"), pid: 1, agent: "gatekeeper", step: "alpha@2.0.0", event: "pr.opened_as_draft", pr: 7 },
    { ts: at("15:52"), pid: 1, agent: "gatekeeper", step: "zeta@2.0.0", event: "pr.opened_as_draft", pr: 9 },
    { ts: at("16:00"), pid: 1, agent: "upgrader", step: "marked@18.4.2", event: "rolled_back", reason: MARKED_REASON },
    { ts: at("16:05"), pid: 1, agent: "night-shift", step: "night", event: "phase.changed", phase: "watch" },
    { ts: at("18:00"), pid: 2, agent: "night-shift", step: "night", event: "process.started" },
    { ts: at("22:11"), pid: 2, agent: "reporter", step: "report", event: "report.publishing" }
  ];
  const config = { fixerEngine: "tirion", baseBranch: "main", maxFixAttempts: 3, tirion: { nightCapUsd: 5 }, sonar: SONAR, reportTimeZone: "Asia/Kolkata" };
  const night = { id: "n1", startedAt: at("15:30"), deadline: "2026-12-20T01:30:00.000Z", tirionCalls: 1, tirionSpentUsd: 0.3, tirionCapHitAt: null };
  const notes = [{ ts: at("16:10"), agent: "upgrader", kind: "cost_cap", message: "cap" }];
  return buildReport({ night, items, notes, entries, config, logFile: "runs/n1.jsonl" });
}

const sectionOf = (report, heading) => {
  const start = report.indexOf(`## ${heading}\n`);
  assert.ok(start >= 0, `missing section ${heading}`);
  const next = report.indexOf("\n## ", start + 3);
  return report.slice(start, next < 0 ? undefined : next);
};

test("the report opens with a one-line headline and shows every time in local time", () => {
  const report = morningReport();
  assert.equal(report.split("\n")[0], "**2 PRs ready · 4 need you (2 security review) · 1 broken · 6h 41m unattended**");
  assert.doesNotMatch(report, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, "no UTC ISO timestamps");
  assert.match(sectionOf(report, "Summary"), /started Sat, Dec 19, 9:00 PM IST, morning deadline Sun, Dec 20, 7:00 AM IST/);
  assert.match(sectionOf(report, "Ambiguous cases and notes"), /\| 9:40 PM IST \| upgrader \| cost_cap \| cap \|/);
  assert.equal(headline([], { durationMs: 0 }), "0 PRs ready · 0 need you · 0 broken · 0h 00m unattended");
});

test("ready PRs and their quality gates are one table", () => {
  const report = morningReport();
  assert.doesNotMatch(report, /## Quality gate results/);
  const ready = sectionOf(report, "PRs ready to merge");
  assert.match(ready, /\| alpha \| 1\.0\.0 → 2\.0\.0 \(major\) \| \[#7\]\(https:\/\/github\.com\/me\/fixture\/pull\/7\) \| fixed by Tirion \(attempt 1\) \| \[OK\]\(https:\/\/sonarcloud\.io\/summary\/new_code\?id=me_fixture&pullRequest=7\) \|/);
  assert.match(ready, /\| zeta \| .* \| upgraded cleanly \| \[OK\]/);
});

test("fixes Tirion made overnight show their src/ diff, cost, duration and verification", () => {
  const fixed = sectionOf(morningReport(), "Fixed overnight by Tirion");
  assert.match(fixed, /### alpha 1\.0\.0 → 2\.0\.0 \(major\)/);
  assert.match(fixed, /fixed by Tirion on attempt 1 of 3 · Tirion cost \$0\.30 · took 51 s · tests \+ SonarQube gate verified · PR \[#7\]/, "N of MAX_FIX_ATTEMPTS");
  assert.match(fixed, /### escape-html [\s\S]*attempt 1 of 3 · Tirion cost \$0\.20 · took 30 s · tests \+ SonarQube gate verified · \*\*needs security review\*\*: escape \(src\/util\.js:44\)/);
  assert.match(fixed, /\+1 −1 lines in src\/:/);
  assert.match(fixed, /~~~diff\n[\s\S]*\+ {4}port: Number\(program\.opts\(\)\.port\),\n~~~/);
  assert.doesNotMatch(fixed, /zeta/, "a clean upgrade is not a fix");
});

test("needs-you rows keep the whole reason from its start and suggest next steps", () => {
  const needYou = sectionOf(morningReport(), "Needs you");
  assert.match(needYou, /\| Package \| Change \| Status \| Why \| Suggested next steps \|/);
  const marked = needYou.split("\n").find((line) => line.startsWith("| marked "));
  assert.ok(marked.includes(MARKED_REASON.replaceAll("`", "`")), "the full reason, start to end");
  assert.match(marked, /1\. Make the decision the fixer named above/);
  assert.match(marked, /<br>2\. Reproduce: `git checkout -b night-shift\/marked-18\.4\.2 main && npm install marked@18\.4\.2 && npm test`/);
  const beta = needYou.split("\n").find((line) => line.startsWith("| beta "));
  assert.match(beta, /quality gate failed · PR \[#8\]\([^)]*\) · gate \[ERROR\]\(https:\/\/sonarcloud\.io\/summary\/new_code\?id=me_fixture&pullRequest=8\)/);
  assert.match(beta, /new_coverage 41 \(limit 80\)/);
  assert.match(beta, /1\. Open the gate link, fix the failed conditions on `night-shift\/beta-2\.0\.0`/);
  assert.match(needYou, /tests \\\| still fail/);
  assert.match(needYou, /\| eps \| .*broken: the agent itself failed.*Look up eps@2\.0\.0 in the run log/);
  assert.match(morningReport(), /## Skipped by the Scout[\s\S]*delta/);
});

test("a fix held for security review is under Needs you with its reason and next steps", () => {
  const needYou = sectionOf(morningReport(), "Needs you");
  const held = needYou.split("\n").find((line) => line.startsWith("| escape-html "));
  assert.match(held, /\| needs security review · PR \[#10\]\([^)]*\) · gate \[OK\]/);
  assert.ok(held.includes(SECURITY_REASON.replaceAll("|", String.raw`\|`)), "the full reason");
  assert.match(held, /1\. Review the src\/ diff under "Fixed overnight by Tirion" for escape-html: escape \(src\/util\.js:44\)\./);
  assert.match(held, /<br>2\. If it is safe, remove the "needs security review" label and mark PR #10 ready for review/);
  const beta = needYou.split("\n").find((line) => line.startsWith("| beta "));
  assert.match(beta, /Also: the fix touches security-sensitive code \(sanitize \(src\/render\.js:12\)\), so it needs a security review before merging\./);
  assert.doesNotMatch(sectionOf(morningReport(), "PRs ready to merge"), /escape-html/);
});

test("the timeline shows the key moments, with the full log folded away", () => {
  const timeline = sectionOf(morningReport(), "Timeline of the night");
  const [keyPart, fullPart] = timeline.split("<details>");
  const moments = keyPart.split("\n").filter((line) => line.startsWith("- **"));
  assert.deepEqual(moments, [
    "- **Sat, Dec 19, 9:00 PM IST**: Night shift started",
    "- **9:01 PM IST**: Scout queued 16 upgrade(s), safest first",
    "- **9:16 PM IST**: Tirion fixed alpha@2.0.0 (attempt 1); our tests pass",
    "- **9:20 PM IST**: First PR opened: alpha@2.0.0 (#7)",
    `- **9:30 PM IST**: marked@18.4.2 needs a human: tests still fail after 1 fix attempt(s); fixer said: I changed nothing, because restoring the XSS protection needs a sanitizer dependency…`,
    "- **9:35 PM IST**: Queue empty: watch mode, re-checking for new commits and releases",
    "- **11:30 PM IST**: Process restarted and resumed from its last saved step",
    "- **Sun, Dec 20, 3:41 AM IST**: Morning report published"
  ]);
  assert.match(fullPart, /^\n<summary>Full timeline \(10 entries\)<\/summary>\n\n/);
  assert.match(fullPart, /tirion\.call\.finished/);
  assert.equal(fullPart.match(/queue\.updated/g).length, 1, "a Scout pass that added nothing is left out");
  assert.match(fullPart, /<\/details>/);
});

test("the Unattended proof section reports span, largest gap, restarts and human inputs", () => {
  const proof = sectionOf(morningReport(), "Unattended proof");
  assert.match(proof, /\*\*FAIL\*\*, from `npm run verify-log` over `runs\/n1\.jsonl`/);
  assert.match(proof, /\| Span of the run log \| 6h 41m \(Sat, Dec 19, 9:00 PM IST → Sun, Dec 20, 3:41 AM IST\) \| ✔ at least 6h \|/);
  assert.match(proof, /\| Largest gap between entries \| 4h 11m \(after Sat, Dec 19, 11:30 PM IST\) \| ✘ at most 35m \|/);
  assert.match(proof, /\| Process restarts \| 1 \(each resumed from its last saved step\) \|/);
  assert.match(proof, /\| Human inputs \| 0 \| ✔ must be 0 \|/);
});
