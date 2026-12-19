/** Git and npm helpers that run in the target repository through the injected command runner. */
import { gitAuthEnv } from "./github.mjs";

export function branchName(prefix, name, target) {
  const slug = `${name.replace(/^@/, "")}-${target}`.replaceAll(/[^A-Za-z0-9._-]+/g, "-");
  return `${prefix}${slug}`;
}

export function tail(text, limit = 6000) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(-limit) : value;
}

/**
 * The start of `text`, whitespace collapsed, cut on a word boundary to at most `limit` characters
 * with an ellipsis: the opposite of `tail`, for messages whose point is in their first sentence.
 */
export function headWords(text, limit = 600) {
  const value = String(text ?? "").replaceAll(/\s+/g, " ").trim();
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  const kept = space > limit / 2 ? cut.slice(0, space) : cut;
  let end = kept.length;
  while (end > 0 && " ,;:.".includes(kept[end - 1])) end -= 1;
  return `${kept.slice(0, end)}…`;
}

export function git(ctx, args, options = {}) {
  return ctx.exec.run("git", args, { cwd: ctx.config.targetDir, ...options });
}

export function npm(ctx, args, options = {}) {
  return ctx.exec.run("npm", args, { cwd: ctx.config.targetDir, ...options });
}

/**
 * `git fetch --prune <remote>`: updates every remote-tracking ref and drops the ones whose branch was
 * deleted on the remote. A stale tracking ref makes `push --force-with-lease` refuse ("stale info").
 */
export function fetchPrune(ctx) {
  const env = ctx.config.github?.token ? gitAuthEnv(ctx.config.github.token) : {};
  return git(ctx, ["fetch", "--prune", ctx.config.remote], { env, timeoutMs: 300_000 });
}

export async function gitOk(ctx, args) {
  const result = await git(ctx, args);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.code}): ${tail(result.stderr, 500)}`);
  }
  return result.stdout.trim();
}

export async function isClean(ctx) {
  const result = await git(ctx, ["status", "--porcelain"]);
  return result.code === 0 && result.stdout.trim() === "";
}

/** The commit the base branch points at: the remote-tracking branch when there is one. */
export async function baseSha(ctx) {
  const { remote, baseBranch } = ctx.config;
  const remoteRef = await git(ctx, ["rev-parse", "--verify", "--quiet", `${remote}/${baseBranch}`]);
  if (remoteRef.code === 0 && remoteRef.stdout.trim()) return remoteRef.stdout.trim();
  return gitOk(ctx, ["rev-parse", "--verify", baseBranch]);
}

/** Puts the work tree back on the base branch, dropping whatever the night changed in it. */
export async function returnToBase(ctx) {
  await git(ctx, ["reset", "--hard"]);
  await gitOk(ctx, ["checkout", ctx.config.baseBranch]);
}
