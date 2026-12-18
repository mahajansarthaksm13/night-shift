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

function keepTail(text) {
  return text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text;
}

/**
 * Runs commands without a shell, so arguments are never re-parsed. `run` never throws for a
 * failing command: it resolves `{ code, stdout, stderr, timedOut }`, with code 127 when the program
 * could not start. `env` adds variables for one call (secrets go here, never into arguments), and
 * `input` is written to the command's stdin.
 */
export function createExec({ npmCli = findNpmCli(), env = process.env } = {}) {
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
        env: { ...env, ...extraEnv },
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
