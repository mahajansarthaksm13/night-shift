const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export function formatDuration(ms) {
  const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * Checks that a run log proves an unattended night: timestamps never go backwards, the log spans
 * at least `minHours`, no gap between entries is longer than `maxGapMinutes` (the process wrote a
 * heartbeat at least that often), and no entry records human input.
 */
export function verifyLog(entries, { minHours = 6, maxGapMinutes = 35 } = {}) {
  const times = entries.map((entry) => Date.parse(entry.ts));
  let maxGapMs = 0;
  let maxGapAfter = null;
  let monotonic = true;
  for (let index = 1; index < times.length; index += 1) {
    const gap = times[index] - times[index - 1];
    if (gap < 0) monotonic = false;
    if (gap > maxGapMs) {
      maxGapMs = gap;
      maxGapAfter = entries[index - 1].ts;
    }
  }
  const durationMs = times.length > 1 ? times.at(-1) - times[0] : 0;
  const processes = [...new Set(entries.map((entry) => entry.pid))];
  const humanInputs = entries.filter((entry) => entry.event === "human.input").length;
  const checks = {
    monotonic,
    longEnough: durationMs >= minHours * HOUR_MS,
    noLongGaps: maxGapMs <= maxGapMinutes * MINUTE_MS,
    noHumanInput: humanInputs === 0
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    entries: entries.length,
    firstTs: entries[0]?.ts ?? null,
    lastTs: entries.at(-1)?.ts ?? null,
    durationMs,
    duration: formatDuration(durationMs),
    maxGapMs,
    maxGap: formatDuration(maxGapMs),
    maxGapAfter,
    processes: processes.length,
    restarts: Math.max(0, processes.length - 1),
    humanInputs,
    minHours,
    maxGapMinutes
  };
}

export function verifySummaryLine(result) {
  const verdict = result.ok ? "PASS" : "FAIL";
  return (
    `${verdict}: ${result.entries} entries over ${result.duration} (${result.firstTs} to ${result.lastTs}); ` +
    `longest gap ${result.maxGap}; ${result.processes} process(es), ${result.restarts} restart(s); ${result.humanInputs} human inputs`
  );
}
