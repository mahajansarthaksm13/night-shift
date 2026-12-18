import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readRunLog } from "./run-log.mjs";
import { verifyLog, verifySummaryLine } from "./verify-log.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "min-hours": { type: "string", default: "6" },
    "max-gap-minutes": { type: "string", default: "35" },
    json: { type: "boolean", default: false }
  }
});

function newestLog(runsDir) {
  const logs = readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(runsDir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return logs[0];
}

const path = positionals[0] ? resolve(positionals[0]) : newestLog(resolve(process.env.RUNS_DIR || "runs"));
if (!path) {
  console.error("No run log found. Pass a runs/<night>.jsonl path.");
  process.exit(2);
}
const result = verifyLog(readRunLog(path), {
  minHours: Number(values["min-hours"]),
  maxGapMinutes: Number(values["max-gap-minutes"])
});
console.log(values.json ? JSON.stringify({ path, ...result }, null, 2) : `${path}\n${verifySummaryLine(result)}`);
process.exit(result.ok ? 0 : 1);
