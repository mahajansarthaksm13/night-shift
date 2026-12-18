/** Git and npm helpers that run in the target repository through the injected command runner. */

export function branchName(prefix, name, target) {
  const slug = `${name.replace(/^@/, "")}-${target}`.replaceAll(/[^A-Za-z0-9._-]+/g, "-");
  return `${prefix}${slug}`;
}

export function tail(text, limit = 6000) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(-limit) : value;
}

export function git(ctx, args, options = {}) {
  return ctx.exec.run("git", args, { cwd: ctx.config.targetDir, ...options });
}

export function npm(ctx, args, options = {}) {
  return ctx.exec.run("npm", args, { cwd: ctx.config.targetDir, ...options });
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
