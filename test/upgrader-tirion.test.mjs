import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { echoModel, FileSubagentSessionStore } from "@future-agi/omega-core";
import {
  callBudget,
  findNumber,
  fixtureSandbox,
  parseResultJson,
  sessionStorePath,
  tirionArgs,
  tirionProfile,
  workdirProblem
} from "../src/agents/tirion-fixer.mjs";
import { FIXER_RULES } from "../src/agents/tirion-fixer.mjs";
import { currentSpecifier, FIX_VERIFIED, runUpgrade, specifierFlags } from "../src/agents/upgrader.mjs";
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

function setup({ behavior, tirion, config: overrides = {}, gitOverride }) {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-upgrade-"));
  roots.push(dir);
  const config = testConfig(dir, { fixerEngine: "tirion", ...overrides });
  const store = new StateStore(config.stateDb);
  stores.push(store);
  store.createNight({ id: "n1", startedAt: "2026-12-19T22:00:00.000Z", deadline: "2026-12-20T06:00:00.000Z" });
  store.enqueue("n1", [GAMMA]);
  const calls = [];
  const exec = createFakeExec(dir, { behavior, gitOverride });
  // A stand-in for Omega's LocalSandbox: the supervisor hands it the command it would spawn.
  const tirionSandbox = (sandboxConfig) => ({
    mode: "local",
    root: sandboxConfig.targetDir,
    run: async (command) => {
      const options = { cwd: resolve(sandboxConfig.targetDir, command.cwd), env: command.env, input: command.stdin, timeoutMs: command.timeoutMs };
      calls.push({ command: command.command, args: command.args, options });
      const reply = await tirion(command.args, options);
      return { exitCode: reply.code, stdout: reply.stdout, stderr: reply.stderr, timedOut: false };
    }
  });
  const log = new RunLog({ runsDir: config.runsDir, nightId: "n1" });
  const ctx = { config, store, exec, tirionSandbox, model: echoModel(), modelLive: false, clock: fakeClock("2026-12-19T22:00:00Z"), log, nightId: "n1" };
  return { dir, ctx, store, calls, log };
}

test("a failing upgrade is fixed by a supervised headless Tirion session, logged with its cost", async () => {
  const behavior = { gamma: "fail" };
  const { dir, ctx, store, calls, log } = setup({
    behavior,
    // As in a real night: the fix works, but Tirion's own in-sandbox test check failed, so it says incomplete.
    tirion: () => {
      behavior.gamma = "pass";
      const result = {
        exit_code: 1,
        exit_classification: "incomplete",
        outcome: { status: "incomplete", reason: "recovery_exhausted" },
        session_id: "s1",
        usage: { turn: { estimated_usd_micros: 420_000 } }
      };
      return { code: 1, stdout: JSON.stringify(result), stderr: "" };
    }
  });
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(item.status, "tests_passed");
  assert.equal(item.attempts, 1);
  assert.equal(store.night("n1").tirionSpentUsd, 0.42);

  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(command, "tirion");
  assert.equal(options.cwd, ctx.config.targetDir);
  assert.equal(options.timeoutMs, 660_000, "Tirion's own 10-minute --timeout, plus a minute before the supervisor kills it");
  assert.equal(args[args.indexOf("-C") + 1], ctx.config.targetDir);
  assert.equal(args[args.indexOf("--prompt-permission-mode") + 1], "fail-on-ask");
  assert.equal(args[args.indexOf("--access") + 1], "workspace");
  assert.equal(args[args.indexOf("--format") + 1], "result-json");
  assert.equal(args[args.indexOf("--timeout") + 1], "600");
  assert.ok(!args.includes("auto-approve-ask") && !args.includes("full") && !args.includes("off"));
  assert.equal(options.env.TIRION_SESSION_COST_CAP_USD, "1.50");
  assert.match(options.input, /gamma was upgraded from 2\.0\.0 to 3\.0\.0/);

  const entries = readRunLog(log.path);
  const started = entries.find((entry) => entry.event === "tirion.call.started");
  const finished = entries.find((entry) => entry.event === "tirion.call.finished");
  assert.equal(finished.costUsd, 0.42);
  assert.equal(finished.sessionId, "s1");
  assert.equal(finished.status, "failed", "the supervisor records Tirion's exit 1");
  assert.equal(finished.outcomeReason, "recovery_exhausted");
  assert.equal(finished.supervisorSessionId, started.supervisorSessionId);

  // Our own test run decides: the fix is recorded and logged as verified.
  assert.equal(item.detail.fix_1.verdict, FIX_VERIFIED);
  const verified = entries.find((entry) => entry.event === "fix.verified");
  assert.equal(verified.verdict, "fixed (tests verified by Gatekeeper)");
  assert.equal(verified.fixerOutcome, "incomplete");

  // The supervisor kept the session in its store.
  const sessions = await new FileSubagentSessionStore(sessionStorePath(ctx.config)).list();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].profileId, "tirion-fixer");
  assert.equal(sessions[0].id, started.supervisorSessionId);
  const tests = readEffects(dir).filter((effect) => effect.command === "npm" && effect.args[0] === "test");
  assert.equal(tests.length, 2, "test_0 failed, test_1 passed, test_2 and test_3 had nothing to do");
});

