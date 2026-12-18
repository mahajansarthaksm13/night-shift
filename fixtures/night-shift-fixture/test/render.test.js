import assert from "node:assert/strict";
import { test } from "node:test";
import { renderUserMarkdown, tableOfContents } from "../src/index.js";

test("renders emphasis and links", () => {
  const html = renderUserMarkdown("Hello *world*, see [docs](https://example.com).");
  assert.match(html, /<em>world<\/em>/);
  assert.match(html, /<a href="https:\/\/example\.com">docs<\/a>/);
});

test("never lets user-written HTML through (XSS)", () => {
  const html = renderUserMarkdown("Hi <script>alert(1)</script> <img src=x onerror=alert(1)>");
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img/i);
});

test("builds a table of contents with stable anchors", () => {
  assert.deepEqual(tableOfContents("# Getting Started\n\ntext\n\n## Install & Run!\n"), [
    { depth: 1, text: "Getting Started", anchor: "getting-started" },
    { depth: 2, text: "Install & Run!", anchor: "install-and-run" }
  ]);
});
