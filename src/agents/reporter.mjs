import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agent, runAgent } from "@future-agi/omega-core";
import { headWords, tail } from "../git.mjs";
import { readRunLog, runLogPath } from "../run-log.mjs";
import { gateUrl } from "../sonarcloud.mjs";
import { createTimeFormat, formatSeconds } from "../time-format.mjs";
import { formatDuration, verifyLog } from "../verify-log.mjs";
import { SECURITY_LABEL } from "../security-review.mjs";
import { FIX_VERIFIED, MAX_FIX_STEPS } from "./upgrader.mjs";

const AGENT = "reporter";
const NEED_YOU = new Set(["security_review", "needs_human", "gate_failed", "gate_timeout", "gate_unknown", "local_only", "awaiting_gate", "pending", "upgrading", "tests_passed"]);
const TIMELINE_EVENTS = new Set([
  "process.started",
  "process.stopping",
  "night.created",
  "preflight.finished",
  "phase.changed",
  "queue.updated",
  "tests.passed",
  "tests.failed",
  "tirion.call.finished",
  "tirion.cap_reached",
  "fix.attempted",
  "fix.verified",
  "fix.rejected",
  "rolled_back",
  "pr.opened_as_draft",
  "pr.ready_for_review",
  "security.review_needed",
  "pr.labelled",
  "pr.held_for_security_review",
  "watch.check",
  "watch.base_moved",
  "report.publishing"
]);
const TIMELINE_LIMIT = 150;

