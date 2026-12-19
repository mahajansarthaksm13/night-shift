import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { echoModel } from "@future-agi/omega-core";
import { openGate } from "../src/agents/gatekeeper.mjs";
import { createExec } from "../src/exec.mjs";
import { readRunLog, RunLog } from "../src/run-log.mjs";
import { StateStore } from "../src/store.mjs";
import { createFakeExec, fakeClock, readEffects, testConfig } from "./helpers/fake-env.mjs";

const roots = [];
const stores = [];
after(() => {
  stores.forEach((store) => store.close());
  roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
});

const TOKEN = "github_pat_secret";
const BRANCH = "night-shift/alpha-1.0.1";

function fakeGithub(overrides = {}) {
  return {
    findOpenPullRequest: async () => undefined,
    createDraftPullRequest: async () => ({ number: 7, html_url: "https://github.com/me/fixture/pull/7", node_id: "PR_7" }),
    ...overrides
  };
}

function setup({ exec, github = fakeGithub(), targetDir } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-push-"));
  roots.push(dir);
  const config = testConfig(dir, {
    openPullRequests: true,
    github: { token: TOKEN, repo: "me/fixture" },
    secrets: [TOKEN],
    ...(targetDir ? { targetDir: targetDir(dir) } : {})
  });
  const store = new StateStore(config.stateDb);
  stores.push(store);
  store.createNight({ id: "n1", startedAt: "2026-12-19T22:00:00.000Z", deadline: "2026-12-20T06:00:00.000Z" });
  store.enqueue("n1", [{ name: "alpha", target: "1.0.1", current: "1.0.0", risk: "patch", riskRank: 1 }]);
  store.updateItem("n1", "alpha", "1.0.1", { status: "tests_passed", branch: BRANCH });
  const log = new RunLog({ runsDir: config.runsDir, nightId: "n1", secrets: config.secrets });
  const ctx = {
    config,
    store,
    exec: exec ? exec(dir) : createFakeExec(dir),
    model: echoModel(),
    clock: fakeClock("2026-12-19T23:00:00Z"),
    github,
    log,
    nightId: "n1"
  };
  return { dir, ctx, store, log };
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Night Shift Test",
  GIT_AUTHOR_EMAIL: "night-shift@example.invalid",
  GIT_COMMITTER_NAME: "Night Shift Test",
  GIT_COMMITTER_EMAIL: "night-shift@example.invalid",
  GIT_TERMINAL_PROMPT: "0"
};
const gitIn = (cwd, ...args) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Why this machine cannot push to a local bare repository, or undefined. Git for Windows starts
 * sh.exe for local transports, which some OS sandboxes refuse ("NtCreateDirectoryObject").
 */
