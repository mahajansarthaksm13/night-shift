import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nights (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  deadline TEXT NOT NULL,
  phase TEXT NOT NULL,
  next_check_at TEXT,
  base_sha TEXT,
  ended_at TEXT,
  tirion_spent_micros INTEGER NOT NULL DEFAULT 0,
  tirion_calls INTEGER NOT NULL DEFAULT 0,
  tirion_cap_hit_at TEXT
);
CREATE TABLE IF NOT EXISTS notes (
  night_id TEXT NOT NULL,
  key TEXT NOT NULL,
  ts TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (night_id, key)
);
CREATE TABLE IF NOT EXISTS queue (
  night_id TEXT NOT NULL,
  name TEXT NOT NULL,
  target TEXT NOT NULL,
  current TEXT,
  risk TEXT NOT NULL,
  risk_rank INTEGER NOT NULL,
  dep_type TEXT,
  status TEXT NOT NULL,
  branch TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  pr_number INTEGER,
  pr_url TEXT,
  gate TEXT,
  reason TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (night_id, name, target)
);
CREATE TABLE IF NOT EXISTS steps (
  night_id TEXT NOT NULL,
  key TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (night_id, key)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  key TEXT PRIMARY KEY,
  night_id TEXT NOT NULL,
  workflow_run_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  checkpoint_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const ACTIVE_STATUSES = new Set(["pending", "upgrading", "tests_passed"]);

const nullable = (value) => (value === undefined ? null : value);

function toItem(row) {
  if (!row) return undefined;
  return {
    nightId: row.night_id,
    name: row.name,
    target: row.target,
    current: row.current,
    risk: row.risk,
    riskRank: row.risk_rank,
    depType: row.dep_type,
    status: row.status,
    branch: row.branch,
    attempts: row.attempts,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    gate: row.gate,
    reason: row.reason,
    detail: JSON.parse(row.detail_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function toNight(row) {
  if (!row) return undefined;
  return {
    id: row.id,
    startedAt: row.started_at,
    deadline: row.deadline,
    phase: row.phase,
    nextCheckAt: row.next_check_at,
    baseSha: row.base_sha,
    endedAt: row.ended_at,
    tirionSpentUsd: row.tirion_spent_micros / 1_000_000,
    tirionCalls: row.tirion_calls,
    tirionCapHitAt: row.tirion_cap_hit_at
  };
}

/**
 * The night's durable state in SQLite. Every write is a synchronous statement, so a write that
 * returned is on disk (WAL mode) even if the process is killed right after it.
 */
export class StateStore {
  #db;
  #now;
  #sql;

  constructor(path, { now = () => new Date() } = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#now = now;
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.#db.exec(SCHEMA);
    this.#sql = this.#prepare();
  }

  #prepare() {
    const db = this.#db;
    return {
      openNight: db.prepare("SELECT * FROM nights WHERE phase <> 'done' ORDER BY started_at DESC LIMIT 1"),
      night: db.prepare("SELECT * FROM nights WHERE id = ?"),
      insertNight: db.prepare(
        "INSERT INTO nights (id, started_at, deadline, phase) VALUES (:id, :startedAt, :deadline, :phase)"
      ),
      updateNight: db.prepare(`UPDATE nights SET
          phase = COALESCE(:phase, phase),
          next_check_at = COALESCE(:nextCheckAt, next_check_at),
          base_sha = COALESCE(:baseSha, base_sha),
          ended_at = COALESCE(:endedAt, ended_at)
        WHERE id = :id`),
      insertItem: db.prepare(`INSERT OR IGNORE INTO queue
          (night_id, name, target, current, risk, risk_rank, dep_type, status, reason, created_at, updated_at)
          VALUES (:nightId, :name, :target, :current, :risk, :riskRank, :depType, :status, :reason, :now, :now)`),
      item: db.prepare("SELECT * FROM queue WHERE night_id = ? AND name = ? AND target = ?"),
      items: db.prepare("SELECT * FROM queue WHERE night_id = ? ORDER BY risk_rank, name, target"),
      updateItem: db.prepare(`UPDATE queue SET
          status = COALESCE(:status, status),
          branch = COALESCE(:branch, branch),
          attempts = COALESCE(:attempts, attempts),
          pr_number = COALESCE(:prNumber, pr_number),
          pr_url = COALESCE(:prUrl, pr_url),
          gate = COALESCE(:gate, gate),
          reason = COALESCE(:reason, reason),
          detail_json = COALESCE(:detailJson, detail_json),
          updated_at = :now
        WHERE night_id = :nightId AND name = :name AND target = :target`),
      step: db.prepare("SELECT * FROM steps WHERE night_id = ? AND key = ?"),
      steps: db.prepare("SELECT * FROM steps WHERE night_id = ? ORDER BY started_at, key"),
      startStep: db.prepare(`INSERT INTO steps (night_id, key, status, started_at) VALUES (?, ?, 'running', ?)
          ON CONFLICT (night_id, key) DO UPDATE SET status = 'running', started_at = excluded.started_at`),
      finishStep: db.prepare(
        "UPDATE steps SET status = 'done', result_json = ?, finished_at = ? WHERE night_id = ? AND key = ?"
      ),
      saveCheckpoint: db.prepare(`INSERT INTO checkpoints (key, night_id, workflow_run_id, phase, checkpoint_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (key) DO UPDATE SET workflow_run_id = excluded.workflow_run_id, phase = excluded.phase,
            checkpoint_json = excluded.checkpoint_json, updated_at = excluded.updated_at`),
      checkpoint: db.prepare("SELECT * FROM checkpoints WHERE key = ?"),
      addSpend: db.prepare(
        "UPDATE nights SET tirion_spent_micros = tirion_spent_micros + ?, tirion_calls = tirion_calls + 1 WHERE id = ?"
      ),
      capHit: db.prepare("UPDATE nights SET tirion_cap_hit_at = COALESCE(tirion_cap_hit_at, ?) WHERE id = ?"),
      addNote: db.prepare(
        "INSERT OR IGNORE INTO notes (night_id, key, ts, agent, kind, message) VALUES (?, ?, ?, ?, ?, ?)"
      ),
      notes: db.prepare("SELECT * FROM notes WHERE night_id = ? ORDER BY ts, key")
    };
  }

  #iso() {
    return this.#now().toISOString();
  }

  close() {
    this.#db.close();
  }

  openNight() {
    return toNight(this.#sql.openNight.get());
  }

  night(id) {
    return toNight(this.#sql.night.get(id));
  }

  createNight({ id, startedAt, deadline }) {
    this.#sql.insertNight.run({ id, startedAt, deadline, phase: "scout" });
    return this.night(id);
  }

  updateNight(id, { phase, nextCheckAt, baseSha, endedAt }) {
    this.#sql.updateNight.run({
      id,
      phase: nullable(phase),
      nextCheckAt: nullable(nextCheckAt),
      baseSha: nullable(baseSha),
      endedAt: nullable(endedAt)
    });
    return this.night(id);
  }

  /** Adds queue items; an item already queued this night (same name and target) is left alone. */
  enqueue(nightId, items) {
    let added = 0;
    for (const item of items) {
      const result = this.#sql.insertItem.run({
        nightId,
        name: item.name,
        target: item.target,
        current: nullable(item.current),
        risk: item.risk,
        riskRank: item.riskRank,
        depType: nullable(item.depType),
        status: item.status ?? "pending",
        reason: nullable(item.reason),
        now: this.#iso()
      });
      added += Number(result.changes);
    }
    return added;
  }

  item(nightId, name, target) {
    return toItem(this.#sql.item.get(nightId, name, target));
  }

  items(nightId) {
    return this.#sql.items.all(nightId).map(toItem);
  }

  /** The next item the Upgrader or Gatekeeper still has to finish, in risk order. */
  nextActive(nightId) {
    return this.items(nightId).find((item) => ACTIVE_STATUSES.has(item.status));
  }

  updateItem(nightId, name, target, fields) {
    const existing = this.item(nightId, name, target);
    if (!existing) throw new Error(`no queue item ${name}@${target} in night ${nightId}`);
    const detail = fields.detail ? { ...existing.detail, ...fields.detail } : undefined;
    this.#sql.updateItem.run({
      nightId,
      name,
      target,
      status: nullable(fields.status),
      branch: nullable(fields.branch),
      attempts: nullable(fields.attempts),
      prNumber: nullable(fields.prNumber),
      prUrl: nullable(fields.prUrl),
      gate: nullable(fields.gate),
      reason: nullable(fields.reason),
      detailJson: detail ? JSON.stringify(detail) : null,
      now: this.#iso()
    });
    return this.item(nightId, name, target);
  }

  stepRecord(nightId, key) {
    const row = this.#sql.step.get(nightId, key);
    if (!row) return undefined;
    return {
      key: row.key,
      status: row.status,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at
    };
  }

  stepRecords(nightId) {
    return this.#sql.steps.all(nightId).map((row) => this.stepRecord(nightId, row.key));
  }

  /**
   * Runs `fn` once per night and key. A key that already finished returns its saved result without
   * running again; a key that started and never finished (the process died) runs again.
   */
  async step(nightId, key, fn) {
    const saved = this.stepRecord(nightId, key);
    if (saved?.status === "done") return { result: saved.result, replayed: true };
    this.#sql.startStep.run(nightId, key, this.#iso());
    const result = (await fn()) ?? null;
    this.#sql.finishStep.run(JSON.stringify(result), this.#iso(), nightId, key);
    return { result, replayed: false };
  }

  saveCheckpoint(key, nightId, workflowRunId, checkpoint) {
    this.#sql.saveCheckpoint.run(
      key,
      nightId,
      workflowRunId,
      checkpoint.phase,
      JSON.stringify(checkpoint),
      this.#iso()
    );
  }

  /** Adds one Tirion call's cost (in millionths of a dollar) to the night's total. */
  addTirionSpend(nightId, micros) {
    this.#sql.addSpend.run(Math.max(0, Math.round(micros)), nightId);
    return this.night(nightId);
  }

  markTirionCapHit(nightId) {
    this.#sql.capHit.run(this.#iso(), nightId);
  }

  /** A report entry for something the agents could not decide; `key` makes it once-only. */
  addNote(nightId, key, { agent, kind, message }) {
    this.#sql.addNote.run(nightId, key, this.#iso(), agent, kind, message);
  }

  notes(nightId) {
    return this.#sql.notes.all(nightId).map((row) => ({
      key: row.key,
      ts: row.ts,
      agent: row.agent,
      kind: row.kind,
      message: row.message
    }));
  }

  loadCheckpoint(key) {
    const row = this.#sql.checkpoint.get(key);
    if (!row) return undefined;
    return { workflowRunId: row.workflow_run_id, phase: row.phase, checkpoint: JSON.parse(row.checkpoint_json) };
  }
}