test("the night cost cap stops Tirion and becomes a report entry", async () => {
  const { ctx, store, calls, log } = setup({
    behavior: { gamma: "fail" },
    config: { tirion: { bin: "tirion", timeoutSeconds: 600, nightCapUsd: 0.5, callCapUsd: 1.5, shellSandbox: "required" } },
    // No cost in the result and no session: the call is charged its whole budget.
    tirion: (args) => {
      const said = `I changed nothing because the fix needs a sanitizer dependency. ${"Details follow here. ".repeat(60)}END-OF-MESSAGE`;
      writeFileSync(args[args.indexOf("--output-last-message") + 1], said);
      return { code: 1, stdout: "not json", stderr: "" };
    }
  });
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.TIRION_SESSION_COST_CAP_USD, "0.50");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /after 1 fix attempt/);
  // The fixer's message keeps its start, cut at the end on a word boundary.
  assert.match(item.reason, /fixer said: I changed nothing because the fix needs a sanitizer dependency\./);
  assert.doesNotMatch(item.reason, /END-OF-MESSAGE/);
  assert.match(item.reason, / (Details|follow|here)…$/, "cut after a whole word");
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

test("the Omega sandbox keeps the parent's secrets from Tirion and runs only the Tirion binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-sandbox-"));
  roots.push(dir);
  const config = testConfig(dir);
  config.tirion = { ...config.tirion, bin: process.execPath, passEnv: ["NS_TIRION_HOME"] };
  process.env.NS_TIRION_HOME = "visible";
  process.env.GITHUB_TOKEN_NS_TEST = "ghp_secret";
  const sandbox = fixtureSandbox(config);
  try {
    const script = "process.stdout.write(JSON.stringify({ home: process.env.NS_TIRION_HOME ?? null, token: process.env.GITHUB_TOKEN_NS_TEST ?? null, cap: process.env.TIRION_SESSION_COST_CAP_USD ?? null, cwd: process.cwd() }))";
    const seen = await sandbox.run({ command: process.execPath, args: ["-e", script], cwd: ".", env: { TIRION_SESSION_COST_CAP_USD: "1.50" }, timeoutMs: 20_000 });
    assert.equal(seen.exitCode, 0, seen.stderr);
    const env = JSON.parse(seen.stdout);
    assert.deepEqual([env.home, env.token, env.cap], ["visible", null, "1.50"]);
    assert.equal(resolve(env.cwd).toLowerCase(), resolve(config.targetDir).toLowerCase());
    await assert.rejects(async () => {
      const other = await sandbox.run({ command: "git", args: ["--version"], cwd: ".", timeoutMs: 20_000 });
      if (other.exitCode !== 0) throw new Error(other.stderr);
    });
  } finally {
    delete process.env.NS_TIRION_HOME;
    delete process.env.GITHUB_TOKEN_NS_TEST;
    sandbox.dispose?.();
  }
  const profile = tirionProfile(config, join(dir, "last.txt"), 0.8);
  assert.equal(profile.env.TIRION_SESSION_COST_CAP_USD, "0.80");
  assert.equal(profile.cwd, ".");
});

