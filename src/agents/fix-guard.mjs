import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, tail } from "../git.mjs";

/**
 * Enforces the fixer rules in code, not only in the prompt: a fixer may not edit tests or lockfiles.
 * Before a fix attempt the guard records the protected files that are already changed (the lockfile
 * `npm install` just rewrote) and backs them up; after the attempt it finds every protected file the
 * fixer touched and puts it back.
 */

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"]);
const TEST_DIRS = new Set(["test", "tests", "__tests__"]);

/** "lockfile", "test", or undefined for a path the fixer may change. */
export function protectedKind(path) {
  const parts = String(path).replaceAll("\\", "/").split("/");
  const base = parts.at(-1);
  if (LOCKFILES.has(base)) return "lockfile";
  if (parts.slice(0, -1).some((part) => TEST_DIRS.has(part))) return "test";
  if (base.includes(".test.") || base.includes(".spec.")) return "test";
  return undefined;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function fileHash(root, path) {
  const file = join(root, path);
  return existsSync(file) ? sha256(readFileSync(file)) : null;
}

async function gitList(ctx, args) {
  const result = await git(ctx, args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed (${result.code}): ${tail(result.stderr, 300)}`);
  return result.stdout.split("\0").map((entry) => entry.trim()).filter(Boolean);
}

/** Every file that differs from HEAD: modified, deleted, added, and untracked (not ignored). */
export async function changedFiles(ctx) {
  const tracked = await gitList(ctx, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
  const untracked = await gitList(ctx, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set([...tracked, ...untracked])].sort((a, b) => a.localeCompare(b));
}

/** Where one attempt's backups live: with the night's state, outside the checkout the fixer edits. */
export function guardDir(ctx, item, attempt) {
  const slug = `${item.name}@${item.target}`.replaceAll(/[^A-Za-z0-9.@-]+/g, "_");
  return join(dirname(ctx.config.stateDb), "fix-guard", ctx.nightId, slug, `attempt-${attempt}`);
}

const backupName = (path) => sha256(path).slice(0, 32);

/**
 * Before a fix: the protected files already changed, each with its hash and a backup copy. The
 * result is plain JSON, so it is kept with the item and a re-run after a kill uses the same one.
 */
export async function snapshotProtected(ctx, dir) {
  const root = ctx.config.targetDir;
  const files = [];
  for (const path of await changedFiles(ctx)) {
    if (!protectedKind(path)) continue;
    const hash = fileHash(root, path);
    if (hash !== null) {
      mkdirSync(dir, { recursive: true });
      copyFileSync(join(root, path), join(dir, backupName(path)));
    }
    files.push({ path, hash });
  }
  return { dir, files };
}

/** Puts one protected file back as it was before the fix: the backup, HEAD's copy, or no file. */
async function restore(ctx, snapshot, path) {
  const file = join(ctx.config.targetDir, path);
  const before = snapshot.files.find((entry) => entry.path === path);
  if (before?.hash) {
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(snapshot.dir, backupName(path)), file);
    return;
  }
  if (before) {
    rmSync(file, { force: true });
    return;
  }
  const fromHead = await git(ctx, ["checkout", "HEAD", "--", path]);
  // Not in HEAD either: the fixer created it.
  if (fromHead.code !== 0) rmSync(file, { force: true });
}

/**
 * After a fix: the protected files the fixer touched (created, changed, deleted, or reverted from
 * their pre-fix state), each restored. Returns their paths; empty when the fixer kept to the rules.
 */
export async function enforceFixRules(ctx, snapshot) {
  const root = ctx.config.targetDir;
  const now = (await changedFiles(ctx)).filter((path) => protectedKind(path));
  const candidates = [...new Set([...now, ...snapshot.files.map((entry) => entry.path)])];
  const touched = candidates.filter((path) => {
    const before = snapshot.files.find((entry) => entry.path === path);
    const changedNow = now.includes(path);
    if (!before) return changedNow;
    // Back to HEAD's content when it was changed before the fix: the fixer reverted it.
    if (!changedNow) return true;
    return fileHash(root, path) !== before.hash;
  });
  for (const path of touched) await restore(ctx, snapshot, path);
  return touched.sort((a, b) => a.localeCompare(b));
}

/** Drops every backup kept for one item, once its upgrade has settled. */
export function dropGuardBackups(ctx, item) {
  rmSync(dirname(guardDir(ctx, item, 1)), { recursive: true, force: true });
}
