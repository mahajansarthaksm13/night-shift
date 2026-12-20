import { agent, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { runDurableWorkflow } from "../durable-workflow.mjs";
import { fetchPrune, git, tail } from "../git.mjs";
import { gitAuthEnv } from "../github.mjs";
import { redact } from "../run-log.mjs";
import { SECURITY_LABEL } from "../security-review.mjs";
import { gateUrl, pullRequestGate, sonarConfigured } from "../sonarcloud.mjs";

const AGENT = "gatekeeper";
const ITEM_ARGS = { name: "{{input.name}}", target: "{{input.target}}" };
const ITEM_SCHEMA = { name: "string", target: "string" };

const subjectOf = (item) => `${item.name}@${item.target}`;
/** Retries of one gate poll after a network failure, and the first wait; each wait doubles. */
export const GATE_POLL_RETRIES = 3;
export const GATE_RETRY_BASE_MS = 2_000;

/** Node's fetch rejects with `TypeError: fetch failed` when the request never got a response. */
const isFetchFailure = (error) => String(error?.message ?? "").toLowerCase().includes("fetch failed");

/** One gate poll, retried with backoff (2 s, 4 s, 8 s) while the network fails; other errors are not retried. */
async function fetchGate(ctx, item) {
  for (let retry = 0; retry <= GATE_POLL_RETRIES; retry += 1) {
    try {
      return await pullRequestGate(ctx.config.sonar, item.prNumber, ctx.fetch);
    } catch (error) {
      if (!isFetchFailure(error) || retry === GATE_POLL_RETRIES) throw error;
      const delayMs = GATE_RETRY_BASE_MS * 2 ** retry;
      ctx.log.write(AGENT, subjectOf(item), "gate.poll_retry", { pr: item.prNumber, retry: retry + 1, delayMs, error: tail(error.message, 200) });
      await ctx.clock.sleep(delayMs);
    }
  }
  throw new Error("unreachable");
}

function prBody(item) {
  return [
    `Night Shift upgraded \`${item.name}\` from ${item.current} to ${item.target} (${item.risk} change).`,
    "",
    item.attempts > 0 ? `The tests passed after ${item.attempts} code-fix attempt(s).` : "The tests passed without code changes.",
    "",
    item.detail.securityReview
      ? `The fix touches security-sensitive code (${item.detail.securityReview.summary}), so this PR stays a draft labelled "${SECURITY_LABEL}" until a person reviews it, even when the tests and the quality gate pass.`
      : "This PR stays a draft until the SonarQube Cloud quality gate for it is green."
  ].join("\n");
}

/** Labels a PR whose fix needs a security review. A failed label is logged; the PR stays a draft either way. */
async function labelForSecurityReview(ctx, item, number) {
  try {
    await ctx.github.addLabels(number, [SECURITY_LABEL]);
    ctx.log.write(AGENT, subjectOf(item), "pr.labelled", { pr: number, label: SECURITY_LABEL });
    return undefined;
  } catch (error) {
    const message = tail(redact(String(error.message), ctx.config.secrets ?? []), 300);
    ctx.log.write(AGENT, subjectOf(item), "pr.label_failed", { pr: number, label: SECURITY_LABEL, error: message });
    return message;
  }
}

async function pushBranch(ctx, { name, target }) {
  const item = ctx.store.item(ctx.nightId, name, target);
  // Drop tracking refs of branches deleted on the remote, or the lease below refuses with "stale info".
  const fetched = await fetchPrune(ctx);
  if (fetched.code !== 0) ctx.log.write(AGENT, subjectOf(item), "fetch.failed", { error: tail(fetched.stderr, 300) });
  const push = await git(ctx, ["push", "--force-with-lease", ctx.config.remote, `${item.branch}:${item.branch}`], {
    env: gitAuthEnv(ctx.config.github.token),
    timeoutMs: 300_000
  });
  if (push.code !== 0) throw new Error(`git push failed (${push.code}): ${tail(push.stderr, 500)}`);
  return { pushed: item.branch };
}

async function openDraftPullRequest(ctx, { name, target }) {
  const item = ctx.store.item(ctx.nightId, name, target);
  const existing = await ctx.github.findOpenPullRequest(item.branch);
  const pr =
    existing ??
    (await ctx.github.createDraftPullRequest({
      branch: item.branch,
      base: ctx.config.baseBranch,
      title: `chore(deps): bump ${name} from ${item.current} to ${target}`,
      body: prBody(item)
    }));
  const labelError = item.detail.securityReview ? await labelForSecurityReview(ctx, item, pr.number) : undefined;
  ctx.store.updateItem(ctx.nightId, name, target, {
    status: "awaiting_gate",
    prNumber: pr.number,
    prUrl: pr.html_url,
    gate: "PENDING",
    detail: { prNodeId: pr.node_id, prOpenedAt: ctx.clock.now().toISOString(), reusedPr: Boolean(existing), ...(labelError ? { labelError } : {}) }
  });
  ctx.log.write(AGENT, subjectOf(item), "pr.opened_as_draft", { pr: pr.number, url: pr.html_url, reused: Boolean(existing) });
  return { number: pr.number };
}

export function gatekeeperAgent(ctx) {
  return agent({
    id: "gatekeeper",
    name: "Gatekeeper",
    description: "Opens a draft PR for a passing upgrade and marks it ready only when the quality gate is green.",
    instructions: "Push the upgrade branch, open a draft PR, and mark it ready only when tests passed and the SonarQube Cloud gate is OK. Never ask a human.",
    model: ctx.model.id,
    tools: [
      tool({ name: "push_branch", description: "Push the upgrade branch.", inputSchema: ITEM_SCHEMA, execute: (input) => pushBranch(ctx, input) }),
      tool({ name: "open_draft_pr", description: "Open (or reuse) the draft PR.", inputSchema: ITEM_SCHEMA, execute: (input) => openDraftPullRequest(ctx, input) })
    ]
  });
}

const gateWorkflow = defineWorkflow({
  id: "gate",
  name: "Gatekeeper: push and open a draft PR",
  steps: [
    inputStep(),
    toolStep("push_branch", "push_branch", { arguments: ITEM_ARGS }),
    toolStep("open_draft_pr", "open_draft_pr", { arguments: ITEM_ARGS }),
    outputStep("final", { inputFrom: "nodes.open_draft_pr.content" })
  ]
}).workflow;

const FAILED_STEP = { push_branch: "pushing the branch", open_draft_pr: "opening the PR" };

/** The item's reason when the gate workflow failed: which step, and the tail of git's or GitHub's own error. */
export function gateFailureReason(ctx, outcome) {
  const what = FAILED_STEP[outcome.failedStep] ?? "pushing or opening the PR";
  const error = outcome.error ? tail(redact(String(outcome.error), ctx.config.secrets ?? []).trim(), 600) : `workflow ${outcome.status} with no error text`;
  return `tests passed, but ${what} failed: ${error}`;
}

/** Takes an item whose tests passed to a draft PR, or records why it cannot. */
export async function openGate(ctx, item) {
  if (!ctx.config.openPullRequests) {
    ctx.store.updateItem(ctx.nightId, item.name, item.target, {
      status: "local_only",
      reason: "OPEN_PULL_REQUESTS is off: the branch was committed locally and no PR was opened"
    });
    return ctx.store.item(ctx.nightId, item.name, item.target);
  }
  const gatekeeper = gatekeeperAgent(ctx);
  const outcome = await runDurableWorkflow({
    store: ctx.store,
    nightId: ctx.nightId,
    key: `${ctx.nightId}:gate:${subjectOf(item)}`,
    workflow: gateWorkflow,
    input: { name: item.name, target: item.target },
    tools: gatekeeper.tools,
    model: ctx.model,
    log: ctx.log,
    agent: AGENT
  });
  if (outcome.status !== "succeeded") {
    ctx.store.updateItem(ctx.nightId, item.name, item.target, { status: "error", reason: gateFailureReason(ctx, outcome) });
  }
  return ctx.store.item(ctx.nightId, item.name, item.target);
}

/** Tests and gate passed, but the fix touches security-sensitive code: the PR stays a draft for a person. */
function holdForSecurityReview(ctx, item) {
  const review = item.detail.securityReview;
  const label = item.detail.labelError ? `; adding the "${SECURITY_LABEL}" label failed: ${item.detail.labelError}` : ` labelled "${SECURITY_LABEL}"`;
  ctx.store.updateItem(ctx.nightId, item.name, item.target, {
    status: "security_review",
    gate: "OK",
    reason: `tests and the SonarQube gate passed, but the fix touches security-sensitive code: ${review.summary}. The PR stays a draft${label}`
  });
  ctx.log.write(AGENT, subjectOf(item), "pr.held_for_security_review", { pr: item.prNumber, findings: review.summary });
}

async function markReady(ctx, item) {
  const pr = await ctx.github.getPullRequest(item.prNumber);
  if (pr.draft) await ctx.github.markReadyForReview(pr.node_id);
  ctx.store.updateItem(ctx.nightId, item.name, item.target, { status: "ready", gate: "OK" });
  ctx.log.write(AGENT, subjectOf(item), "pr.ready_for_review", { pr: item.prNumber });
}

function settleUnresolved(ctx, item, gate) {
  const openedAt = Date.parse(item.detail.prOpenedAt);
  if (ctx.clock.now().getTime() - openedAt < ctx.config.gateTimeoutMs) return;
  ctx.store.updateItem(ctx.nightId, item.name, item.target, {
    status: "gate_timeout",
    gate: gate.status,
    reason: `no SonarQube Cloud result for PR #${item.prNumber} within ${ctx.config.gateTimeoutMs / 60_000} minutes; the PR stays a draft`
  });
}

async function pollOne(ctx, item) {
  const subject = subjectOf(item);
  const link = gateUrl(ctx.config.sonar, item.prNumber);
  if (!sonarConfigured(ctx.config.sonar)) {
    ctx.store.updateItem(ctx.nightId, item.name, item.target, {
      status: "gate_unknown",
      gate: "UNCONFIGURED",
      reason: "TARGET_SONAR_PROJECT_KEY or SONAR_TOKEN is not set, so the quality gate could not be checked; the PR stays a draft"
    });
    return;
  }
  let gate;
  try {
    gate = await fetchGate(ctx, item);
  } catch (error) {
    ctx.log.write(AGENT, subject, "gate.poll_failed", { pr: item.prNumber, error: tail(error.message, 300) });
    settleUnresolved(ctx, item, { status: "PENDING" });
    return;
  }
  ctx.store.updateItem(ctx.nightId, item.name, item.target, { gate: gate.status, detail: { gateUrl: link, gateConditions: gate.conditions } });
  ctx.log.write(AGENT, subject, "gate.polled", { pr: item.prNumber, gate: gate.status, url: link });
  if (gate.status === "OK" && item.detail.securityReview) holdForSecurityReview(ctx, item);
  else if (gate.status === "OK") await markReady(ctx, item);
  else if (gate.status === "ERROR") {
    const failed = gate.conditions.map((c) => `${c.metricKey} ${c.actualValue} (limit ${c.errorThreshold})`).join(", ");
    const details = failed ? ": " + failed : "";
    ctx.store.updateItem(ctx.nightId, item.name, item.target, {
      status: "gate_failed",
      reason: `quality gate failed${details}; the PR stays a draft`
    });
  } else settleUnresolved(ctx, item, gate);
}

/** Checks every PR still waiting for its gate. Safe to repeat: each check only reads, then records. */
export async function pollGates(ctx) {
  const waiting = ctx.store.items(ctx.nightId).filter((item) => item.status === "awaiting_gate");
  for (const item of waiting) {
    try {
      await pollOne(ctx, item);
    } catch (error) {
      ctx.log.write(AGENT, subjectOf(item), "gate.error", { error: tail(error.message, 300) });
    }
  }
  return waiting.length;
}