const fixingTirion = (behavior) => () => {
  behavior.gamma = "pass";
  const result = { exit_code: 0, exit_classification: "success", outcome: { status: "completed" }, usage: { turn: { estimated_usd_micros: 100_000 } } };
  return { code: 0, stdout: JSON.stringify(result), stderr: "" };
};
const installArgs = (dir) => readEffects(dir).find((effect) => effect.command === "npm" && effect.args[0] === "install").args;

test("an upgrade keeps the dependency's specifier style: exact pins stay exact", async () => {
  for (const [spec, flags] of [["2.0.0", ["--save-exact"]], ["^2.0.0", ["--save-prefix=^"]], ["~2.0.0", ["--save-prefix=~"]]]) {
    const behavior = { gamma: "pass" };
    const { dir, ctx, store } = setup({ behavior, tirion: fixingTirion(behavior) });
    writeFileSync(join(ctx.config.targetDir, "package.json"), JSON.stringify({ name: "t", devDependencies: { gamma: spec } }));
    const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
    assert.deepEqual(installArgs(dir), ["install", "gamma@3.0.0", ...flags, "--ignore-scripts"], spec);
    assert.deepEqual([item.detail.install.specifier, item.detail.install.flags], [spec, flags]);
  }
  assert.deepEqual(specifierFlags("=v1.2.3"), ["--save-exact"]);
  assert.deepEqual(specifierFlags("1.2.3-beta.1"), ["--save-exact"]);
  assert.deepEqual(specifierFlags("latest"), []);
  assert.deepEqual(specifierFlags(">=1 <2"), []);
  assert.deepEqual(specifierFlags(undefined), []);
  assert.equal(currentSpecifier(join(tmpdir(), "no-such-dir-ns"), "x"), undefined);
});

test("Tirion is told to update a nearby comment its change makes untrue", () => {
  assert.match(FIXER_RULES, /makes a nearby code comment untrue/);
  const args = tirionArgs({ targetDir: "/t", tirion: { shellSandbox: "required", timeoutSeconds: 600 } }, "/tmp/last.txt");
  assert.match(args[args.indexOf("--extra-instructions") + 1], /update that comment in the same edit/);
});

const RENDER_JS = [
  'import { marked } from "marked";',
  "",
  "/**",
  " * Renders user-written Markdown to HTML.",
  " * Restoring the protection is a security decision the night shift must leave to a human.",
  " */",
  "export function renderUserMarkdown(markdown) {",
  "  return marked.parse(markdown);",
  "}"
].join("\n");
const RENDER_DIFF = [
  "diff --git a/src/render.js b/src/render.js",
  "--- a/src/render.js",
  "+++ b/src/render.js",
  "@@ -7,3 +7,3 @@",
  " export function renderUserMarkdown(markdown) {",
  "-  return marked.parse(markdown, { headerIds: false });",
  "+  return marked.parse(markdown);",
  " }"
].join("\n");

test("a fix next to a 'human must decide' comment is marked for security review at settle", async () => {
  const behavior = { gamma: "fail" };
  const { ctx, store, log } = setup({
    behavior,
    tirion: fixingTirion(behavior),
    gitOverride: (args) => (args[0] === "diff" && !args.includes("--name-only") ? { code: 0, stdout: RENDER_DIFF, stderr: "" } : undefined)
  });
  mkdirSync(join(ctx.config.targetDir, "src"), { recursive: true });
  writeFileSync(join(ctx.config.targetDir, "src", "render.js"), RENDER_JS);
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(item.status, "tests_passed");
  assert.equal(item.detail.srcDiff, RENDER_DIFF);
  assert.equal(item.detail.securityReview.summary, "comment says a human must decide (src/render.js:3)");
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "security.review_needed"));
});

