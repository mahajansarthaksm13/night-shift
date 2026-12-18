import { appendFileSync, mkdirSync, readFileSync, existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

const SECRET_KEY = /token|secret|password|api[_-]?key|authorization/i;
const REDACTED = "[redacted]";

/** Replaces every value under a secret-looking key, and every known secret string, with "[redacted]". */
export function redact(value, secrets = []) {
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => (secret ? text.split(secret).join(REDACTED) : text), value);
  }
  if (Array.isArray(value)) return value.map((entry) => redact(entry, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, SECRET_KEY.test(key) ? REDACTED : redact(entry, secrets)])
    );
  }
  return value;
}

export const runLogPath = (runsDir, nightId) => join(runsDir, `${nightId}.jsonl`);

/** True when the file's last byte is not a newline: a kill cut the last line short. */
function endsMidLine(path) {
  if (!existsSync(path)) return false;
  const size = statSync(path).size;
  if (size === 0) return false;
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * The structured run log: one JSON object per line in runs/<nightId>.jsonl, appended synchronously
 * so a line that was written survives a kill. A restarted process continues the sequence numbers.
 */
export class RunLog {
  #path;
  #seq;
  #secrets;
  #now;
  #echo;

  constructor({ runsDir, nightId, secrets = [], now = () => new Date(), echo = false }) {
    mkdirSync(runsDir, { recursive: true });
    this.nightId = nightId;
    this.#path = runLogPath(runsDir, nightId);
    this.#secrets = secrets.filter(Boolean);
    this.#now = now;
    this.#echo = echo;
    this.#seq = readRunLog(this.#path).at(-1)?.seq ?? 0;
    // Close a line torn by a kill, so the next entry starts on a line of its own.
    if (endsMidLine(this.#path)) appendFileSync(this.#path, "\n");
  }

  get path() {
    return this.#path;
  }

  write(agent, step, event, data = {}) {
    this.#seq += 1;
    const entry = {
      ts: this.#now().toISOString(),
      seq: this.#seq,
      night: this.nightId,
      pid: process.pid,
      agent,
      step,
      event,
      ...redact(data, this.#secrets)
    };
    const line = JSON.stringify(entry);
    appendFileSync(this.#path, `${line}\n`);
    if (this.#echo) process.stdout.write(`${entry.ts} [${agent}] ${step} ${event}\n`);
    return entry;
  }
}

/** Reads a run log; a torn last line (the process died mid-write) is skipped. */
export function readRunLog(path) {
  if (!existsSync(path)) return [];
  const entries = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A partial line from a kill mid-append carries no completed step.
    }
  }
  return entries;
}
