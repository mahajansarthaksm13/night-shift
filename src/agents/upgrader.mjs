import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agent, defineWorkflow, inputStep, outputStep, runAgent, tool, toolStep } from "@future-agi/omega-core";
import { runDurableWorkflow } from "../durable-workflow.mjs";
import { findingsSummary, reviewDiff } from "../security-review.mjs";
import { branchName, git, gitOk, headWords, isClean, npm, returnToBase, tail } from "../git.mjs";
import { dropGuardBackups, enforceFixRules, guardDir, snapshotProtected } from "./fix-guard.mjs";
import { fixerTools, readChangelog } from "./fixer-tools.mjs";
import { runTirionFix } from "./tirion-fixer.mjs";

const AGENT = "upgrader";
export const MAX_FIX_STEPS = 3;
/**
 * Tirion grades its own fix by running the tests inside its shell sandbox. When that check fails
 * there (outcome `incomplete`, reason `recovery_exhausted`), our own test run outside it is what counts.
 */
export const FIX_VERIFIED = "fixed (tests verified by Gatekeeper)";
const ITEM_ARGS = { name: "{{input.name}}", target: "{{input.target}}" };
const ITEM_SCHEMA = { name: "string", target: "string" };
const ATTEMPT_SCHEMA = { name: "string", target: "string", attempt: "integer" };

const FIXER_INSTRUCTIONS = [
  "You are the Upgrader's fixer on an unattended night shift. A dependency was upgraded and the test suite fails.",
  "Read the failing output, the changelog and the relevant source files, then change the repository's own code so the",
  "tests pass with the new version. Make the smallest change that works. Do not edit lockfiles, do not downgrade the",
  "package, and do not delete or skip tests. If your change makes a nearby code comment untrue, update that comment in",
  "the same edit. Never ask a question: if the fix is unclear, change nothing and explain why.",
  "Finish with a short summary of what you changed."
].join(" ");

/** The upgrade pipeline: every step is its own superstep, so every one is checkpointed. */
export function upgradeWorkflow() {
  const steps = [inputStep(), toolStep("prepare_branch", "prepare_branch", { arguments: ITEM_ARGS })];
  steps.push(toolStep("install", "install_package", { arguments: ITEM_ARGS }));
  steps.push(toolStep("test_0", "run_tests", { arguments: { ...ITEM_ARGS, attempt: 0 } }));
  for (let attempt = 1; attempt <= MAX_FIX_STEPS; attempt += 1) {
    steps.push(toolStep(`fix_${attempt}`, "attempt_fix", { arguments: { ...ITEM_ARGS, attempt } }));
    steps.push(toolStep(`test_${attempt}`, "run_tests", { arguments: { ...ITEM_ARGS, attempt } }));
  }
  steps.push(toolStep("settle", "settle_upgrade", { arguments: ITEM_ARGS }), outputStep("final", { inputFrom: "nodes.settle.content" }));
  return defineWorkflow({ id: "upgrade", name: "Upgrader: one package on its own branch", steps }).workflow;
}

function itemOf(ctx, name, target) {
  return ctx.store.item(ctx.nightId, name, target);
}

function record(ctx, item, fields) {
  return ctx.store.updateItem(ctx.nightId, item.name, item.target, fields);
}

/** Why a test or fix step has nothing to do, or undefined when it should run. */
function skipReason(ctx, item, attempt, kind) {
  const { detail } = item;
  if (detail.install?.ok === false) return "install failed";
  if (detail.rejected) return `fix ${detail.rejected.attempt} was rejected: the fixer edited tests or lockfiles`;
  if (detail.testsPassed) return "tests already pass";
  if (kind === "test" && attempt > 0 && !detail[`fix_${attempt}`]?.ran) return `fix ${attempt} did not run`;
  if (kind !== "fix") return undefined;
  if (attempt > ctx.config.maxFixAttempts) return `MAX_FIX_ATTEMPTS is ${ctx.config.maxFixAttempts}`;
  if (ctx.config.fixerEngine === "off") return "FIXER_ENGINE is off";
  if (ctx.config.fixerEngine === "omega" && !ctx.modelLive) return "no live model configured (OMEGA_MODEL_BASE_URL)";
  return undefined;
}

