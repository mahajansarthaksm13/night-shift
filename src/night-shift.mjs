import { pollGates, openGate } from "./agents/gatekeeper.mjs";
import { publishReport } from "./agents/reporter.mjs";
import { runScout } from "./agents/scout.mjs";
import { workdirProblem } from "./agents/tirion-fixer.mjs";
import { runUpgrade } from "./agents/upgrader.mjs";
import { nextMorning } from "./clock.mjs";
import { baseSha, fetchPrune, git, isClean, npm, returnToBase, tail } from "./git.mjs";
import { gitAuthEnv } from "./github.mjs";
import { RunLog } from "./run-log.mjs";

const AGENT = "night-shift";

function nightIdFor(date) {
  return `night-${date.toISOString().replaceAll(/[:.]/g, "-")}`;
}

function openOrCreateNight({ store, config, clock }) {
  const open = store.openNight();
  if (open) return { night: open, resumed: true };
  const now = clock.now();
  const night = store.createNight({
    id: nightIdFor(now),
    startedAt: now.toISOString(),
    deadline: nextMorning(now, config.morningTime).toISOString()
  });
  return { night, resumed: false };
}

function deadlinePassed(ctx) {
  return ctx.clock.now().getTime() >= Date.parse(ctx.store.night(ctx.nightId).deadline);
}

function setPhase(ctx, phase, extra = {}) {
  ctx.store.updateNight(ctx.nightId, { phase, ...extra });
  ctx.log.write(AGENT, "night", "phase.changed", { phase });
}

function fail(ctx, problems) {
  problems.forEach((message, index) => ctx.store.addNote(ctx.nightId, `preflight-${index}`, { agent: AGENT, kind: "preflight", message }));
  return { ok: false, problems };
}

async function installAndTestBase(ctx) {
  const install = await npm(ctx, ["ci"], { timeoutMs: ctx.config.testTimeoutMs });
  if (install.code !== 0) return `npm ci failed on ${ctx.config.baseBranch}: ${tail(install.stderr, 400)}`;
  const test = await npm(ctx, ["test"], { timeoutMs: ctx.config.testTimeoutMs });
  if (test.code !== 0) return `the tests already fail on ${ctx.config.baseBranch}, so no upgrade can be judged: ${tail(test.stdout + test.stderr, 400)}`;
  return undefined;
}

/** Checks the target once per night. A problem here is a report entry, never a question. */
async function preflight(ctx) {
  const where = workdirProblem(ctx.config.targetDir, ctx.config.projectRoot);
  if (where) return fail(ctx, [where]);
  if (!(await isClean(ctx))) return fail(ctx, ["the target checkout has uncommitted changes; the night shift will not touch it"]);
  const checkout = await git(ctx, ["checkout", ctx.config.baseBranch]);
  if (checkout.code !== 0) return fail(ctx, [`cannot check out ${ctx.config.baseBranch}: ${tail(checkout.stderr, 300)}`]);
  const fetched = await fetchPrune(ctx);
  if (fetched.code !== 0) ctx.log.write(AGENT, "git", "fetch.failed", { error: tail(fetched.stderr, 300) });
  ctx.store.updateNight(ctx.nightId, { baseSha: await baseSha(ctx) });
  const baseProblem = await installAndTestBase(ctx);
  if (baseProblem) return fail(ctx, [baseProblem]);
  return { ok: true, problems: [] };
}

async function fetchBase(ctx) {
  const env = ctx.config.github.token ? gitAuthEnv(ctx.config.github.token) : {};
  const fetched = await git(ctx, ["fetch", ctx.config.remote, ctx.config.baseBranch], { env, timeoutMs: 300_000 });
  if (fetched.code !== 0) ctx.log.write(AGENT, "git", "fetch.failed", { error: tail(fetched.stderr, 300) });
  return fetched.code === 0;
}

/** Upgrades and gates queued items until the queue is empty or the morning deadline passes. */
async function drainQueue(ctx, signal) {
  while (!signal?.aborted) {
    if (deadlinePassed(ctx)) return "deadline";
    const item = ctx.store.nextActive(ctx.nightId);
    if (!item) return "empty";
    if (item.status === "tests_passed") {
      await openGate(ctx, item);
      await pollGates(ctx);
    } else {
      await runUpgrade(ctx, item);
    }
  }
  return "stopped";
}

