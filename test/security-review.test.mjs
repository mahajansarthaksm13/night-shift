import assert from "node:assert/strict";
import { test } from "node:test";
import { findingsSummary, HUMAN_DECIDES, parseDiff, reviewDiff } from "../src/security-review.mjs";

const diffOf = (file, removed, added, start = 10) =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -${start},1 +${start},1 @@`, `-${removed}`, `+${added}`].join("\n");

const rules = (findings) => findings.map((finding) => finding.rule);

test("changed lines that sanitize, escape, authenticate, encrypt or handle tokens need review", () => {
  assert.deepEqual(rules(reviewDiff(diffOf("src/render.js", "marked.parse(md, { sanitize: true })", "marked.parse(md)"))), ["sanitize"]);
  assert.deepEqual(rules(reviewDiff(diffOf("src/util.js", "return escapeHtml(name);", "return escape(name);"))), ["escape"]);
  assert.deepEqual(rules(reviewDiff(diffOf("src/view.js", "el.textContent = x;", "el.innerHTML = x; // xss?"))), ["XSS"]);
  assert.deepEqual(rules(reviewDiff(diffOf("src/login.js", "if (checkPassword(p)) ok();", "if (p) ok();"))), ["auth"]);
  assert.deepEqual(rules(reviewDiff(diffOf("src/hash.js", "createHash('sha1')", "crypto.createHash('sha256')"))), ["crypto"]);
  assert.deepEqual(rules(reviewDiff(diffOf("src/api.js", "client.setKey(accessToken);", "client.setKey(access_token);"))), ["token handling"]);
});

test("ordinary code and lexer tokens do not", () => {
  assert.deepEqual(reviewDiff(diffOf("src/cli.js", "port: Number(program.port),", "port: Number(program.opts().port),")), []);
  assert.deepEqual(reviewDiff(diffOf("src/render.js", "token.type === 'heading'", "token.type === 'heading' && token.depth < 4")), []);
  assert.deepEqual(reviewDiff(diffOf("src/docs.js", "// by the author", "// by the authors")), [], "author is not auth");
});

test("a comment near the change that says a human must decide needs review, even when the change looks plain", () => {
  const file = [
    "// Planted break: restoring this protection needs a new dependency and a security",
    "// decision, which the night shift must leave to a human.",
    "export function render(md) {",
    "  return parse(md);",
    "}"
  ].join("\n");
  const findings = reviewDiff(diffOf("src/render.js", "  return parse(md, opts);", "  return parse(md);", 4), () => file);
  assert.deepEqual(findings, [{ rule: HUMAN_DECIDES, file: "src/render.js", line: 1 }]);
  const far = `${"// a human must decide this\n"}${"const filler = 1;\n".repeat(40)}const x = parse(md);\n`;
  assert.deepEqual(reviewDiff(diffOf("src/far.js", "const x = 1;", "const x = parse(md);", 42), () => far), [], "a comment 40 lines away does not count");
});

test("nearby sensitive code counts, findings are deduplicated and summarized", () => {
  const file = ["export function greet(name) {", "  const safe = escapeHtml(name);", "  return `<p>${safe}</p>`;", "}"].join("\n");
  const diff = diffOf("src/util.js", "  return `<p>Hello ${safe}</p>`;", "  return `<p>${safe}</p>`;", 3);
  const findings = reviewDiff(diff, () => file);
  assert.deepEqual(findings, [{ rule: "escape", file: "src/util.js", line: 2 }]);
  assert.equal(findingsSummary(findings), "escape (src/util.js:2)");
  const many = Array.from({ length: 8 }, (_, index) => ({ rule: "escape", file: `f${index}.js`, line: 1 }));
  assert.match(findingsSummary(many), /, 2 more$/);
});

test("the diff parser follows files, hunks and new line numbers", () => {
  const diff = [
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -1,2 +1,3 @@",
    " keep",
    "+added",
    " keep",
    "--- a/src/gone.js",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-removed"
  ].join("\n");
  const [file, ...rest] = parseDiff(diff);
  assert.equal(rest.length, 0, "a deleted file has no new content to read");
  assert.deepEqual(file, { path: "src/a.js", hunks: [{ start: 1, end: 3 }], changed: [{ line: 2, text: "added" }] });
  assert.deepEqual(parseDiff(undefined), []);
});