const STATUS_LABEL = {
  ready: "ready to merge",
  security_review: "needs security review",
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
const fixerName = (engine) => (engine === "omega" ? "the Omega fixer" : "Tirion");

function gateLink(config, item) {
  if (!item.prNumber || !config.sonar.projectKey) return item.gate ?? "";
  return `[${item.gate ?? "PENDING"}](${gateUrl(config.sonar, item.prNumber)})`;
}

/** The fix attempts that ran for an item, in order. */
function fixesOf(item) {
  return [1, 2, 3].map((n) => item.detail?.[`fix_${n}`]).filter((fix) => fix?.ran);
}

/** The attempt whose fix our own test run verified, or undefined. */
function verifiedAttempt(item) {
  return [1, 2, 3].find((n) => item.detail?.[`fix_${n}`]?.verdict === FIX_VERIFIED);
}

/** Items whose fix touched security-sensitive code and was not merged-ready: each needs a person's review. */
const needsSecurityReview = (item) => Boolean(item.detail?.securityReview) && item.status !== "ready";

export function headline(items, verify) {
  const ready = items.filter((item) => item.status === "ready").length;
  const needYou = items.filter((item) => NEED_YOU.has(item.status)).length;
  const broken = items.filter((item) => item.status === "error").length;
  const security = items.filter(needsSecurityReview).length;
  const securityNote = security > 0 ? " (" + security + " security review)" : "";
  return `${ready} PRs ready · ${needYou} need you${securityNote} · ${broken} broken · ${formatDuration(verify.durationMs)} unattended`;
}

function table(header, rows) {
  if (rows.length === 0) return ["_None._"];
  return [row(header), row(header.map(() => "---")), ...rows.map(row)];
}

/** Times for people: the date only when it changes from the previous stamp, else the clock time. */
function stamper(fmt) {
  let lastDay;
  return (iso) => {
    const day = fmt.day(iso);
    const text = day === lastDay ? fmt.time(iso) : fmt.dateTime(iso);
    lastDay = day;
    return text;
  };
}

function howCell(item) {
  const attempt = verifiedAttempt(item);
  if (attempt === undefined) return "upgraded cleanly";
  const { engine } = item.detail[`fix_${attempt}`];
  return `fixed by ${fixerName(engine)} (attempt ${attempt})`;
}

/** PRs ready to merge, with each PR's SonarQube Cloud gate: the one table for both. */
function readySection(config, items) {
  const ready = items.filter((item) => item.status === "ready");
  return [
    "## PRs ready to merge",
    "",
    ...table(
      ["Package", "Change", "PR", "How", "SonarQube gate"],
      ready.map((item) => [item.name, change(item), prLink(item), howCell(item), gateLink(config, item)])
    )
  ];
}

/** "+3 −2 lines in src/" from a unified diff. */
export function diffStat(diff) {
  let added = 0;
  let removed = 0;
  for (const line of String(diff ?? "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return `+${added} −${removed} lines in src/`;
}

function fixedBlock(config, item) {
  const attempt = verifiedAttempt(item);
  const runs = fixesOf(item);
  const engine = item.detail[`fix_${attempt}`].engine;
  const cost = runs.reduce((sum, fix) => sum + (fix.costUsd ?? 0), 0);
  const took = runs.reduce((sum, fix) => sum + (fix.durationMs ?? 0), 0);
  const verifiedBy = {
    ready: "tests + SonarQube gate verified",
    security_review: `tests + SonarQube gate verified · **needs security review**: ${item.detail.securityReview?.summary ?? ""}`
  };
  const verified = verifiedBy[item.status] ?? `tests verified; SonarQube gate: ${STATUS_LABEL[item.status] ?? item.status}`;
  const facts = [
    `fixed by ${fixerName(engine)} on attempt ${attempt} of ${config.maxFixAttempts ?? MAX_FIX_STEPS}`,
    engine === "omega" ? undefined : `Tirion cost $${cost.toFixed(2)}`,
    `took ${formatSeconds(took)}`,
    verified,
    item.prUrl ? `PR ${prLink(item)}, gate ${gateLink(config, item)}` : undefined
  ].filter(Boolean);
  const diff = String(item.detail.srcDiff ?? "").trim();
  const body = diff
    ? [`${diffStat(diff)}:`, "", "~~~diff", diff, "~~~"]
    : ["_No change under src/ was recorded for this fix._"];
  return [`### ${item.name} ${change(item)}`, "", `- ${facts.join(" · ")}`, "", ...body, ""];
}

function fixedSection(config, items) {
  const fixed = items.filter((item) => verifiedAttempt(item) !== undefined);
  if (fixed.length === 0) return ["## Fixed overnight by Tirion", "", "_None: no upgrade needed a code fix that held._"];
  return ["## Fixed overnight by Tirion", "", ...fixed.flatMap((item) => fixedBlock(config, item))].slice(0, -1);
}

function reproduce(config, item) {
  const branch = item.branch ?? `night-shift/${item.name}`;
  return `Reproduce: \`git checkout -b ${branch} ${config.baseBranch ?? "main"} && npm install ${item.name}@${item.target} && npm test\`.`;
}

function needsHumanSteps(config, item) {
  const reason = item.reason ?? "";
  if (reason.startsWith("npm install ")) {
    return [`Read the install error in the run log; a peer dependency may need upgrading together with ${item.name}.`, reproduce(config, item)];
  }
  if (/cost cap/i.test(reason)) {
    return ["Raise TIRION_NIGHT_COST_CAP_USD so tonight's run tries again, or fix it by hand.", reproduce(config, item)];
  }
  if (/dependenc|security|decision/i.test(reason)) {
    return ["Make the decision the fixer named above (it would not make it unattended), then apply the fix by hand.", reproduce(config, item)];
  }
  return [`Read the failing test output in the run log and fix the code by hand, or pin ${item.name} below ${item.target} for now.`, reproduce(config, item)];
}

const NEXT_STEPS = {
  security_review: (config, item) => [
    `Review the src/ diff under "Fixed overnight by Tirion" for ${item.name}: ${item.detail?.securityReview?.summary ?? "security-sensitive code"}.`,
    `If it is safe, remove the "${SECURITY_LABEL}" label and mark PR #${item.prNumber} ready for review; if not, close it and fix by hand.`
  ],
  needs_human: needsHumanSteps,
  gate_failed: (config, item) => [
    `Open the gate link, fix the failed conditions on \`${item.branch}\` and push; the gate re-runs.`,
    `Mark PR #${item.prNumber} ready for review once the gate is green.`
  ],
  gate_timeout: (config, item) => [
    `Check the SonarQube Cloud workflow run on PR #${item.prNumber}; re-run it if it never started.`,
    "Mark the PR ready for review once the gate is green."
  ],
  gate_unknown: (config, item) => [
    "Set TARGET_SONAR_PROJECT_KEY and SONAR_TOKEN in .env so the Gatekeeper checks gates.",
    `Check PR #${item.prNumber}'s gate by hand before merging.`
  ],
  awaiting_gate: (config, item) => [`The gate was still running at report time: open the gate link and mark PR #${item.prNumber} ready if it is green.`],
  local_only: (config, item) => [
    `Push \`${item.branch}\` and open a PR, or set GITHUB_TOKEN and TARGET_GITHUB_REPO so the Gatekeeper does it.`
  ],
  error: (config, item) => [`Look up ${item.name}@${item.target} in the run log for the agent's error.`, "Run `npm start` again: the night resumes this step."]
};
const UNFINISHED = () => ["Not finished by morning: run `npm start` tonight and the queue resumes where it stopped."];

export function nextSteps(config, item) {
  const steps = NEXT_STEPS[item.status] ?? (NEED_YOU.has(item.status) ? UNFINISHED : () => []);
  return steps(config, item);
}

function statusCell(config, item) {
  const parts = [STATUS_LABEL[item.status] ?? item.status];
  if (item.prUrl) parts.push(`PR ${prLink(item)}`);
  if (item.prNumber && item.gate) parts.push(`gate ${gateLink(config, item)}`);
  return parts.join(" · ");
}

function whyCell(item) {
  const reason = item.reason ?? "";
  if (item.status === "security_review" || !needsSecurityReview(item)) return reason;
  return `${reason} Also: the fix touches security-sensitive code (${item.detail.securityReview.summary}), so it needs a security review before merging.`;
}

function needYouSection(config, items) {
  const waiting = items.filter((item) => NEED_YOU.has(item.status) || item.status === "error");
  return [
    "## Needs you",
    "",
    ...table(
      ["Package", "Change", "Status", "Why", "Suggested next steps"],
      waiting.map((item) => [
        item.name,
        change(item),
        statusCell(config, item),
        whyCell(item),
        nextSteps(config, item).map((step, index) => `${index + 1}. ${step}`).join("<br>")
      ])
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

function notesSection(notes, fmt) {
  return [
    "## Ambiguous cases and notes",
    "",
    ...table(["When", "Agent", "Kind", "Note"], notes.map((n) => [fmt.time(n.ts), n.agent, n.kind, n.message]))
  ];
}

function describe(entry) {
  const parts = [entry.step];
  for (const key of ["attempt", "pr", "gate", "phase", "reason", "costUsd", "outcome", "verdict", "added", "changed"]) {
    if (entry[key] !== undefined && entry[key] !== null) parts.push(`${key}=${entry[key]}`);
  }
  return parts.join(" ");
}

/** What a person would call a key moment of the night, or undefined. `seen` remembers the firsts. */
function keyMoment(entry, seen) {
  const once = (key, text) => {
    if (seen.has(key)) return undefined;
    seen.add(key);
    return text;
  };
  switch (entry.event) {
    case "process.started":
      return once("start", "Night shift started") ?? "Process restarted and resumed from its last saved step";
    case "queue.updated":
      if (!entry.added || entry.added <= 0) return undefined;
      return once("queue", `Scout queued ${entry.added} upgrade(s), safest first`) ?? `Scout found ${entry.added} new release(s)`;
    case "pr.opened_as_draft":
      return once("pr", `First PR opened: ${entry.step} (#${entry.pr})`);
    case "fix.verified":
      return `${fixerName(entry.engine)} fixed ${entry.step} (attempt ${entry.attempt}); our tests pass`;
    case "rolled_back":
      return `${entry.step} needs a human: ${headWords(entry.reason, 140)}`;
    case "fix.rejected":
      return `${entry.step}: fix ${entry.attempt} rejected and undone, it edited ${(entry.files ?? []).join(", ")}`;
    case "pr.held_for_security_review":
      return `${entry.step} held as a draft for security review (#${entry.pr})`;
    case "tirion.cap_reached":
      return once("cap", "Tirion's night cost cap reached; no more fix attempts");
    case "phase.changed":
      return entry.phase === "watch" ? once("watch", "Queue empty: watch mode, re-checking for new commits and releases") : undefined;
    case "report.publishing":
      return "Morning report published";
    default:
      return undefined;
  }
}

function timelineSection(entries, fmt) {
  const seen = new Set();
  const stampKey = stamper(fmt);
  const moments = entries
    .map((entry) => ({ entry, text: keyMoment(entry, seen) }))
    .filter((moment) => moment.text)
    .map(({ entry, text }) => `- **${stampKey(entry.ts)}**: ${cell(text)}`);

  const picked = entries.filter((entry) => TIMELINE_EVENTS.has(entry.event) && !(entry.event === "queue.updated" && entry.added === 0));
  const shown = picked.length > TIMELINE_LIMIT ? [...picked.slice(0, 20), ...picked.slice(-(TIMELINE_LIMIT - 20))] : picked;
  const stampAll = stamper(fmt);
  const lines = shown.map((entry) => `- ${stampAll(entry.ts)} **${entry.agent}** ${entry.event}: ${cell(describe(entry))}`);
  if (shown.length < picked.length) lines.splice(20, 0, `- … ${picked.length - shown.length} more entries in the run log …`);
  return [
    "## Timeline of the night",
    "",
    ...(moments.length ? moments : ["_No entries._"]),
    "",
    "<details>",
    `<summary>Full timeline (${picked.length} entries)</summary>`,
    "",
    ...(lines.length ? lines : ["_No entries._"]),
    "",
    "</details>"
  ];
}

function summarySection(night, items, config, fmt) {
  const counts = Object.entries(Object.groupBy(items, (item) => item.status)).map(([status, list]) => `${STATUS_LABEL[status] ?? status}: ${list.length}`);
  const capNote = night.tirionCapHitAt ? " (cap reached at " + fmt.time(night.tirionCapHitAt) + ")" : "";
  return [
    "## Summary",
    "",
    `- Night \`${night.id}\`, started ${fmt.dateTime(night.startedAt)}, morning deadline ${fmt.dateTime(night.deadline)}.`,
    `- Upgrades considered: ${items.length} (${counts.join(", ") || "none"}).`,
    `- Code fixer: ${config.fixerEngine}; Tirion calls: ${night.tirionCalls}, spent $${night.tirionSpentUsd.toFixed(2)} of $${config.tirion.nightCapUsd.toFixed(2)}${capNote}.`
  ];
}

/** The verify-log result, as proof the night ran without anyone at the keyboard. */
function proofSection(verify, logFile, fmt) {
  const mark = (passed) => (passed ? "✔" : "✘");
  const { checks } = verify;
  const span = verify.firstTs ? `${verify.duration} (${fmt.dateTime(verify.firstTs)} → ${fmt.dateTime(verify.lastTs)})` : verify.duration;
  const gapAfter = verify.maxGapAfter ? ` (after ${fmt.dateTime(verify.maxGapAfter)})` : "";
  return [
    "## Unattended proof",
    "",
    `**${verify.ok ? "PASS" : "FAIL"}**, from \`npm run verify-log\` over \`${logFile}\`.`,
    "",
    ...table(
      ["Check", "Result", "Passed"],
      [
        ["Span of the run log", span, `${mark(checks.longEnough)} at least ${verify.minHours}h`],
        ["Largest gap between entries", `${verify.maxGap}${gapAfter}`, `${mark(checks.noLongGaps)} at most ${verify.maxGapMinutes}m`],
        ["Process restarts", `${verify.restarts} (each resumed from its last saved step)`, "—"],
        ["Human inputs", String(verify.humanInputs), `${mark(checks.noHumanInput)} must be 0`],
        ["Timestamps in order", checks.monotonic ? "yes" : "no", mark(checks.monotonic)],
        ["Log entries", String(verify.entries), "—"]
      ]
    )
  ];
}

/** The whole report as Markdown; pure, so it is tested without a model or a disk. */
export function buildReport({ night, items, notes, entries, config, logFile, narrative }) {
  const verify = verifyLog(entries);
  const fmt = createTimeFormat({ timeZone: config.reportTimeZone, locale: config.reportLocale });
  const sections = [
    narrative?.trim() ? ["## In short", "", narrative.trim()] : [],
    summarySection(night, items, config, fmt),
    readySection(config, items),
    fixedSection(config, items),
    needYouSection(config, items),
    skippedSection(items),
    notesSection(notes, fmt),
    timelineSection(entries, fmt),
    proofSection(verify, logFile, fmt)
  ];
  const body = sections.filter((section) => section.length > 0).map((section) => section.join("\n"));
  return [`**${headline(items, verify)}**`, "", `# Night Shift morning report`, "", ...body.flatMap((text) => [text, ""])].join("\n");
}

export const NARRATIVE_LIMITS = { sentences: 4, words: 80 };

export const NARRATIVE_INSTRUCTIONS = [
  "You write the opening paragraph of a morning report about overnight npm dependency upgrades.",
  `Write at most ${NARRATIVE_LIMITS.sentences} sentences and at most ${NARRATIVE_LIMITS.words} words, as plain prose in one paragraph:`,
  "no headings, no lists, no code blocks.",
  "State only facts present in the JSON you are given. When you mention an error, quote it exactly as given.",
  "Never guess or explain causes, and never speculate about what will happen.",
  "If the same error appears for several packages (see repeatedErrors), mention it once, with its count.",
  "Never ask questions."
].join(" ");

const PROBLEM_STATUS = (item) => NEED_YOU.has(item.status) || item.status === "error";

/** A reason with the item's own branch, name and version taken out, so the same error groups across packages. */
function errorKey(item) {
  let key = String(item.reason ?? "");
  for (const [value, mark] of [[item.branch, "<branch>"], [item.name, "<package>"], [item.target, "<version>"]]) {
    if (value) key = key.split(value).join(mark);
  }
  return key;
}

/** Problem items grouped by their error, most frequent first; `error` is the first item's exact reason. */
export function errorGroups(items) {
  const groups = new Map();
  for (const item of items.filter((candidate) => PROBLEM_STATUS(candidate) && candidate.reason)) {
    const key = errorKey(item);
    const group = groups.get(key) ?? { error: item.reason, count: 0, packages: [] };
    group.count += 1;
    group.packages.push(item.name);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.packages[0].localeCompare(b.packages[0]));
}

function sentenceCount(text) {
  // Quoted errors may hold full stops of their own; they do not end the narrative's sentences.
  const unquoted = text.replaceAll(/"[^"\n]*"/g, '""').replaceAll(/`[^`\n]*`/g, "``");
  let count = 0;
  for (let index = 0; index < unquoted.length; index += 1) {
    const next = unquoted[index + 1];
    if (".!?".includes(unquoted[index]) && (next === undefined || next.trim() === "")) count += 1;
  }
  return Math.max(1, count);
}

/** Why a model-written narrative breaks the limits; empty when it may be used as it is. */
export function narrativeProblems(text) {
  const value = String(text ?? "").trim();
  if (!value) return ["empty"];
  const problems = [];
  const words = value.split(/\s+/).length;
  if (words > NARRATIVE_LIMITS.words) problems.push(`${words} words (limit ${NARRATIVE_LIMITS.words})`);
  if (value.includes("```") || value.includes("~~~")) problems.push("code block");
  const sentences = sentenceCount(value);
  if (sentences > NARRATIVE_LIMITS.sentences) problems.push(`${sentences} sentences (limit ${NARRATIVE_LIMITS.sentences})`);
  const lines = value.split("\n").map((line) => line.trim());
  if (lines.some((line) => line.startsWith("#"))) problems.push("heading");
  if (lines.some((line) => /^(?:[-*+]|\d+[.)])\s/.test(line))) problems.push("list");
  if (lines.includes("")) problems.push("more than one paragraph");
  return problems;
}

/** The groups of the fallback summary, in the order it names them; every package is in exactly one. */
export const PACKAGE_GROUPS = ["clean", "fixedAndReady", "securityHold", "needsHuman", "broken", "skipped"];

/**
 * The one group a package belongs to: ready without a fix (clean), ready after a verified fix,
 * held for security review (even when its gate also failed), broken, skipped, or else needs a human.
 */
export function packageGroup(item) {
  if (item.status === "skipped") return "skipped";
  if (item.status === "error") return "broken";
  if (item.status === "security_review" || needsSecurityReview(item)) return "securityHold";
  if (item.status === "ready") return verifiedAttempt(item) === undefined ? "clean" : "fixedAndReady";
  return "needsHuman";
}

/** What the night did, counted the same way for the model's facts and the fallback summary. */
export function nightCounts(items) {
  const groups = Object.fromEntries(PACKAGE_GROUPS.map((group) => [group, 0]));
  for (const item of items) groups[packageGroup(item)] += 1;
  const withPr = items.filter((item) => item.prNumber);
  return {
    total: items.length,
    ...groups,
    tirionFixes: items.filter((item) => verifiedAttempt(item) !== undefined).length,
    prs: withPr.length,
    gatesPassed: withPr.filter((item) => item.gate === "OK").length
  };
}

const GROUP_LABEL = {
  clean: () => "upgraded cleanly",
  fixedAndReady: () => "ready after a Tirion fix",
  securityHold: () => "held for security review",
  needsHuman: (n) => (n === 1 ? "needs a human" : "need a human"),
  broken: () => "broken",
  skipped: () => "skipped"
};

/** "escape-html is held for security review: escape (src/util.js:44)." for one hold, a count for several. */
function securitySentence(items) {
  const held = items.filter((item) => packageGroup(item) === "securityHold");
  if (held.length === 0) return undefined;
  if (held.length > 1) return `${held.length} packages (first ${held[0].name}) are held for security review.`;
  const summary = held[0].detail?.securityReview?.summary;
  return `${held[0].name} is held for security review${summary ? ": " + headWords(summary, 100) : ""}.`;
}

function joinParts(parts) {
  if (parts.length < 2) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * The one-paragraph summary used when the model's replies break the limits: what was clean, fixed by
 * Tirion and needs you, what Tirion cost, how many gates passed, how long it ran unattended, and the
 * most common error, quoted. Sentences are dropped from the end until it fits the narrative limits.
 */
export function fallbackNarrative(items, { tirionSpentUsd, durationMs } = {}) {
  const counts = nightCounts(items);
  const parts = PACKAGE_GROUPS.filter((group) => counts[group] > 0).map((group) => `${counts[group]} ${GROUP_LABEL[group](counts[group])}`);
  const ran = durationMs >= 60_000 ? `ran ${formatDuration(durationMs)} unattended over` : "considered";
  const sentences = [`Overnight the Night Shift ${ran} ${items.length} upgrade(s)${parts.length > 0 ? ": " + joinParts(parts) : ""}.`];
  const spend = [];
  if (typeof tirionSpentUsd === "number" && (tirionSpentUsd > 0 || counts.tirionFixes > 0)) spend.push(`Tirion's fixes cost $${tirionSpentUsd.toFixed(2)}`);
  if (counts.prs > 0) spend.push(`SonarQube gates passed on ${counts.gatesPassed} of ${counts.prs} PRs`);
  if (spend.length > 0) sentences.push(`${joinParts(spend)}.`);
  const security = securitySentence(items);
  if (security) sentences.push(security);
  // A security hold is not a failure: only the other problems are quoted as errors.
  const [top] = errorGroups(items.filter((item) => packageGroup(item) !== "securityHold"));
  if (top) {
    const quote = headWords(top.error, 140).replaceAll('"', "'");
    const who = top.count > 1 ? `${top.count} packages (first ${top.packages[0]}) failed with` : `${top.packages[0]} failed with`;
    sentences.push(`${who} "${quote}".`);
  }
  sentences.push("Details are in the sections below.");
  while (sentences.length > 1 && narrativeProblems(sentences.join(" ")).length > 0) sentences.pop();
  return sentences.join(" ");
}

function narrativeFacts(items, extras) {
  return {
    counts: nightCounts(items),
    tirionCostUsd: extras.tirionSpentUsd ?? null,
    unattended: extras.durationMs >= 60_000 ? formatDuration(extras.durationMs) : null,
    items: items.map((item) => ({ name: item.name, change: change(item), status: item.status, reason: item.reason, pr: item.prUrl })),
    repeatedErrors: errorGroups(items).filter((group) => group.count > 1)
  };
}

/** Sent on every narrative request: a short answer, and no long thinking before it. */
export const NARRATIVE_MODEL_SETTINGS = { maxOutputTokens: 200, reasoningEffort: "low" };

export function retryPrompt(facts, reply, problems) {
  return [
    facts,
    `Your previous reply broke these limits: ${problems.join("; ")}.`,
    `Previous reply: """${headWords(reply, 1200)}"""`,
    `Rewrite it as one plain paragraph of at most ${NARRATIVE_LIMITS.sentences} sentences and ${NARRATIVE_LIMITS.words} words, using only the facts above.`
  ].join("\n\n");
}

/** Uses the deterministic summary in place of the model's, and logs why. */
function fallBack(ctx, items, extras, reason) {
  ctx.log.write(AGENT, "narrative", "narrative.fallback", { reason, fallback: "deterministic summary" });
  return fallbackNarrative(items, extras);
}

/**
 * The model's opening paragraph, so "## In short" is always in a live-model report. A reply that
 * breaks the limits gets one retry that names its violations. A call that fails (an error, or a
 * timeout such as no first byte within 120 s) or a second bad reply is replaced by the deterministic
 * summary, with the reason in the run log.
 */
async function narrate(ctx, items, extras) {
  if (!ctx.modelLive) return undefined;
  const provider = ctx.narrativeModel ?? ctx.model;
  const reporter = agent({
    id: "reporter",
    name: "Reporter",
    instructions: NARRATIVE_INSTRUCTIONS,
    model: provider.id,
    tools: []
  });
  const ask = async (input) => {
    const output = await runAgent(reporter, input, { providers: [provider], maxTurns: 2, run: { modelSettings: NARRATIVE_MODEL_SETTINGS } });
    return String(output.content ?? "").trim();
  };
  const facts = JSON.stringify(narrativeFacts(items, extras));
  let first;
  try {
    first = await ask(facts);
  } catch (error) {
    const message = tail(error.message, 300);
    ctx.log.write(AGENT, "narrative", "narrative.failed", { error: message, attempt: 1 });
    return fallBack(ctx, items, extras, `model call failed: ${message}`);
  }
  const problems = narrativeProblems(first);
  if (problems.length === 0) return first;
  ctx.log.write(AGENT, "narrative", "narrative.retry", { problems });
  let second;
  try {
    second = await ask(retryPrompt(facts, first, problems));
  } catch (error) {
    const message = tail(error.message, 300);
    ctx.log.write(AGENT, "narrative", "narrative.failed", { error: message, attempt: 2 });
    return fallBack(ctx, items, extras, `retry call failed: ${message}; first reply broke the limits: ${problems.join("; ")}`);
  }
  const again = narrativeProblems(second);
  if (again.length === 0) return second;
  ctx.log.write(AGENT, "narrative", "narrative.rejected", { problems: again, firstProblems: problems });
  return fallBack(ctx, items, extras, `both replies broke the limits: ${again.join("; ")}`);
}

/** Writes MORNING_REPORT.md and a copy next to the night's run log. */
export async function publishReport(ctx) {
  const night = ctx.store.night(ctx.nightId);
  const items = ctx.store.items(ctx.nightId);
  ctx.log.write(AGENT, "report", "report.publishing", { items: items.length });
  const logFile = runLogPath(ctx.config.runsDir, ctx.nightId);
  // One snapshot of the log for the narrative and the report, so the narrative's own log lines (a
  // retry, a fallback) cannot make its unattended time differ from the headline's.
  const entries = readRunLog(logFile);
  const { durationMs } = verifyLog(entries);
  const narrative = await narrate(ctx, items, { tirionSpentUsd: night.tirionSpentUsd, durationMs });
  const markdown = buildReport({
    night,
    items,
    notes: ctx.store.notes(ctx.nightId),
    entries,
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
