import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildQuery,
  greetingHtml,
  isRequestId,
  isSupportedClient,
  isValidEmail,
  label,
  newRequestId,
  parseQuery,
  sessionStart
} from "../src/index.js";

test("request ids are v4 UUIDs", () => {
  const id = newRequestId();
  assert.equal(isRequestId(id), true);
  assert.equal(isRequestId("not-a-uuid"), false);
});

test("session start subtracts a human duration", () => {
  assert.equal(sessionStart("2026-12-19T10:30:00", "2h"), "2026-12-19 08:30");
  assert.equal(sessionStart("2026-12-19T10:30:00", "90m"), "2026-12-19 09:00");
  assert.throws(() => sessionStart("2026-12-19T10:30:00", "soon"), /not a duration/);
});

test("query strings round-trip nested keys", () => {
  const parsed = parseQuery("?filter[tag][]=a&filter[tag][]=b&page=2");
  assert.deepEqual(parsed, { filter: { tag: ["a", "b"] }, page: "2" });
  assert.equal(buildQuery(parsed), "filter[tag][]=a&filter[tag][]=b&page=2");
});

test("client version ranges", () => {
  assert.equal(isSupportedClient("2.1.0"), true);
  assert.equal(isSupportedClient("v3.9"), true);
  assert.equal(isSupportedClient("4.0.0"), false);
  assert.equal(isSupportedClient("banana"), false);
});

test("greetings escape HTML", () => {
  assert.equal(greetingHtml("<Ada & Bo>"), "<p>Hello, &lt;Ada &amp; Bo&gt;!</p>");
});

test("email validation", () => {
  assert.equal(isValidEmail("ada@example.com"), true);
  assert.equal(isValidEmail("ada@"), false);
});

test("labels keep their text", () => {
  // Colour codes depend on the terminal; strip them before comparing.
  const ansi = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");
  assert.equal(label("ok").replace(ansi, ""), "[ok]");
});