test("an ordinary fix needs no security review", async () => {
  const behavior = { gamma: "fail" };
  const diff = RENDER_DIFF.replaceAll("render.js", "cli.js");
  const { ctx, store } = setup({
    behavior,
    tirion: fixingTirion(behavior),
    gitOverride: (args) => (args[0] === "diff" && !args.includes("--name-only") ? { code: 0, stdout: diff, stderr: "" } : undefined)
  });
  mkdirSync(join(ctx.config.targetDir, "src"), { recursive: true });
  writeFileSync(join(ctx.config.targetDir, "src", "cli.js"), RENDER_JS.replace(/ \* Restoring.*\n/, ""));
  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(item.status, "tests_passed");
  assert.equal(item.detail.securityReview, undefined);
});

test("a fix that edits tests or a lockfile is undone, rejected, and the package needs a human", async () => {
  const behavior = { gamma: "fail" };
  let target;
  let fixed = false;
  const restoredFromHead = [];
  const write = (path, text) => {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), text);
  };
  const { dir, ctx, store, calls, log } = setup({
    behavior,
    // A fixer that makes the tests pass by weakening one and adding another, and hand-edits the lockfile.
    tirion: () => {
      fixed = true;
      behavior.gamma = "pass";
      write("src/cli.js", "fixed source\n");
      write("test/cli.test.js", "weakened test\n");
      write("test/new.test.js", "new test\n");
      write("package-lock.json", "hand-edited lockfile\n");
      return { code: 0, stdout: JSON.stringify({ exit_code: 0, outcome: { status: "completed" } }), stderr: "" };
    },
    gitOverride: (args) => {
      if (args[0] === "diff" && args.includes("--name-only")) {
        const changed = fixed ? ["package-lock.json", "package.json", "src/cli.js", "test/cli.test.js"] : ["package-lock.json", "package.json"];
        return { code: 0, stdout: `${changed.join("\0")}\0`, stderr: "" };
      }
      if (args[0] === "ls-files") return { code: 0, stdout: fixed ? "test/new.test.js\0" : "", stderr: "" };
      if (args[0] === "checkout" && args.includes("--")) {
        const path = args.at(-1);
        restoredFromHead.push(path);
        if (path === "test/new.test.js") return { code: 1, stdout: "", stderr: `error: pathspec '${path}' did not match any file(s) known to git` };
        write(path, "head content\n");
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    }
  });
  target = ctx.config.targetDir;
  write("package-lock.json", "lockfile after npm install\n");

  const item = await runUpgrade(ctx, store.item("n1", "gamma", "3.0.0"));
  assert.equal(calls.length, 1);
  assert.equal(item.status, "needs_human");
  assert.equal(item.reason, "fixer edited tests or lockfiles: package-lock.json, test/cli.test.js, test/new.test.js");
  assert.equal(item.detail.fix_1.rejected, true);
  assert.deepEqual(item.detail.fix_1.rejectedFiles, ["package-lock.json", "test/cli.test.js", "test/new.test.js"]);
  assert.equal(item.detail.fix_1.verdict, undefined, "a rejected fix is never verified");

  // Each protected file is back as it was before the fix; the fixer's source change is not touched by the guard.
  assert.equal(readFileSync(join(target, "package-lock.json"), "utf8"), "lockfile after npm install\n", "the install's lockfile, not HEAD's");
  assert.equal(readFileSync(join(target, "test/cli.test.js"), "utf8"), "head content\n");
  assert.equal(existsSync(join(target, "test/new.test.js")), false, "a test the fixer created is removed");
  assert.deepEqual(restoredFromHead.sort(), ["test/cli.test.js", "test/new.test.js"]);

  // The tests never ran on the rejected fix, and no more fixes were tried.
  assert.equal(readEffects(dir).filter((effect) => effect.command === "npm" && effect.args[0] === "test").length, 1);
  const rejected = readRunLog(log.path).find((entry) => entry.event === "fix.rejected");
  assert.deepEqual([rejected.attempt, rejected.files, rejected.restored], [1, ["package-lock.json", "test/cli.test.js", "test/new.test.js"], true]);
  assert.ok(readRunLog(log.path).some((entry) => entry.event === "rolled_back"));
  assert.equal(existsSync(join(dirname(ctx.config.stateDb), "fix-guard", "n1", "gamma@3.0.0")), false, "backups are dropped once the upgrade settles");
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