/** One watch-mode check: new commits on the base branch, then new releases through the Scout. */
async function watchCheck(ctx, key) {
  const before = ctx.store.night(ctx.nightId).baseSha;
  await fetchBase(ctx);
  const after = await baseSha(ctx);
  let newCommits = 0;
  if (after && after !== before) {
    const count = await git(ctx, ["rev-list", "--count", `${before}..${after}`]);
    newCommits = Number(count.stdout.trim()) || 0;
    await returnToBase(ctx);
    await git(ctx, ["merge", "--ff-only", after]);
    await npm(ctx, ["ci"], { timeoutMs: ctx.config.testTimeoutMs });
    ctx.store.updateNight(ctx.nightId, { baseSha: after });
    ctx.log.write(AGENT, "watch", "watch.base_moved", { from: before, to: after, newCommits });
  }
  const queuedBefore = ctx.store.items(ctx.nightId).length;
  await runScout(ctx, `watch-${key}`);
  const added = ctx.store.items(ctx.nightId).length - queuedBefore;
  ctx.log.write(AGENT, "watch", "watch.check", { key, newCommits, added });
  return { newCommits, added };
}

function nextWake(ctx, now) {
  const night = ctx.store.night(ctx.nightId);
  const candidates = [Date.parse(night.nextCheckAt), Date.parse(night.deadline)];
  if (ctx.store.items(ctx.nightId).some((item) => item.status === "awaiting_gate")) candidates.push(now + ctx.config.gatePollMs);
  return Math.min(...candidates);
}

/** Watch mode: every WATCH_INTERVAL check for new commits and releases, until the morning deadline. */
async function watch(ctx, signal) {
  if (!ctx.store.night(ctx.nightId).nextCheckAt) {
    ctx.store.updateNight(ctx.nightId, { nextCheckAt: new Date(ctx.clock.now().getTime() + ctx.config.watchIntervalMs).toISOString() });
  }
  while (!signal?.aborted) {
    await drainQueue(ctx, signal);
    if (deadlinePassed(ctx)) return;
    await pollGates(ctx);
    const now = ctx.clock.now().getTime();
    const { nextCheckAt } = ctx.store.night(ctx.nightId);
    if (now >= Date.parse(nextCheckAt)) {
      await ctx.store.step(ctx.nightId, `watch:${nextCheckAt}`, () => watchCheck(ctx, nextCheckAt));
      ctx.store.updateNight(ctx.nightId, { nextCheckAt: new Date(now + ctx.config.watchIntervalMs).toISOString() });
      continue;
    }
    const wake = nextWake(ctx, now);
    ctx.log.write(AGENT, "watch", "heartbeat", { sleepMs: wake - now, nextCheckAt });
    await ctx.clock.sleep(wake - now, signal);
  }
}

const PHASES = {
  async scout(ctx) {
    const { result } = await ctx.store.step(ctx.nightId, "preflight", () => preflight(ctx));
    ctx.log.write(AGENT, "preflight", "preflight.finished", { ok: result.ok, problems: result.problems });
    if (!result.ok) return "report";
    await runScout(ctx, "initial");
    return "upgrade";
  },
  async upgrade(ctx, signal) {
    const ended = await drainQueue(ctx, signal);
    return ended === "deadline" ? "report" : "watch";
  },
  async watch(ctx, signal) {
    await watch(ctx, signal);
    return "report";
  },
  async report(ctx) {
    await ctx.store.step(ctx.nightId, "report", () => publishReport(ctx));
    return "done";
  }
};

/**
 * Runs (or resumes) tonight's shift until the report is published or `signal` aborts. Every phase
 * and step is recorded in SQLite first, so a killed process starts again where it stopped.
 */
export async function runNight(deps, { signal } = {}) {
  const { night, resumed } = openOrCreateNight(deps);
  const log = new RunLog({ runsDir: deps.config.runsDir, nightId: night.id, secrets: deps.config.secrets, now: deps.clock.now, echo: deps.echo });
  const ctx = {
    ...deps,
    model: deps.model.provider,
    narrativeModel: deps.model.narrativeProvider,
    modelLive: deps.model.live,
    log,
    nightId: night.id
  };
  if (!resumed) log.write(AGENT, "night", "night.created", { deadline: night.deadline });
  log.write(AGENT, "night", "process.started", { resumed, phase: night.phase });

  let phase = ctx.store.night(night.id).phase;
  while (phase !== "done" && !signal?.aborted) {
    const next = await PHASES[phase](ctx, signal);
    if (signal?.aborted) break;
    setPhase(ctx, next, next === "done" ? { endedAt: ctx.clock.now().toISOString() } : {});
    phase = next;
  }
  if (signal?.aborted) log.write(AGENT, "night", "process.stopping", { phase });
  return { nightId: night.id, phase, reportStep: ctx.store.stepRecord(night.id, "report") };
}
