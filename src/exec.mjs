import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const OUTPUT_LIMIT = 200_000;

/** Finds npm's own CLI script so npm runs through node, with no shell, on every platform. */
export function findNpmCli(env = process.env, execPath = process.execPath) {
  const candidates = [
    env.npm_execpath,
    join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  ];
  return candidates.find((candidate) => candidate?.endsWith("npm-cli.js") && existsSync(candidate));
}

/** Variable names that hold credentials: tokens, secrets, passwords, API keys and other `*_KEY`s. */
const SECRET_NAME = /token|secret|passw(?:or)?d|api[_-]?key|(?:^|[_-])key$|credential/i;
/** Shorter values cannot be real credentials, and matching them would strip ordinary variables. */
const MIN_SECRET_LENGTH = 8;

/**
 * The environment a child process gets: `env` without any variable whose name looks like a
 * credential, and without any variable whose value contains one of `secrets` (a token copied into
 * an innocently named variable). An upgraded package's install scripts and tests run with this.
 */
export function childEnv(env, secrets = []) {
  const values = secrets.filter((secret) => typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH);
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) => value !== undefined && !SECRET_NAME.test(key) && !values.some((secret) => String(value).includes(secret))
    )
  );
}

function keepTail(text) {
  return text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text;
}

/**
 * Runs commands without a shell, so arguments are never re-parsed. `run` never throws for a
 * failing command: it resolves `{ code, stdout, stderr, timedOut }`, with code 127 when the program
 * could not start. Every child gets `childEnv(env, secrets)`: no credential reaches npm, git or the
 * code they run. A call's own `env` is added after that filter and is the only way a credential
 * reaches a child: the GitHub token goes to `git fetch`/`git push` that way, through `gitAuthEnv`.
 * `input` is written to the command's stdin.
 */
export function createExec({ npmCli = findNpmCli(), env = process.env, secrets = [] } = {}) {
  function resolveProgram(command, args) {
    if (command === "npm" && npmCli) return [process.execPath, [npmCli, ...args]];
    return [command, args];
  }

  function run(command, args, { cwd, timeoutMs = 600_000, env: extraEnv, input } = {}) {
    const [program, programArgs] = resolveProgram(command, args);
    return new Promise((resolveRun) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const child = spawn(program, programArgs, {
        cwd,
        // Filtered on every call, so a variable set after start-up (OMEGA_STORE_KEY) is caught too.
        env: { ...childEnv(env, secrets), ...extraEnv },
        windowsHide: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
      });
      if (input !== undefined) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(input);
      }
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (chunk) => {
        stdout = keepTail(stdout + chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr = keepTail(stderr + chunk);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolveRun({ code: 127, stdout, stderr: `${stderr}${error.message}`, timedOut });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code: code ?? 1, stdout, stderr, timedOut });
      });
    });
  }

  return { run };
}
