import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fixerTools, insideRepo, readChangelog } from "../src/agents/fixer-tools.mjs";
import { createExec, findNpmCli } from "../src/exec.mjs";
import { branchName, headWords, tail } from "../src/git.mjs";
import { createGithub, gitAuthEnv } from "../src/github.mjs";
import { createModel, NARRATIVE_FIRST_BYTE_TIMEOUT_MS } from "../src/model.mjs";
import { ensureOmegaStoreKey } from "../src/omega-store-key.mjs";
import { gateUrl, pullRequestGate, sonarConfigured } from "../src/sonarcloud.mjs";

const dir = mkdtempSync(join(tmpdir(), "night-shift-io-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("exec runs without a shell, pipes stdin and reports failures as results", async () => {
  const exec = createExec({ npmCli: undefined });
  const echo = await exec.run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "a b; c" });
  assert.deepEqual([echo.code, echo.stdout], [0, "a b; c"]);
  const env = await exec.run(process.execPath, ["-e", "process.stdout.write(process.env.NS_X)"], { env: { NS_X: "y" } });
  assert.equal(env.stdout, "y");
  const failed = await exec.run(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(failed.code, 3);
  const missing = await exec.run("definitely-not-a-program-xyz", []);
  assert.equal(missing.code, 127);
  const slow = await exec.run(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
  assert.equal(findNpmCli({ npm_execpath: "/nowhere/npm-cli.js" }, join(dir, "node")), undefined);
});

test("file tools stay inside the repository", () => {
  const root = join(dir, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@scope", "lib"), { recursive: true });
  writeFileSync(join(root, "src", "a.js"), "export const a = 1;\n");
  writeFileSync(join(root, "node_modules", "@scope", "lib", "CHANGELOG.md"), "## 2.0.0\n- renamed x to y\n");
  assert.throws(() => insideRepo(root, "../outside.txt"), /outside the repository/);
  assert.throws(() => insideRepo(root, ".git/config"), /not editable/);
  assert.throws(() => insideRepo(root, "node_modules/x/index.js"), /not editable/);

  const written = [];
  const tools = Object.fromEntries(fixerTools(root, "@scope/lib", (path) => written.push(path)).map((t) => [t.name, t]));
  assert.deepEqual(tools.list_files.execute({ dir: "." }).files, ["src/a.js"]);
  assert.equal(tools.read_file.execute({ path: "src/a.js" }).content, "export const a = 1;\n");
  assert.equal(tools.read_file.execute({ path: "src/none.js" }).error, "no such file");
  tools.write_file.execute({ path: "src/b.js", content: "x" });
  assert.equal(readFileSync(join(root, "src", "b.js"), "utf8"), "x");
  assert.match(tools.write_file.execute({ path: "package-lock.json", content: "{}" }).error, /lockfiles/);
  assert.deepEqual(written, ["src/b.js"]);
  assert.match(tools.read_changelog.execute({}).text, /renamed x to y/);
  assert.deepEqual(readChangelog(root, "other"), { file: null, text: "" });
});

test("branch names, tails, and git auth through the environment", () => {
  assert.equal(branchName("night-shift/", "@types/node", "24.0.1"), "night-shift/types-node-24.0.1");
  assert.equal(tail("abcdef", 3), "def");
  assert.equal(headWords("  short\n message "), "short message");
  assert.equal(headWords("The first sentence matters most. Then details, details.", 30), "The first sentence matters…");
  assert.equal(headWords("Stop here, at the comma please", 12), "Stop here…");
  assert.equal(headWords("x".repeat(20), 10), `${"x".repeat(10)}…`, "one long word is cut where it must be");
  assert.equal(headWords(undefined), "");
  const env = gitAuthEnv("tok");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

test("GitHub requests carry the token in a header only", async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith("/graphql")) return { ok: true, status: 200, text: async () => JSON.stringify({ errors: [{ message: "nope" }] }) };
    if (init.method === "POST") return { ok: false, status: 422, text: async () => JSON.stringify({ message: "Validation Failed" }) };
    return { ok: true, status: 200, text: async () => "[]" };
  };
  const github = createGithub({ token: "tok", repo: "me/fixture", fetch });
  assert.equal(await github.findOpenPullRequest("night-shift/a-1"), undefined);
  assert.match(requests[0].url, /head=me%3Anight-shift%2Fa-1/);
  assert.equal(requests[0].init.headers.Authorization, "Bearer tok");
  assert.ok(requests.every((request) => !request.url.includes("tok")));
  await assert.rejects(github.createDraftPullRequest({ branch: "b", base: "main", title: "t", body: "b" }), /422 Validation Failed/);
  await assert.rejects(github.markReadyForReview("PR_1"), /GraphQL failed: nope/);
});

test("SonarQube Cloud gate statuses", async () => {
  const sonar = { hostUrl: "https://sonarcloud.io", projectKey: "k", token: "t" };
  const reply = (status, body) => async () => ({ status, ok: status < 400, json: async () => body });
  assert.equal((await pullRequestGate(sonar, 1, reply(200, { projectStatus: { status: "OK" } }))).status, "OK");
  assert.equal((await pullRequestGate(sonar, 1, reply(200, { projectStatus: { status: "NONE" } }))).status, "PENDING");
  assert.equal((await pullRequestGate(sonar, 1, reply(200, { projectStatus: { status: "WARN" } }))).status, "ERROR");
  assert.equal((await pullRequestGate(sonar, 1, reply(404, {}))).status, "PENDING");
  await assert.rejects(pullRequestGate(sonar, 1, reply(401, {})), /401/);
  assert.equal(gateUrl(sonar, 5), "https://sonarcloud.io/summary/new_code?id=k&pullRequest=5");
  assert.equal(sonarConfigured({ projectKey: "k" }), false);
});

test("the Omega store key is made once with the night's state and reused after a restart", () => {
  const stateDir = join(dir, "state-key");
  const first = {};
  const file = ensureOmegaStoreKey(stateDir, first);
  assert.equal(Buffer.from(first.OMEGA_STORE_KEY, "base64").length, 32);
  const restarted = {};
  ensureOmegaStoreKey(stateDir, restarted);
  assert.equal(restarted.OMEGA_STORE_KEY, first.OMEGA_STORE_KEY);
  assert.equal(readFileSync(file, "utf8").trim(), first.OMEGA_STORE_KEY);
  const chosen = { OMEGA_STORE_KEY: "mine" };
  assert.equal(ensureOmegaStoreKey(join(dir, "unused"), chosen), undefined);
  assert.equal(chosen.OMEGA_STORE_KEY, "mine");
});

test("the model is the gateway when configured, else keyless echo", () => {
  assert.equal(createModel({}).live, false);
  assert.equal(createModel({}).narrativeProvider, undefined);
  const live = createModel({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL: "m", OMEGA_MODEL_API_KEY: "k" });
  assert.equal(live.live, true);
  assert.equal(live.narrativeProvider.id, live.provider.id, "the Reporter's agent names the same provider id");
  assert.equal(NARRATIVE_FIRST_BYTE_TIMEOUT_MS, 120_000);
});
