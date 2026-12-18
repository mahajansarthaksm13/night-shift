import assert from "node:assert/strict";
import { test } from "node:test";
import { rankOutdated } from "../src/agents/scout.mjs";
import { classifyUpgrade, parseVersion } from "../src/semver.mjs";

test("parses plain and prerelease versions", () => {
  assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: undefined });
  assert.equal(parseVersion("2.0.0-beta.1").prerelease, "beta.1");
  assert.equal(parseVersion("git"), undefined);
  assert.equal(parseVersion(undefined), undefined);
});

test("classifies risk: patch < minor < major", () => {
  assert.deepEqual(classifyUpgrade("1.2.3", "1.2.4"), { risk: "patch" });
  assert.deepEqual(classifyUpgrade("1.2.3", "1.3.0"), { risk: "minor" });
  assert.deepEqual(classifyUpgrade("1.2.3", "2.0.0"), { risk: "major" });
});

test("below 1.0.0 every bump is one level riskier", () => {
  assert.deepEqual(classifyUpgrade("0.3.1", "0.3.2"), { risk: "minor" });
  assert.deepEqual(classifyUpgrade("0.3.1", "0.4.0"), { risk: "major" });
});

test("unparseable, prerelease and non-newer targets are ambiguous", () => {
  assert.equal(classifyUpgrade("1.0.0", "linked").risk, "ambiguous");
  assert.equal(classifyUpgrade("1.0.0", "2.0.0-rc.1").risk, "ambiguous");
  assert.match(classifyUpgrade("2.0.0", "1.9.0").reason, /not newer/);
});

test("the Scout ranks safest first and skips ambiguous upgrades with a reason", () => {
  const ranked = rankOutdated({
    zeta: { current: "1.0.0", latest: "2.0.0", type: "dependencies" },
    alpha: { current: "1.0.0", latest: "1.0.1" },
    mid: { current: "1.0.0", latest: "1.1.0" },
    ghost: { latest: "1.0.0" },
    pre: { current: "1.0.0", latest: "2.0.0-beta.1" }
  });
  assert.deepEqual(
    ranked.map((item) => [item.name, item.risk, item.status]),
    [
      ["alpha", "patch", "pending"],
      ["mid", "minor", "pending"],
      ["zeta", "major", "pending"],
      ["ghost", "ambiguous", "skipped"],
      ["pre", "ambiguous", "skipped"]
    ]
  );
  assert.match(ranked.find((item) => item.name === "ghost").reason, /not installed/);
  assert.equal(ranked.find((item) => item.name === "zeta").depType, "dependencies");
  assert.deepEqual(rankOutdated(undefined), []);
});
