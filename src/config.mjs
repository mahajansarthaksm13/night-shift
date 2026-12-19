import { resolve } from "node:path";

const MINUTE_MS = 60_000;
const FIXER_ENGINES = new Set(["tirion", "omega", "off"]);
const SHELL_SANDBOX_MODES = new Set(["required", "best-effort"]);

function readNumber(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
}

function readBoolean(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function readChoice(env, name, allowed, fallback) {
  const value = (env[name] || fallback).trim().toLowerCase();
  if (!allowed.has(value)) throw new Error(`${name} must be one of ${[...allowed].join(", ")}, got "${env[name]}"`);
  return value;
}

function readMorningTime(env) {
  const raw = env.MORNING_TIME ?? "07:00";
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) throw new Error(`MORNING_TIME must look like HH:MM, got "${raw}"`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error(`MORNING_TIME is not a valid time: "${raw}"`);
  return { hour, minute };
}

/** The time zone the morning report is written in: REPORT_TIME_ZONE, else this machine's zone. */
function readTimeZone(env) {
  const timeZone = env.REPORT_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`REPORT_TIME_ZONE must be an IANA time zone such as Asia/Kolkata, got "${timeZone}"`);
  }
  return timeZone;
}

function withoutTrailingSlashes(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

function readGithub(env) {
  const repo = env.TARGET_GITHUB_REPO || undefined;
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`TARGET_GITHUB_REPO must look like owner/name, got "${repo}"`);
  return {
    token: env.GITHUB_TOKEN || undefined,
    repo,
    apiUrl: withoutTrailingSlashes(env.GITHUB_API_URL || "https://api.github.com")
  };
}

/** Host variables Tirion needs to find its own settings and credentials; nothing else reaches it. */
const DEFAULT_TIRION_PASS_ENV = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATHEXT",
  "COMSPEC",
  "PROGRAMDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME"
];

function readList(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return raw.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function readTirion(env) {
  return {
    bin: env.TIRION_BIN || "tirion",
    passEnv: [...DEFAULT_TIRION_PASS_ENV, ...readList(env, "TIRION_PASS_ENV", [])],
    timeoutSeconds: readNumber(env, "TIRION_TIMEOUT_MINUTES", 10) * 60,
    nightCapUsd: readNumber(env, "TIRION_NIGHT_COST_CAP_USD", 5),
    callCapUsd: readNumber(env, "TIRION_CALL_COST_CAP_USD", 1.5),
    shellSandbox: readChoice(env, "TIRION_SHELL_SANDBOX", SHELL_SANDBOX_MODES, "required")
  };
}

/**
 * Reads the whole configuration from environment variables. Nothing here prints a value; tokens
 * are kept on the returned object only so the agents can send them, and `secrets` lists them for
 * the run log's redaction.
 */
export function loadConfig(env = process.env, cwd = process.cwd()) {
  const targetDir = env.TARGET_REPO_DIR ? resolve(cwd, env.TARGET_REPO_DIR) : undefined;
  const github = readGithub(env);
  const sonar = {
    hostUrl: withoutTrailingSlashes(env.SONAR_HOST_URL || "https://sonarcloud.io"),
    projectKey: env.TARGET_SONAR_PROJECT_KEY || undefined,
    token: env.SONAR_TOKEN || undefined
  };
  return {
    projectRoot: resolve(cwd),
    targetDir,
    baseBranch: env.TARGET_BASE_BRANCH || "main",
    remote: env.TARGET_REMOTE || "origin",
    branchPrefix: env.BRANCH_PREFIX || "night-shift/",
    stateDb: resolve(cwd, env.STATE_DB || "state/night-shift.sqlite"),
    runsDir: resolve(cwd, env.RUNS_DIR || "runs"),
    reportPath: resolve(cwd, env.REPORT_PATH || "MORNING_REPORT.md"),
    reportTimeZone: readTimeZone(env),
    reportLocale: env.REPORT_LOCALE || undefined,
    morningTime: readMorningTime(env),
    watchIntervalMs: readNumber(env, "WATCH_INTERVAL_MINUTES", 30) * MINUTE_MS,
    gatePollMs: readNumber(env, "GATE_POLL_MINUTES", 5) * MINUTE_MS,
    gateTimeoutMs: readNumber(env, "GATE_TIMEOUT_MINUTES", 90) * MINUTE_MS,
    maxFixAttempts: Math.min(readNumber(env, "MAX_FIX_ATTEMPTS", 3), 3),
    testTimeoutMs: readNumber(env, "TEST_TIMEOUT_MINUTES", 15) * MINUTE_MS,
    fixerEngine: readChoice(env, "FIXER_ENGINE", FIXER_ENGINES, "tirion"),
    tirion: readTirion(env),
    openPullRequests: readBoolean(env, "OPEN_PULL_REQUESTS", Boolean(github.token && github.repo)),
    github,
    sonar,
    secrets: [github.token, sonar.token, env.OMEGA_MODEL_API_KEY].filter(Boolean)
  };
}

/** Problems that stop a night before it starts. Everything else is reported, not fatal. */
export function configProblems(config) {
  const problems = [];
  if (!config.targetDir) problems.push("TARGET_REPO_DIR is not set");
  if (config.openPullRequests && !(config.github.token && config.github.repo)) {
    problems.push("OPEN_PULL_REQUESTS is on but GITHUB_TOKEN or TARGET_GITHUB_REPO is missing");
  }
  return problems;
}
