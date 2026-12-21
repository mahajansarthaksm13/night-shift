import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { childEnv, createExec } from "../src/exec.mjs";
import { git, npm } from "../src/git.mjs";
import { gitAuthEnv } from "../src/github.mjs";

const dir = mkdtempSync(join(tmpdir(), "night-shift-env-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const GITHUB_TOKEN = "github_pat_11TESTONLY0000000000";
const SONAR_TOKEN = "squ_testonly0000000000000000";
const MODEL_KEY = "sk-testonly-0000000000000000";
const SECRETS = [GITHUB_TOKEN, SONAR_TOKEN, MODEL_KEY];

/** What `--env-file=.env` leaves in process.env, plus credentials under other names. */
const PARENT_ENV = {
  ...process.env,
  GITHUB_TOKEN,
  SONAR_TOKEN,
  OMEGA_MODEL_API_KEY: MODEL_KEY,
  NPM_TOKEN: "npm_testonly",
  DB_PASSWORD: "hunter2-testonly",
  CLIENT_SECRET: "client-secret-testonly",
  OMEGA_STORE_KEY: "c3RvcmUta2V5LXRlc3Q=",
  BACKUP_OF_TOKEN: GITHUB_TOKEN,
  NS_HARMLESS: "visible"
};
const LEAKED_NAMES = ["GITHUB_TOKEN", "SONAR_TOKEN", "OMEGA_MODEL_API_KEY", "NPM_TOKEN", "DB_PASSWORD", "CLIENT_SECRET", "OMEGA_STORE_KEY", "BACKUP_OF_TOKEN"];
const LEAKED_VALUES = [...SECRETS, "npm_testonly", "hunter2-testonly", "client-secret-testonly", "c3RvcmUta2V5LXRlc3Q="];

// Stands in for npm-cli.js: prints the arguments and environment npm (and its scripts) would get.
const dumpCli = join(dir, "npm-cli.js");
writeFileSync(dumpCli, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n");

function assertNoSecrets(text, where) {
  for (const value of LEAKED_VALUES) assert.ok(!text.includes(value), `${where} saw a secret value`);
}

test("childEnv drops credential names and any variable holding a configured secret", () => {
  const env = childEnv(PARENT_ENV, SECRETS);
  for (const name of LEAKED_NAMES) assert.equal(env[name], undefined, name);
  assert.equal(env.NS_HARMLESS, "visible");
  assert.ok(Object.keys(env).some((key) => key.toUpperCase() === "PATH"), "ordinary variables stay");
  assert.equal(childEnv({ SHORT: "abc" }, ["abc"]).SHORT, "abc", "too short to be a credential, so not matched by value");
});

test("npm children, and the code npm runs, never see the secrets", async () => {
  const ctx = { exec: createExec({ npmCli: dumpCli, env: PARENT_ENV, secrets: SECRETS }), config: { targetDir: dir } };
  for (const args of [["install", "left-pad@1.3.0", "--ignore-scripts"], ["test"], ["ci"]]) {
    const result = await npm(ctx, args);
    assert.equal(result.code, 0, result.stderr);
    assertNoSecrets(result.stdout, `npm ${args[0]}`);
    const seen = JSON.parse(result.stdout);
    assert.deepEqual(seen.argv, args);
    for (const name of LEAKED_NAMES) assert.equal(seen.env[name], undefined, `npm ${args[0]} saw ${name}`);
    assert.equal(seen.env.NS_HARMLESS, "visible");
  }
});

test("git children never see the secrets; only a fetch or push is given the GitHub header", async () => {
  const ctx = { exec: createExec({ env: PARENT_ENV, secrets: SECRETS }), config: { targetDir: dir } };
  const plain = await git(ctx, ["config", "--list", "--show-origin"]);
  assert.equal(plain.code, 0, plain.stderr);
  assertNoSecrets(plain.stdout, "git config");
  assert.doesNotMatch(plain.stdout, /extraheader/);

  // gitAuthEnv is the one channel: git gets an auth header (base64), never the raw token variable.
  const authed = await git(ctx, ["config", "--list", "--show-origin"], { env: gitAuthEnv(GITHUB_TOKEN) });
  assert.equal(authed.code, 0, authed.stderr);
  assert.match(authed.stdout, /http\.https:\/\/github\.com\/\.extraheader=AUTHORIZATION: basic /);
  assertNoSecrets(authed.stdout, "authenticated git config");

  // Any other program started the same way gets the filtered environment too.
  const node = await ctx.exec.run(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"]);
  assertNoSecrets(node.stdout, "a node child");
});
