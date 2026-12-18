import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agent, runAgent } from "@future-agi/omega-core";
import { tail } from "../git.mjs";
import { readRunLog, runLogPath } from "../run-log.mjs";
import { gateUrl } from "../sonarcloud.mjs";
import { formatDuration, verifyLog, verifySummaryLine } from "../verify-log.mjs";

const AGENT = "reporter";
const NEED_YOU = new Set(["needs_human", "gate_failed", "gate_timeout", "gate_unknown", "local_only", "awaiting_gate", "pending", "upgrading", "tests_passed"]);
const TIMELINE_EVENTS = new Set([
  "process.started",
  "process.stopping",
  "night.created",
  "preflight.finished",
  "queue.updated",
  "tests.passed",
  "tests.failed",
  "tirion.call.finished",
  "tirion.cap_reached",
  "fix.attempted",
  "rolled_back",
  "pr.opened_as_draft",
  "pr.ready_for_review",
  "watch.check",
  "watch.base_moved",
  "report.publishing"
]);
const TIMELINE_LIMIT = 150;

const STATUS_LABEL = {
  ready: "ready to merge",
  needs_human: "needs human",
  gate_failed: "quality gate failed",
  gate_timeout: "quality gate never reported",
  gate_unknown: "quality gate not configured",
  local_only: "committed locally, no PR",
  awaiting_gate: "waiting for quality gate",
  pending: "not reached by morning",
  upgrading: "interrupted mid-upgrade",
  tests_passed: "tests passed, PR not opened yet",
  skipped: "skipped by the Scout",
  error: "broken: the agent itself failed"
};

const cell = (value) => String(value ?? "").replaceAll("|", String.raw`\|`).replaceAll(/\s+/g, " ").trim();
const row = (values) => `| ${values.map(cell).join(" | ")} |`;
const change = (item) => `${item.current ?? "?"} → ${item.target} (${item.risk})`;
const prLink = (item) => (item.prUrl ? `[#${item.prNumber}](${item.prUrl})` : "");

function gateLink(config, item) {
  if (!item.prNumber || !config.sonar.projectKey) return item.gate ?? "";
  return `[${item.gate ?? "PENDING"}](${gateUrl(config.sonar, item.prNumber)})`;
}

export function headline(items, verify) {
  const ready = items.filter((item) => item.status === "ready").length;
  const needYou = items.filter((item) => NEED_YOU.has(item.status)).length;
  const broken = items.filter((item) => item.status === "error").length;
  return `${ready} PRs ready · ${needYou} need you · ${broken} broken · ${formatDuration(verify.durationMs)} unattended`;
}

function table(header, rows) {
  if (rows.length === 0) return ["_None._"];
  return [row(header), row(header.map(() => "---")), ...rows.map(row)];
}

function readySection(config, items) {
  const ready = items.filter((item) => item.status === "ready");
  return [
    "## PRs ready to merge",
    "",
    ...table(
      ["Package", "Change", "PR", "Fix attempts", "SonarQube gate"],
      ready.map((item) => [item.name, change(item), prLink(item), item.attempts, gateLink(config, item)])
    )
  ];
}

function needYouSection(config, items) {
  const waiting = items.filter((item) => NEED_YOU.has(item.status) || item.status === "error");
  return [
    "## Needs you",
    "",
    ...table(
      ["Package", "Change", "Status", "Why", "PR", "Gate"],
      waiting.map((item) => [item.name, change(item), STATUS_LABEL[item.status], tail(item.reason ?? "", 400), prLink(item), gateLink(config, item)])
    )
  ];
}

function skippedSection(items) {
  const skipped = items.filter((item) => item.status === "skipped");
  return [
    "## Skipped by the Scout",
    "",
    ...table(["Package", "Current", "Latest", "Why"], skipped.map((item) => [item.name, item.current ?? "—", item.target, item.reason]))
  ];
}

function gateSection(config, items) {
  const withPr = items.filter((item) => item.prNumber);
  return [
    "## Quality gate results",
    "",
    ...table(
      ["PR", "Package", "Gate", "Failed conditions"],
      withPr.map((item) => [
        prLink(item),
        item.name,
        gateLink(config, item),
        (item.detail.gateConditions ?? []).map((c) => `${c.metricKey}=${c.actualValue} (limit ${c.errorThreshold})`).join("; ") || "—"
      ])
    )
  ];
}

function notesSection(notes) {
  return ["## Ambiguous cases and notes", "", ...table(["When", "Agent", "Kind", "Note"], notes.map((n) => [n.ts, n.agent, n.kind, n.message]))];
}

function describe(entry) {
  const parts = [entry.step];
  for (const key of ["attempt", "pr", "gate", "reason", "costUsd", "outcome", "added", "changed"]) {
    if (entry[key] !== undefined && entry[key] !== null) parts.push(`${key}=${entry[key]}`);
  }
  return parts.join(" ");
}

