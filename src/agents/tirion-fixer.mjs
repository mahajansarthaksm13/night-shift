import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createShellSubagentProfile, FileSubagentSessionStore, LocalSandbox, SubagentSupervisor } from "@future-agi/omega-core";
import { git, tail } from "../git.mjs";

const AGENT = "upgrader";
const USD_MICROS = 1_000_000;
/** A fixed supervisor id, so a restarted process can sweep the sessions a killed one left running. */
export const TIRION_SUPERVISOR_ID = "night-shift-tirion-fixer";

export const FIXER_RULES = [
  "You are the code fixer of an unattended night shift. A dependency was upgraded and the test suite now fails.",
  "Change the repository's own source code so the tests pass with the new version, with the smallest change that works.",
  "Do not edit or delete tests, do not edit lockfiles, do not downgrade or pin the package, and do not add dependencies.",
  "If your change makes a nearby code comment untrue (one describing the old API, the old behaviour or the break you fixed),",
  "update that comment in the same edit so it describes the new code.",
  "Do not use the network. If the fix needs a new dependency, a product or security decision, or changes the tests'",
  "expectations, change nothing and say why in one paragraph. Never ask a question: nobody will answer.",
  "Start your final message with one sentence saying what you changed or why you changed nothing."
].join(" ");

/** `inner` is `outer` itself or a path inside it. */
function isWithin(outer, inner) {
  const rel = relative(resolve(outer), resolve(inner));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Tirion may only run in the fixture checkout: its own git root, outside the night-shift project
 * and neither the home folder nor any folder that contains it.
 */
export function workdirProblem(targetDir, projectRoot, home = homedir()) {
  if (!targetDir || !isAbsolute(targetDir)) return "TARGET_REPO_DIR must be an absolute path";
  if (isWithin(projectRoot, targetDir)) return "TARGET_REPO_DIR is inside the night-shift project; clone the fixture repo elsewhere";
  if (isWithin(targetDir, home)) return "TARGET_REPO_DIR is the home folder or contains it";
  if (!existsSync(join(targetDir, ".git"))) return "TARGET_REPO_DIR is not the root of a git checkout";
  return undefined;
}

/** The first number stored under `key` anywhere in `value`. */
export function findNumber(value, key) {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value[key] === "number") return value[key];
  for (const child of Object.values(value)) {
    const found = findNumber(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function parseResultJson(stdout) {
  const text = String(stdout ?? "").trim();
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
}

/** The headless command line: Build mode, workspace access, and any approval request fails the call. */
export function tirionArgs(config, lastMessageFile) {
  return [
    "-C", config.targetDir,
    "--prompt", "-",
    "--mode", "build",
    "--access", "workspace",
    "--shell-sandbox", config.tirion.shellSandbox,
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", String(Math.round(config.tirion.timeoutSeconds)),
    "--output-last-message", lastMessageFile,
    "--no-subagents",
    "--no-memory-auto-save",
    "--quiet",
    "--extra-instructions", FIXER_RULES
  ];
}

/**
 * Recipe 52's profile: how Omega launches Tirion. The task (the fix prompt) goes to stdin, which
 * `--prompt -` reads. `env` carries the per-call cost cap. The profile's time limit is Tirion's own
 * `--timeout` plus a minute, so Tirion normally stops itself and the supervisor's kill is the backstop.
 */
export function tirionProfile(config, lastMessageFile, budgetUsd) {
  return createShellSubagentProfile({
    id: "tirion-fixer",
    name: "Tirion code fixer",
    runtime: "code-agent",
    command: config.tirion.bin,
    args: tirionArgs(config, lastMessageFile),
    cwd: ".",
    env: { TIRION_SESSION_COST_CAP_USD: budgetUsd.toFixed(2) },
    timeoutMs: (config.tirion.timeoutSeconds + 60) * 1000,
    description: "Headless Tirion fixing one failing dependency upgrade in the fixture checkout."
  });
}

/**
 * Recipe 52's sandbox: rooted at the fixture checkout, so commands start there, and with
 * `inheritEnv: false`, so Tirion never sees GITHUB_TOKEN, SONAR_TOKEN or the Omega model key. Only
 * PATH, HOME, the temp variables and the names in TIRION_PASS_ENV (Tirion's own config folders and
 * provider key) reach it. Only the Tirion binary may run.
 */
export function fixtureSandbox(config) {
  return new LocalSandbox({
    mode: "local",
    root: config.targetDir,
    inheritEnv: false,
    secretEnv: [...config.tirion.passEnv],
    commandAllowlist: [...new Set([config.tirion.bin, basename(config.tirion.bin)])],
    maxOutputBytes: 2_000_000
  });
}

export const sessionStorePath = (config) => join(dirname(config.stateDb), "tirion-sessions.json");

/** The cost Tirion reports for the run, or for its session when the result omits it. */
async function costMicros(ctx, result) {
  const reported = findNumber(result, "estimated_usd_micros");
  if (reported !== undefined || !result?.session_id) return reported;
  const show = await ctx.exec.run(ctx.config.tirion.bin, ["-C", ctx.config.targetDir, "sessions", "show", result.session_id, "--json"], {
    cwd: ctx.config.targetDir,
    timeoutMs: 60_000
  });
  return findNumber(parseResultJson(show.stdout), "estimated_usd_micros");
}

/** How much this call may spend: the per-call cap, cut to what is left of the night's cap. */
export function callBudget(config, night) {
  const left = config.tirion.nightCapUsd - night.tirionSpentUsd;
  return Math.min(config.tirion.callCapUsd, left);
}

function capReached(ctx, night, attempt, item) {
  ctx.store.markTirionCapHit(ctx.nightId);
  ctx.store.addNote(ctx.nightId, "tirion-cost-cap", {
    agent: AGENT,
    kind: "cost_cap",
    message: `Tirion's night cost cap ($${ctx.config.tirion.nightCapUsd.toFixed(2)}) was reached after ${night.tirionCalls} call(s) ($${night.tirionSpentUsd.toFixed(2)} spent); no more code-fix attempts tonight.`
  });
  ctx.log.write(AGENT, `${item.name}@${item.target}`, "tirion.cap_reached", {
    attempt,
    spentUsd: night.tirionSpentUsd,
    capUsd: ctx.config.tirion.nightCapUsd
  });
  return { ran: false, skipped: "Tirion night cost cap reached" };
}

/** Runs one supervised Tirion session and waits for it: Recipe 52's start/wait. */
async function superviseTirion(ctx, item, attempt, prompt, budget, lastMessageFile) {
  const subject = `${item.name}@${item.target}`;
  const sandbox = (ctx.tirionSandbox ?? fixtureSandbox)(ctx.config);
  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(sessionStorePath(ctx.config)),
    supervisorId: TIRION_SUPERVISOR_ID
  });
  try {
    // A session a killed process left "running" is marked failed, so the store never shows a ghost.
    const swept = await supervisor.sweepStaleSessions("night-shift process restarted");
    if (swept.length > 0) ctx.log.write(AGENT, subject, "tirion.sessions_swept", { count: swept.length });
    const session = await supervisor.start({
      task: prompt,
      profile: tirionProfile(ctx.config, lastMessageFile, budget),
      sandbox,
      parent: { agentId: "upgrader", runId: ctx.nightId },
      metadata: { package: item.name, target: item.target, attempt }
    });
    ctx.log.write(AGENT, subject, "tirion.call.started", {
      attempt,
      cwd: ctx.config.targetDir,
      sessionCapUsd: Number(budget.toFixed(2)),
      supervisorSessionId: session.id
    });
    return await supervisor.wait(session.id);
  } finally {
    supervisor.dispose();
    sandbox.dispose?.();
  }
}

/**
 * One code-fix attempt by Tirion, run headlessly in the fixture checkout under Omega's subagent
 * supervisor. Every call is logged with its status, outcome and cost, and the cost is added to the
 * night's total before anything else runs.
 */
export async function runTirionFix(ctx, item, attempt, prompt) {
  const problem = workdirProblem(ctx.config.targetDir, ctx.config.projectRoot);
  if (problem) return { ran: false, skipped: `Tirion not started: ${problem}` };
  const night = ctx.store.night(ctx.nightId);
  const budget = callBudget(ctx.config, night);
  if (night.tirionCapHitAt || budget <= 0.01) return capReached(ctx, night, attempt, item);

  const scratch = mkdtempSync(join(tmpdir(), "night-shift-tirion-"));
  const lastMessageFile = join(scratch, "last-message.txt");
  try {
    const session = await superviseTirion(ctx, item, attempt, prompt, budget, lastMessageFile);
    const run = session.result ?? { exitCode: 1, stdout: "", stderr: session.error ?? "", timedOut: false, durationMs: 0 };
    const result = parseResultJson(run.stdout);
    const reported = await costMicros(ctx, result);
    // An unknown cost is charged as the whole call budget, the most Tirion was allowed to spend.
    const micros = reported ?? budget * USD_MICROS;
    ctx.store.addTirionSpend(ctx.nightId, micros);
    const changed = await git(ctx, ["status", "--porcelain"]);
    const summary = existsSync(lastMessageFile) ? readFileSync(lastMessageFile, "utf8") : "";
    const call = {
      attempt,
      supervisorSessionId: session.id,
      status: session.status,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      classification: result?.exit_classification ?? null,
      outcome: result?.outcome?.status ?? null,
      outcomeReason: result?.outcome?.reason ?? null,
      sessionId: result?.session_id ?? null,
      costUsd: micros / USD_MICROS,
      costKnown: reported !== undefined,
      durationMs: run.durationMs,
      filesChanged: changed.stdout.split("\n").filter(Boolean).length,
      error: result?.error ? tail(String(result.error), 500) : null
    };
    ctx.log.write(AGENT, `${item.name}@${item.target}`, "tirion.call.finished", call);
    return { ran: true, engine: "tirion", summary: summary.slice(0, 4000), ...call };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
