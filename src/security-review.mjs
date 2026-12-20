/**
 * Decides whether a fixer's change needs a person's security review before its PR may leave draft:
 * the change touches sanitizing, escaping, XSS, auth, crypto or token handling, or sits next to a
 * comment saying a human must decide. Being wrong in the cautious direction costs a review; being
 * wrong the other way merges an unreviewed security change, so nearby code counts too.
 */

export const SECURITY_LABEL = "needs security review";

/** Lines above and below each changed hunk that are read for sensitive code and comments. */
const WINDOW_BEFORE = 20;
const WINDOW_AFTER = 5;

const SENSITIVE = [
  ["sanitize", /saniti[sz]|dompurify/i],
  ["escape", /escape/i],
  ["XSS", /\bxss\b|innerhtml/i],
  ["auth", /\bauth\b|\bauth(?:n|z|enticat|oriz)|\blogin\b|password|passwd/i],
  ["crypto", /crypto|\bhmac|cipher|encrypt|decrypt|bcrypt|\bjwt\b|createhash/i],
  ["token handling", /(?:access|auth|bearer|api|refresh|csrf|session)[_-]?token|\bsecret|credential/i]
];
const HUMAN = /\bhuman|\bperson\b|\bmanual|maintainer|security team/i;
const DECIDE = /decid|decision|review|judg|leave/i;
export const HUMAN_DECIDES = "comment says a human must decide";

function isCommentLine(line) {
  const code = line.trim();
  return code.startsWith("//") || code.startsWith("/*") || code.startsWith("*") || code.startsWith("#");
}

/** One body line of a hunk: a changed line is recorded; added and context lines move the new-file line on. */
function readHunkLine(state, line) {
  const { current } = state;
  if (line.startsWith("@@")) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) return;
    state.newLine = Number(match[1]);
    current.hunks.push({ start: state.newLine, end: state.newLine + Math.max(Number(match[2] ?? 1), 1) - 1 });
    return;
  }
  const sign = line[0];
  if (sign === "\\") return; // "\ No newline at end of file"
  if (sign === "+" || sign === "-") current.changed.push({ line: state.newLine, text: line.slice(1) });
  if (sign !== "-") state.newLine += 1;
}

/** The new-file line ranges of each changed file in a unified diff, and its changed lines. */
export function parseDiff(diff) {
  const files = new Map();
  const state = { current: undefined, newLine: 0 };
  for (const line of String(diff ?? "").split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim();
      state.current = path === "/dev/null" ? undefined : { path: path.replace(/^b\//, ""), hunks: [], changed: [] };
      if (state.current) files.set(state.current.path, state.current);
    } else if (state.current && !line.startsWith("--- ")) {
      readHunkLine(state, line);
    }
  }
  return [...files.values()];
}

function sensitiveRules(text) {
  return SENSITIVE.filter(([, pattern]) => pattern.test(text)).map(([rule]) => rule);
}

/** Comment blocks (runs of comment lines) that mention both a human and a decision, by first line number. */
function humanDecisionComments(lines, from, to) {
  const found = [];
  let block = [];
  const flush = () => {
    const text = block.map((entry) => entry.text).join(" ");
    if (block.length > 0 && HUMAN.test(text) && DECIDE.test(text)) found.push(block[0].line);
    block = [];
  };
  for (let number = from; number <= to; number += 1) {
    const text = lines[number - 1];
    if (text !== undefined && isCommentLine(text)) block.push({ line: number, text });
    else flush();
  }
  flush();
  return found;
}

/**
 * Findings for one diff. `readFile(path)` returns the file's new content (or undefined), so the lines
 * around each change are read too: a doc comment above the changed function is usually outside the hunk.
 */
/** Sensitive code and "a human must decide" comments in the lines around one hunk. */
function reviewWindow(lines, hunk, add) {
  const from = Math.max(1, hunk.start - WINDOW_BEFORE);
  const to = Math.min(lines.length, hunk.end + WINDOW_AFTER);
  for (let number = from; number <= to; number += 1) {
    for (const rule of sensitiveRules(lines[number - 1])) add(rule, number);
  }
  for (const line of humanDecisionComments(lines, from, to)) add(HUMAN_DECIDES, line);
}

export function reviewDiff(diff, readFile = () => undefined) {
  const findings = [];
  for (const file of parseDiff(diff)) {
    const add = (rule, line) => {
      if (!findings.some((finding) => finding.rule === rule && finding.file === file.path)) findings.push({ rule, file: file.path, line });
    };
    for (const changed of file.changed) {
      for (const rule of sensitiveRules(changed.text)) add(rule, changed.line);
    }
    const content = readFile(file.path);
    if (content === undefined) continue;
    const lines = String(content).split(/\r?\n/);
    for (const hunk of file.hunks) reviewWindow(lines, hunk, add);
  }
  return findings;
}

export function findingsSummary(findings, limit = 6) {
  const shown = findings.slice(0, limit).map((finding) => `${finding.rule} (${finding.file}:${finding.line})`);
  if (findings.length > limit) shown.push(`${findings.length - limit} more`);
  return shown.join(", ");
}