function timelineSection(entries) {
  const picked = entries.filter((entry) => TIMELINE_EVENTS.has(entry.event) && !(entry.event === "queue.updated" && entry.added === 0));
  const shown = picked.length > TIMELINE_LIMIT ? [...picked.slice(0, 20), ...picked.slice(-(TIMELINE_LIMIT - 20))] : picked;
  const lines = shown.map((entry) => `- \`${entry.ts}\` **${entry.agent}** ${entry.event}: ${cell(describe(entry))}`);
  if (shown.length < picked.length) lines.splice(20, 0, `- … ${picked.length - shown.length} more entries in the run log …`);
  return ["## Timeline of the night", "", ...(lines.length ? lines : ["_No entries._"])];
}

function summarySection(night, items, config) {
  const counts = Object.entries(Object.groupBy(items, (item) => item.status)).map(([status, list]) => `${STATUS_LABEL[status] ?? status}: ${list.length}`);
  const capNote = night.tirionCapHitAt ? " (cap reached at " + night.tirionCapHitAt + ")" : "";
  return [
    "## Summary",
    "",
    `- Night \`${night.id}\`, started ${night.startedAt}, morning deadline ${night.deadline}.`,
    `- Upgrades considered: ${items.length} (${counts.join(", ") || "none"}).`,
    `- Code fixer: ${config.fixerEngine}; Tirion calls: ${night.tirionCalls}, spent $${night.tirionSpentUsd.toFixed(2)} of $${config.tirion.nightCapUsd.toFixed(2)}${capNote}.`
  ];
}

function verifySection(verify, logFile) {
  const marks = Object.entries(verify.checks)
    .map(([name, passed]) => name + " " + (passed ? "✔" : "✘"))
    .join(", ");
  return [
    "## Run log verification",
    "",
    `\`${logFile}\``,
    "",
    `- ${verifySummaryLine(verify)}`,
    `- Checks: ${marks} (minimum ${verify.minHours}h, longest allowed gap ${verify.maxGapMinutes}m).`
  ];
}

/** The whole report as Markdown; pure, so it is tested without a model or a disk. */
export function buildReport({ night, items, notes, entries, config, logFile, narrative }) {
  const verify = verifyLog(entries);
  const sections = [
    summarySection(night, items, config),
    readySection(config, items),
    needYouSection(config, items),
    skippedSection(items),
    gateSection(config, items),
    notesSection(notes),
    narrative ? ["## The Reporter's notes", "", narrative.trim()] : [],
    timelineSection(entries),
    verifySection(verify, logFile)
  ];
  const body = sections.filter((section) => section.length > 0).map((section) => section.join("\n"));
  return [`**${headline(items, verify)}**`, "", `# Night Shift morning report`, "", ...body.flatMap((text) => [text, ""])].join("\n");
}

async function narrate(ctx, items) {
  if (!ctx.modelLive) return undefined;
  const reporter = agent({
    id: "reporter",
    name: "Reporter",
    instructions:
      "You write the short opening notes of a morning report about overnight dependency upgrades. " +
      "In at most five bullet points, say what a maintainer should look at first and why. Use only the facts given. Never ask questions.",
    model: ctx.model.id,
    tools: []
  });
  const facts = items.map((item) => ({ name: item.name, change: change(item), status: item.status, reason: item.reason, pr: item.prUrl }));
  try {
    const output = await runAgent(reporter, JSON.stringify(facts), { providers: [ctx.model], maxTurns: 2 });
    return String(output.content ?? "");
  } catch (error) {
    ctx.log.write(AGENT, "narrative", "narrative.failed", { error: tail(error.message, 300) });
    return undefined;
  }
}

/** Writes MORNING_REPORT.md and a copy next to the night's run log. */
export async function publishReport(ctx) {
  const night = ctx.store.night(ctx.nightId);
  const items = ctx.store.items(ctx.nightId);
  ctx.log.write(AGENT, "report", "report.publishing", { items: items.length });
  const narrative = await narrate(ctx, items);
  const logFile = runLogPath(ctx.config.runsDir, ctx.nightId);
  const markdown = buildReport({
    night,
    items,
    notes: ctx.store.notes(ctx.nightId),
    entries: readRunLog(logFile),
    config: ctx.config,
    logFile,
    narrative
  });
  mkdirSync(dirname(ctx.config.reportPath), { recursive: true });
  writeFileSync(ctx.config.reportPath, markdown);
  const copy = join(ctx.config.runsDir, `${ctx.nightId}.MORNING_REPORT.md`);
  copyFileSync(ctx.config.reportPath, copy);
  ctx.log.write(AGENT, "report", "report.published", { path: ctx.config.reportPath, copy });
  return { path: ctx.config.reportPath, headline: markdown.split("\n")[0] };
}
