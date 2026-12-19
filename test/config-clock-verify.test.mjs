import assert from "node:assert/strict";
import { test } from "node:test";
import { nextMorning, sleep } from "../src/clock.mjs";
import { configProblems, loadConfig } from "../src/config.mjs";
import { createTimeFormat, formatSeconds, zoneLabel } from "../src/time-format.mjs";
import { formatDuration, verifyLog, verifySummaryLine } from "../src/verify-log.mjs";

test("defaults are safe and complete", () => {
  const config = loadConfig({}, "/work");
  assert.equal(config.watchIntervalMs, 30 * 60_000);
  assert.deepEqual(config.morningTime, { hour: 7, minute: 0 });
  assert.equal(config.fixerEngine, "tirion");
  assert.equal(config.tirion.timeoutSeconds, 600);
  assert.equal(config.tirion.shellSandbox, "required");
  assert.equal(config.openPullRequests, false);
  assert.deepEqual(configProblems(config), ["TARGET_REPO_DIR is not set"]);
});

test("tokens turn pull requests on and are listed for redaction", () => {
  const config = loadConfig({ TARGET_REPO_DIR: "t", GITHUB_TOKEN: "gh", TARGET_GITHUB_REPO: "me/fixture", SONAR_TOKEN: "so" }, "/work");
  assert.equal(config.openPullRequests, true);
  assert.deepEqual(config.secrets, ["gh", "so"]);
  assert.deepEqual(configProblems(config), []);
  const missing = loadConfig({ TARGET_REPO_DIR: "t", OPEN_PULL_REQUESTS: "true" }, "/work");
  assert.match(configProblems(missing)[0], /GITHUB_TOKEN/);
});

test("bad values are refused with the variable's name", () => {
  assert.throws(() => loadConfig({ MORNING_TIME: "7am" }), /MORNING_TIME/);
  assert.throws(() => loadConfig({ MORNING_TIME: "25:00" }), /MORNING_TIME/);
  assert.throws(() => loadConfig({ WATCH_INTERVAL_MINUTES: "-1" }), /WATCH_INTERVAL_MINUTES/);
  assert.throws(() => loadConfig({ FIXER_ENGINE: "magic" }), /FIXER_ENGINE/);
  assert.throws(() => loadConfig({ TARGET_GITHUB_REPO: "not a repo" }), /TARGET_GITHUB_REPO/);
  assert.equal(loadConfig({ MAX_FIX_ATTEMPTS: "9" }).maxFixAttempts, 3);
});

test("report times are local, with the zone people say", () => {
  const ist = createTimeFormat({ timeZone: "Asia/Kolkata" });
  assert.equal(ist.time("2026-12-19T08:21:00.000Z"), "1:51 PM IST");
  assert.equal(ist.dateTime("2026-12-19T20:00:00.000Z"), "Sun, Dec 20, 1:30 AM IST");
  assert.equal(createTimeFormat({ timeZone: "America/New_York" }).time("2026-12-19T08:21:00.000Z"), "3:21 AM EST");
  assert.equal(ist.time("not a time"), "not a time");
  assert.equal(zoneLabel(new Date("2026-12-19T00:00:00Z"), "Asia/Kathmandu"), "GMT+5:45", "an offset when no English locale abbreviates the zone");
  assert.deepEqual([formatSeconds(51_000), formatSeconds(247_000), formatSeconds(3_900_000)], ["51 s", "4 min 07 s", "1 h 05 min"]);
  assert.equal(loadConfig({ REPORT_TIME_ZONE: "Asia/Kolkata" }).reportTimeZone, "Asia/Kolkata");
  assert.throws(() => loadConfig({ REPORT_TIME_ZONE: "Mars/Olympus" }), /REPORT_TIME_ZONE/);
});

test("the deadline is the next morning time after the start", () => {
  const evening = new Date(2026, 11, 19, 22, 15);
  assert.deepEqual(nextMorning(evening, { hour: 7, minute: 0 }), new Date(2026, 11, 20, 7, 0));
  const early = new Date(2026, 11, 20, 3, 0);
  assert.deepEqual(nextMorning(early, { hour: 7, minute: 0 }), new Date(2026, 11, 20, 7, 0));
});

test("sleep ends early when aborted", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(60_000, controller.signal);
  controller.abort();
  await pending;
  assert.ok(Date.now() - started < 5_000);
  await sleep(0);
});

const at = (iso, extra = {}) => ({ ts: iso, pid: 1, event: "heartbeat", ...extra });

test("verify-log passes a steady 6-hour log and explains failures", () => {
  const entries = [];
  for (let minute = 0; minute <= 6 * 60; minute += 30) entries.push(at(new Date(Date.UTC(2026, 11, 19, 22, minute)).toISOString()));
  const good = verifyLog(entries);
  assert.equal(good.ok, true);
  assert.equal(good.duration, "6h 00m");
  assert.match(verifySummaryLine(good), /^PASS/);

  const gap = verifyLog([entries[0], entries.at(-1)]);
  assert.equal(gap.checks.noLongGaps, false);
  const human = verifyLog([...entries, at("2026-12-20T04:10:00.000Z", { event: "human.input" })]);
  assert.equal(human.checks.noHumanInput, false);
  assert.equal(human.ok, false);
  const backwards = verifyLog([...entries, at("2026-12-19T23:00:00.000Z")]);
  assert.equal(backwards.checks.monotonic, false);
  assert.equal(verifyLog([]).ok, false);
  assert.equal(formatDuration(6 * 3_600_000 + 41 * 60_000), "6h 41m");
});
