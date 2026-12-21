import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { changedFiles, enforceFixRules, protectedKind, snapshotProtected } from "../src/agents/fix-guard.mjs";
import { createExec } from "../src/exec.mjs";

const dir = mkdtempSync(join(tmpdir(), "night-shift-guard-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Night Shift Test",
  GIT_AUTHOR_EMAIL: "night-shift@example.invalid",
  GIT_COMMITTER_NAME: "Night Shift Test",
  GIT_COMMITTER_EMAIL: "night-shift@example.invalid"
};
const gitIn = (cwd, ...args) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const read = (root, path) => readFileSync(join(root, path), "utf8");

test("test files and lockfiles are protected; source files are not", () => {
  for (const path of ["test/cli.test.js", "tests/a.js", "src/__tests__/x.js", "src/util.spec.ts", "lib/a.test.mjs"]) assert.equal(protectedKind(path), "test", path);
  for (const path of ["package-lock.json", "packages/a/yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json"]) assert.equal(protectedKind(path), "lockfile", path);
  for (const path of ["src/cli.js", "package.json", "src/testing.js", "README.md", "src\\render.js"]) assert.equal(protectedKind(path), undefined, path);
  assert.equal(protectedKind("test\\cli.test.js"), "test", "Windows separators");
});

test("against a real git checkout, the guard restores exactly the protected files the fixer touched", async () => {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  gitIn(repo, "init", "--initial-branch=main");
  // The guard's own git calls must also keep LF endings, whatever this machine's global setting.
  gitIn(repo, "config", "core.autocrlf", "false");
  write(repo, "src/cli.js", "head source\n");
  write(repo, "test/cli.test.js", "head test\n");
  write(repo, "test/kept.test.js", "kept test\n");
  write(repo, "package-lock.json", "head lockfile\n");
  write(repo, "package.json", "{}\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-m", "base");

  // What `npm install` leaves behind before the fix: a changed manifest and lockfile.
  write(repo, "package.json", '{"x":1}\n');
  write(repo, "package-lock.json", "lockfile after install\n");
  const ctx = { exec: createExec({ npmCli: undefined }), config: { targetDir: repo } };
  const snapshot = await snapshotProtected(ctx, join(dir, "backups"));
  assert.deepEqual(snapshot.files.map((file) => file.path), ["package-lock.json"]);

  // The fixer: a real source fix, plus a weakened test, a deleted test, a new test and a lockfile edit.
  write(repo, "src/cli.js", "fixed source\n");
  write(repo, "test/cli.test.js", "weakened test\n");
  rmSync(join(repo, "test", "kept.test.js"));
  write(repo, "test/extra.test.js", "new test\n");
  write(repo, "package-lock.json", "hand-edited lockfile\n");

  const touched = await enforceFixRules(ctx, snapshot);
  assert.deepEqual(touched, ["package-lock.json", "test/cli.test.js", "test/extra.test.js", "test/kept.test.js"]);
  assert.equal(read(repo, "test/cli.test.js"), "head test\n");
  assert.equal(read(repo, "test/kept.test.js"), "kept test\n");
  assert.equal(existsSync(join(repo, "test", "extra.test.js")), false);
  assert.equal(read(repo, "package-lock.json"), "lockfile after install\n", "the install's lockfile comes back, not HEAD's");
  assert.equal(read(repo, "src/cli.js"), "fixed source\n", "the source fix stays");
  assert.deepEqual(await changedFiles(ctx), ["package-lock.json", "package.json", "src/cli.js"]);

  // A fixer that kept to the rules: nothing is touched.
  assert.deepEqual(await enforceFixRules(ctx, await snapshotProtected(ctx, join(dir, "backups-2"))), []);

  // Reverting the install's lockfile to HEAD is also a lockfile edit, and is undone.
  const again = await snapshotProtected(ctx, join(dir, "backups-3"));
  gitIn(repo, "checkout", "HEAD", "--", "package-lock.json");
  assert.deepEqual(await enforceFixRules(ctx, again), ["package-lock.json"]);
  assert.equal(read(repo, "package-lock.json"), "lockfile after install\n");
});
