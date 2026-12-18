import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { git, tail } from "../git.mjs";

const AGENT = "upgrader";
const USD_MICROS = 1_000_000;

export const FIXER_RULES = [
  "You are the code fixer of an unattended night shift. A dependency was upgraded and the test suite now fails.",
  "Change the repository's own source code so the tests pass with the new version, with the smallest change that works.",
  "Do not edit or delete tests, do not edit lockfiles, do not downgrade or pin the package, and do not add dependencies.",
  "Do not use the network. If the fix needs a new dependency, a product or security decision, or changes the tests'",
  "expectations, change nothing and say why in one paragraph. Never ask a question: nobody will answer.",
  "End with a short summary of what you changed."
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

/**
 * One code-fix attempt by Tirion, run headlessly in the fixture checkout. Every call is logged with
 * its exit, outcome and cost, and the cost is added to the night's total before anything else runs.
 */
export async function runTirionFix(ctx, item, attempt, prompt) {
  const problem = workdirProblem(ctx.config.targetDir, ctx.config.projectRoot);
  if (problem) return { ran: false, skipped: `Tirion not started: ${problem}` };
  const night = ctx.store.night(ctx.nightId);
  const budget = callBudget(ctx.config, night);
  if (night.tirionCapHitAt || budget <= 0.01) return capReached(ctx, night, attempt, item);

  const scratch = mkdtempSync(join(tmpdir(), "night-shift-tirion-"));
  const lastMessageFile = join(scratch, "last-message.txt");
  const subject = `${item.name}@${item.target}`;
  const startedAt = Date.now();
  ctx.log.write(AGENT, subject, "tirion.call.started", { attempt, cwd: ctx.config.targetDir, sessionCapUsd: Number(budget.toFixed(2)) });
  try {
    const run = await ctx.exec.run(ctx.config.tirion.bin, tirionArgs(ctx.config, lastMessageFile), {
      cwd: ctx.config.targetDir,
      input: prompt,
      env: { TIRION_SESSION_COST_CAP_USD: budget.toFixed(2) },
      timeoutMs: (ctx.config.tirion.timeoutSeconds + 60) * 1000
    });
    const result = parseResultJson(run.stdout);
    const reported = await costMicros(ctx, result);
    // An unknown cost is charged as the whole call budget, the most Tirion was allowed to spend.
    const micros = reported ?? budget * USD_MICROS;
    ctx.store.addTirionSpend(ctx.nightId, micros);
    const changed = await git(ctx, ["status", "--porcelain"]);
    const summary = existsSync(lastMessageFile) ? readFileSync(lastMessageFile, "utf8") : "";
    const call = {
      attempt,
      exitCode: run.code,
      timedOut: run.timedOut,
      classification: result?.exit_classification ?? null,
      outcome: result?.outcome?.status ?? null,
      sessionId: result?.session_id ?? null,
      costUsd: micros / USD_MICROS,
      costKnown: reported !== undefined,
      durationMs: Date.now() - startedAt,
      filesChanged: changed.stdout.split("\n").filter(Boolean).length,
      error: result?.error ? tail(String(result.error), 500) : null
    };
    ctx.log.write(AGENT, subject, "tirion.call.finished", call);
    return { ran: true, engine: "tirion", summary: tail(summary, 2000), ...call };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
