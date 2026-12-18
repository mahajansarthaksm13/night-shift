const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export const RISK_RANK = { patch: 1, minor: 2, major: 3, ambiguous: 9 };

export function parseVersion(text) {
  if (typeof text !== "string") return undefined;
  const match = VERSION.exec(text.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
  };
}

function compareCore(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function changedPart(from, to) {
  if (to.major !== from.major) return "major";
  if (to.minor !== from.minor) return "minor";
  return "patch";
}

/**
 * How risky moving from `current` to `target` is. Below 1.0.0 a minor bump may break the API, so it
 * counts as major, and a patch bump as minor. A version that is not plain semver, a prerelease
 * target, or a downgrade is "ambiguous": the Scout queues it for the report, not for the Upgrader.
 */
export function classifyUpgrade(current, target) {
  const from = parseVersion(current);
  const to = parseVersion(target);
  if (!from || !to) return { risk: "ambiguous", reason: `not a plain semver change (${current} -> ${target})` };
  if (to.prerelease) return { risk: "ambiguous", reason: `target ${target} is a prerelease` };
  if (compareCore(to, from) <= 0) return { risk: "ambiguous", reason: `target ${target} is not newer than ${current}` };
  const part = changedPart(from, to);
  if (from.major > 0) return { risk: part };
  return { risk: part === "patch" ? "minor" : "major" };
}