async function prepareBranch(ctx, { name, target }) {
  const item = itemOf(ctx, name, target);
  const branch = branchName(ctx.config.branchPrefix, name, target);
  await git(ctx, ["reset", "--hard"]);
  await gitOk(ctx, ["checkout", "-B", branch, ctx.config.baseBranch]);
  record(ctx, item, { status: "upgrading", branch });
  return { branch };
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

/** The specifier package.json gives `name` today ("4.3.0", "^4.3.0", ...), or undefined. */
export function currentSpecifier(targetDir, name) {
  const file = join(targetDir, "package.json");
  if (!existsSync(file)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    return DEPENDENCY_FIELDS.map((field) => manifest[field]?.[name]).find((spec) => typeof spec === "string");
  } catch {
    return undefined;
  }
}

/**
 * npm flags that keep the dependency's existing specifier style: an exact pin stays exact, a `~`
 * range stays `~`, a `^` range stays `^`. Anything else (tags, URLs) gets npm's default.
 */
export function specifierFlags(spec) {
  const value = String(spec ?? "").trim();
  if (/^=?v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) return ["--save-exact"];
  if (value.startsWith("~")) return ["--save-prefix=~"];
  if (value.startsWith("^")) return ["--save-prefix=^"];
  return [];
}

async function installPackage(ctx, { name, target }) {
  const item = itemOf(ctx, name, target);
  const specifier = currentSpecifier(ctx.config.targetDir, name);
  const flags = specifierFlags(specifier);
  // --ignore-scripts: the new version's install scripts never run on this machine.
  const result = await npm(ctx, ["install", `${name}@${target}`, ...flags, "--ignore-scripts"], { timeoutMs: ctx.config.testTimeoutMs });
  const install = {
    ok: result.code === 0,
    code: result.code,
    specifier: specifier ?? null,
    flags,
    output: tail(`${result.stdout}\n${result.stderr}`, 3000)
  };
  record(ctx, item, { detail: { install } });
  return { ok: install.ok, code: install.code };
}

async function runTests(ctx, { name, target, attempt }) {
  const item = itemOf(ctx, name, target);
  const skipped = skipReason(ctx, item, attempt, "test");
  if (skipped) return { skipped };
  const result = await npm(ctx, ["test"], { timeoutMs: ctx.config.testTimeoutMs });
  const passed = result.code === 0 && !result.timedOut;
  const outcome = { passed, code: result.code, timedOut: result.timedOut, output: tail(`${result.stdout}\n${result.stderr}`) };
  const detail = { [`test_${attempt}`]: outcome, testsPassed: passed };
  const fix = item.detail[`fix_${attempt}`];
  if (passed && fix?.ran) detail[`fix_${attempt}`] = { ...fix, verdict: FIX_VERIFIED };
  record(ctx, item, { detail });
  ctx.log.write(AGENT, `${name}@${target}`, passed ? "tests.passed" : "tests.failed", { attempt, code: result.code });
  if (passed && fix?.ran) {
    ctx.log.write(AGENT, `${name}@${target}`, "fix.verified", {
      attempt,
      engine: fix.engine ?? null,
      verdict: FIX_VERIFIED,
      fixerOutcome: fix.outcome ?? null,
      fixerOutcomeReason: fix.outcomeReason ?? null
    });
  }
  return { passed, code: result.code };
}

function fixPrompt(ctx, item, attempt) {
  const lastTest = item.detail[`test_${attempt - 1}`];
  const changelog = readChangelog(ctx.config.targetDir, item.name);
  return [
    `Package ${item.name} was upgraded from ${item.current} to ${item.target} (${item.risk} change).`,
    `This is fix attempt ${attempt} of ${ctx.config.maxFixAttempts}.`,
    "Failing test output (tail):",
    lastTest?.output ?? "(none recorded)",
    changelog.file ? `Changelog ${changelog.file} (start):\n${changelog.text.slice(0, 6000)}` : "The package ships no changelog file."
  ].join("\n\n");
}

/** The fixer that runs inside Omega: an Omega agent with file tools confined to the checkout. */
async function runOmegaFix(ctx, item, attempt, prompt) {
  const files = [];
  const fixer = agent({
    id: "upgrader-fixer",
    name: "Upgrader fixer",
    instructions: FIXER_INSTRUCTIONS,
    model: ctx.model.id,
    tools: fixerTools(ctx.config.targetDir, item.name, (path) => files.push(path))
  });
  try {
    const output = await runAgent(fixer, prompt, { providers: [ctx.model], maxTurns: 30 });
    return { ran: true, engine: "omega", summary: tail(String(output.content ?? ""), 2000), files };
  } catch (error) {
    return { ran: true, engine: "omega", summary: "", files, error: tail(error.message, 1000) };
  }
}

async function attemptFix(ctx, { name, target, attempt }) {
  const item = itemOf(ctx, name, target);
  const skipped = skipReason(ctx, item, attempt, "fix");
  if (skipped) {
    // Record why a needed fix did not run, so the report can say so.
    if (!item.detail.testsPassed && item.detail.install?.ok !== false) {
      record(ctx, item, { detail: { [`fix_${attempt}`]: { ran: false, skipped } } });
    }
    return { skipped };
  }
  const prompt = fixPrompt(ctx, item, attempt);
  // Taken once per attempt and kept with the item, so a step re-run after a kill compares with the same state.
  const guardKey = `guard_${attempt}`;
  let snapshot = item.detail[guardKey];
  if (!snapshot) {
    snapshot = await snapshotProtected(ctx, guardDir(ctx, item, attempt));
    record(ctx, item, { detail: { [guardKey]: snapshot } });
  }
  let fix =
    ctx.config.fixerEngine === "tirion" ? await runTirionFix(ctx, item, attempt, prompt) : await runOmegaFix(ctx, item, attempt, prompt);
  const fields = { detail: {} };
  if (fix.ran) {
    fields.attempts = attempt;
    const files = await enforceFixRules(ctx, snapshot);
    if (files.length > 0) {
      fix = { ...fix, rejected: true, rejectedFiles: files };
      fields.detail.rejected = { attempt, files };
      ctx.log.write(AGENT, `${name}@${target}`, "fix.rejected", { attempt, engine: fix.engine ?? ctx.config.fixerEngine, files, restored: true });
    }
  }
  fields.detail[`fix_${attempt}`] = fix;
  record(ctx, item, fields);
  ctx.log.write(AGENT, `${name}@${target}`, fix.ran ? "fix.attempted" : "fix.skipped", {
    attempt,
    engine: ctx.config.fixerEngine,
    skipped: fix.skipped ?? null,
    error: fix.error ?? null
  });
  return { ran: Boolean(fix.ran), skipped: fix.skipped ?? null };
}

function failureReason(item) {
  if (item.detail.install?.ok === false) return `npm install ${item.name}@${item.target} failed`;
  if (item.detail.rejected) return `fixer edited tests or lockfiles: ${item.detail.rejected.files.join(", ")}`;
  const fixes = item.attempts ?? 0;
  const skips = [1, 2, 3].map((n) => item.detail[`fix_${n}`]?.skipped).filter(Boolean);
  const why = fixes === 0 && skips.length > 0 ? ` (no fix attempted: ${skips[0]})` : "";
  const last = item.detail[`fix_${fixes}`]?.summary;
  const fixerSaid = last ? `; fixer said: ${headWords(last, 600)}` : "";
  return `tests still fail after ${fixes} fix attempt(s)${why}${fixerSaid}`;
}

const DIFF_LINES = 150;

/**
 * What the fix changed under src/, from the base branch to the committed upgrade. Read from the
 * commit, not the index, so a settle step re-run after a kill still finds it.
 */
async function sourceDiff(ctx) {
  const diff = await git(ctx, ["diff", "--no-color", "--unified=2", `${ctx.config.baseBranch}...HEAD`, "--", "src"]);
  if (diff.code !== 0 || !diff.stdout.trim()) return undefined;
  return diff.stdout.trimEnd();
}

function shortDiff(diff) {
  const lines = diff.split("\n");
  if (lines.length <= DIFF_LINES) return lines.join("\n");
  return [...lines.slice(0, DIFF_LINES), `… ${lines.length - DIFF_LINES} more diff lines on the branch`].join("\n");
}

/** Reads a changed file as the committed fix left it; the settle step runs on the upgrade branch. */
function readTargetFile(ctx, path) {
  const file = join(ctx.config.targetDir, path);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** The security review a fixer's whole src/ diff needs, or undefined when it touches nothing sensitive. */
function securityReviewOf(ctx, item, diff) {
  const findings = reviewDiff(diff, (path) => readTargetFile(ctx, path));
  if (findings.length === 0) return undefined;
  const summary = findingsSummary(findings);
  ctx.log.write(AGENT, `${item.name}@${item.target}`, "security.review_needed", { findings: summary });
  return { findings, summary };
}

async function settleUpgrade(ctx, { name, target }) {
  const item = itemOf(ctx, name, target);
  dropGuardBackups(ctx, item);
  if (item.detail.testsPassed) {
    await gitOk(ctx, ["add", "-A"]);
    if (!(await isClean(ctx))) {
      await gitOk(ctx, ["commit", "-m", `chore(deps): bump ${name} from ${item.current} to ${target}`]);
    }
    const commit = await gitOk(ctx, ["rev-parse", "HEAD"]);
    const fixed = [1, 2, 3].some((n) => item.detail[`fix_${n}`]?.verdict === FIX_VERIFIED);
    const fullDiff = fixed ? await sourceDiff(ctx) : undefined;
    const detail = { commit };
    if (fullDiff) {
      detail.srcDiff = shortDiff(fullDiff);
      const review = securityReviewOf(ctx, item, fullDiff);
      if (review) detail.securityReview = review;
    }
    await gitOk(ctx, ["checkout", ctx.config.baseBranch]);
    record(ctx, item, { status: "tests_passed", detail });
    return { status: "tests_passed" };
  }
  await returnToBase(ctx);
  await git(ctx, ["branch", "-D", item.branch]);
  const reason = failureReason(item);
  record(ctx, item, { status: "needs_human", reason });
  ctx.log.write(AGENT, `${name}@${target}`, "rolled_back", { reason });
  return { status: "needs_human", reason };
}

function upgraderTools(ctx) {
  return [
    tool({ name: "prepare_branch", description: "Create the package's upgrade branch from the base branch.", inputSchema: ITEM_SCHEMA, execute: (input) => prepareBranch(ctx, input) }),
    tool({ name: "install_package", description: "npm install the target version.", inputSchema: ITEM_SCHEMA, execute: (input) => installPackage(ctx, input) }),
    tool({ name: "run_tests", description: "Run the test suite.", inputSchema: ATTEMPT_SCHEMA, execute: (input) => runTests(ctx, input) }),
    tool({ name: "attempt_fix", description: "Let the fixer agent try to make the tests pass.", inputSchema: ATTEMPT_SCHEMA, execute: (input) => attemptFix(ctx, input) }),
    tool({ name: "settle_upgrade", description: "Commit a passing upgrade, or roll a failing one back.", inputSchema: ITEM_SCHEMA, execute: (input) => settleUpgrade(ctx, input) })
  ];
}

export function upgraderAgent(ctx) {
  return agent({
    id: "upgrader",
    name: "Upgrader",
    description: "Upgrades one package at a time on its own branch, with up to three code-fix attempts.",
    instructions: "Bump one package on its own branch, install, test, try up to three fixes, then commit or roll back. Never ask a human.",
    model: ctx.model.id,
    tools: upgraderTools(ctx)
  });
}

/** Upgrades one queued item; a restart resumes it from its last checkpointed step. */
export async function runUpgrade(ctx, item) {
  const upgrader = upgraderAgent(ctx);
  const outcome = await runDurableWorkflow({
    store: ctx.store,
    nightId: ctx.nightId,
    key: `${ctx.nightId}:upgrade:${item.name}@${item.target}`,
    workflow: upgradeWorkflow(),
    input: { name: item.name, target: item.target },
    tools: upgrader.tools,
    model: ctx.model,
    log: ctx.log,
    agent: AGENT
  });
  const after = ctx.store.item(ctx.nightId, item.name, item.target);
  if (outcome.status === "succeeded" && (after.status === "pending" || after.status === "upgrading")) {
    ctx.store.updateItem(ctx.nightId, item.name, item.target, { status: "error", reason: "upgrade workflow ended without a result" });
  }
  if (outcome.status !== "succeeded") {
    await returnToBase(ctx).catch(() => undefined);
    ctx.store.updateItem(ctx.nightId, item.name, item.target, {
      status: "error",
      reason: `upgrade workflow ${outcome.status}: ${outcome.error ?? "see run log"}`
    });
  }
  return ctx.store.item(ctx.nightId, item.name, item.target);
}