function localTransportProblem() {
  const probe = mkdtempSync(join(tmpdir(), "night-shift-git-probe-"));
  try {
    const bare = join(probe, "probe.git");
    mkdirSync(bare);
    gitIn(bare, "init", "--bare");
    const listed = spawnSync("git", ["ls-remote", bare], { cwd: probe, env: GIT_ENV, encoding: "utf8" });
    return listed.status === 0 ? undefined : `git cannot reach a local bare repository here: ${listed.stderr.trim().split("\n")[0]}`;
  } catch (error) {
    return `git is not usable here: ${error.message.split("\n")[0]}`;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

/** A clone whose upgrade branch was pushed, then deleted on the remote: its tracking ref is stale. */
function cloneWithStaleTrackingRef(dir) {
  const remote = join(dir, "remote.git");
  const clone = join(dir, "clone");
  mkdirSync(remote);
  mkdirSync(clone);
  gitIn(remote, "init", "--bare", "--initial-branch=main");
  gitIn(clone, "init", "--initial-branch=main");
  writeFileSync(join(clone, "a.txt"), "one\n");
  gitIn(clone, "add", "a.txt");
  gitIn(clone, "commit", "-m", "base");
  gitIn(clone, "remote", "add", "origin", remote);
  gitIn(clone, "push", "origin", "main");
  gitIn(clone, "checkout", "-b", BRANCH);
  writeFileSync(join(clone, "a.txt"), "two\n");
  gitIn(clone, "commit", "-am", "last night's upgrade");
  gitIn(clone, "push", "origin", BRANCH);
  // Someone deletes the branch on GitHub; the clone keeps refs/remotes/origin/<branch>.
  gitIn(remote, "branch", "-D", BRANCH);
  // Tonight's upgrade lands on the same branch name.
  writeFileSync(join(clone, "a.txt"), "three\n");
  gitIn(clone, "commit", "-am", "tonight's upgrade");
  gitIn(clone, "checkout", "main");
  return { remote, clone };
}

test("a branch deleted on the remote with a stale tracking ref left behind is pushed after a prune", { skip: localTransportProblem() }, async () => {
  let repos;
  const { ctx, store, log } = setup({
    exec: () => createExec({ env: GIT_ENV }),
    targetDir: (dir) => {
      repos = cloneWithStaleTrackingRef(dir);
      return repos.clone;
    }
  });
  const { remote, clone } = repos;
  assert.ok(gitIn(clone, "rev-parse", "--verify", `refs/remotes/origin/${BRANCH}`), "the stale tracking ref is there");

  // Without a prune, the lease refuses: this is the smoke run's failure.
  const refused = spawnSync("git", ["push", "--force-with-lease", "origin", `${BRANCH}:${BRANCH}`], { cwd: clone, env: GIT_ENV, encoding: "utf8" });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /stale info/);

  const item = await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  assert.equal(item.status, "awaiting_gate", item.reason);
  assert.equal(gitIn(remote, "rev-parse", `refs/heads/${BRANCH}`), gitIn(clone, "rev-parse", BRANCH), "the remote has tonight's commit");
  assert.ok(!readRunLog(log.path).some((entry) => entry.event === "fetch.failed"));
});

test("the Gatekeeper prunes remote-tracking refs right before each push", async () => {
  const { dir, ctx, store } = setup();
  await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  const gitCalls = readEffects(dir).filter((effect) => effect.command === "git").map((effect) => effect.args.slice(0, 3).join(" "));
  const push = gitCalls.findIndex((call) => call.startsWith("push"));
  assert.equal(gitCalls[push - 1], "fetch --prune origin");
});

test("a failed push stores git's own error tail in the reason, not a pointer to the log", async () => {
  const stderr = [
    "To github.com:me/night-shift-fixture.git",
    ` ! [rejected]        ${BRANCH} -> ${BRANCH} (stale info)`,
    "error: failed to push some refs to 'github.com:me/night-shift-fixture.git'"
  ].join("\n");
  const { ctx, store } = setup({
    exec: (dir) => createFakeExec(dir, { gitOverride: (args) => (args[0] === "push" ? { code: 1, stdout: "", stderr } : undefined) })
  });
  const item = await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  assert.equal(item.status, "error");
  assert.match(item.reason, /^tests passed, but pushing the branch failed: /);
  assert.match(item.reason, /\(stale info\)/);
  assert.match(item.reason, /error: failed to push some refs/);
  assert.doesNotMatch(item.reason, /see run log/);
});

test("a failed PR creation stores GitHub's error in the reason, with tokens redacted", async () => {
  const { ctx, store } = setup({
    github: fakeGithub({
      createDraftPullRequest: async () => {
        throw new Error(`GitHub POST /repos/me/fixture/pulls failed: 422 Validation Failed (token ${TOKEN})`);
      }
    })
  });
  const item = await openGate(ctx, store.item("n1", "alpha", "1.0.1"));
  assert.equal(item.status, "error");
  assert.match(item.reason, /^tests passed, but opening the PR failed: /);
  assert.match(item.reason, /422 Validation Failed/);
  assert.ok(!item.reason.includes(TOKEN));
  assert.match(item.reason, /\[redacted\]/);
});
