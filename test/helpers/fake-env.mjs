import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Omega's file stores encrypt with a key from ~/.omega unless OMEGA_STORE_KEY is set: the tests use
// a throwaway key, so they never touch the user's Omega home.
process.env.OMEGA_STORE_KEY ||= randomBytes(32).toString("base64");

/**
 * A scripted stand-in for git, npm and tirion in a target repository. Every call is appended to
 * `effects.jsonl` (with the branch it ran on), so a test can count what ran across processes.
 * `behavior[pkg]` decides `npm test` on that package's branch: "pass", "fail" or "hang".
 */
export function createFakeExec(dir, { outdated = {}, behavior = {}, tirion, dirty = () => false, baseSha = () => "sha-base", gitOverride } = {}) {
  const effectsFile = join(dir, "effects.jsonl");
  const stateFile = join(dir, "fake-git.json");
  const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { branch: "main" });
  const writeState = (state) => writeFileSync(stateFile, JSON.stringify(state));

  function gitResult(args) {
    const state = readState();
    // `checkout HEAD -- <file>` restores a file; only a branch checkout moves the branch.
    if (args[0] === "checkout" && !args.includes("--")) {
      state.branch = args[1] === "-B" ? args[2] : args[1];
      writeState(state);
    }
    if (args[0] === "rev-parse") return args.includes("HEAD") ? "sha-head" : baseSha();
    if (args[0] === "rev-list") return "2";
    if (args[0] === "status" && dirty()) return " M src/index.js";
    return "";
  }

  function packageOfBranch(branch) {
    return Object.keys(behavior).find((name) => branch.includes(`/${name}-`));
  }

  async function npmResult(args, branch) {
    if (args[0] === "outdated") return { code: 1, stdout: JSON.stringify(outdated), stderr: "" };
    if (args[0] !== "test") return { code: 0, stdout: "", stderr: "" };
    const mode = behavior[packageOfBranch(branch)] ?? "pass";
    if (mode === "hang") await new Promise(() => setInterval(() => {}, 1000));
    return mode === "pass" ? { code: 0, stdout: "tests pass", stderr: "" } : { code: 1, stdout: "", stderr: "AssertionError: expected 3000, got NaN" };
  }

  return {
    effectsFile,
    async run(command, args, options = {}) {
      const branch = readState().branch;
      const envKeys = options.env ? Object.keys(options.env).sort((a, b) => a.localeCompare(b)) : undefined;
      appendFileSync(effectsFile, `${JSON.stringify({ command, args, branch, input: options.input ? "yes" : undefined, envKeys })}\n`);
      if (command === "git") return gitOverride?.(args) ?? { code: 0, stdout: gitResult(args), stderr: "" };
      if (command === "npm") return npmResult(args, branch);
      if (tirion) return tirion(args, options);
      return { code: 127, stdout: "", stderr: `${command}: not found` };
    }
  };
}

export function readEffects(dir) {
  const file = join(dir, "effects.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** A clock that never waits: `sleep` moves time forward instead. */
export function fakeClock(startIso) {
  let now = Date.parse(startIso);
  return {
    now: () => new Date(now),
    sleep: async (ms) => {
      now += Math.max(0, ms);
    },
    advance(ms) {
      now += ms;
    }
  };
}

/** A target directory that passes the work-directory checks (it has a .git folder). */
export function makeTarget(dir) {
  const target = join(dir, "target");
  mkdirSync(join(target, ".git"), { recursive: true });
  return target;
}

export function testConfig(dir, overrides = {}) {
  return {
    projectRoot: join(dir, "project"),
    targetDir: makeTarget(dir),
    baseBranch: "main",
    remote: "origin",
    branchPrefix: "night-shift/",
    stateDb: join(dir, "state.sqlite"),
    runsDir: join(dir, "runs"),
    reportPath: join(dir, "MORNING_REPORT.md"),
    morningTime: { hour: 6, minute: 0 },
    watchIntervalMs: 30 * 60_000,
    gatePollMs: 5 * 60_000,
    gateTimeoutMs: 90 * 60_000,
    maxFixAttempts: 3,
    testTimeoutMs: 60_000,
    fixerEngine: "off",
    tirion: { bin: "tirion", passEnv: [], timeoutSeconds: 600, nightCapUsd: 5, callCapUsd: 1.5, shellSandbox: "required" },
    openPullRequests: false,
    github: { token: undefined, repo: undefined, apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", projectKey: undefined, token: undefined },
    secrets: [],
    ...overrides
  };
}

export const OUTDATED = {
  alpha: { current: "1.0.0", wanted: "1.0.0", latest: "1.0.1", type: "dependencies" },
  beta: { current: "1.2.0", wanted: "1.2.0", latest: "1.3.0", type: "dependencies" },
  gamma: { current: "2.0.0", wanted: "2.0.0", latest: "3.0.0", type: "dependencies" },
  delta: { current: "1.0.0", wanted: "1.0.0", latest: "2.0.0-beta.1", type: "devDependencies" }
};
