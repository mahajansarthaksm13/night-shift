// Closes the Night Shift pull requests on the fixture repository and deletes their branches,
// so the next night starts from a clean target. Only touches branches named night-shift/*.
// Usage: node --env-file=.env scripts/reset-fixture.mjs            (dry run: lists what it would do)
//        node --env-file=.env scripts/reset-fixture.mjs --apply    (closes PRs and deletes branches)
const token = process.env.GITHUB_TOKEN;
const repo = process.env.TARGET_GITHUB_REPO;
const apply = process.argv.includes("--apply");
const BRANCH_PREFIX = "night-shift/";

if (!token || !repo || token.includes("<") || repo.includes("<")) {
  console.error("Set GITHUB_TOKEN and TARGET_GITHUB_REPO in .env first.");
  process.exit(1);
}

async function github(method, path, body) {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok && response.status !== 422) {
    throw new Error(`${method} ${path} failed: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? null : response.json();
}

const pulls = await github("GET", "/pulls?state=open&per_page=100");
const ours = pulls.filter((pr) => pr.head.ref.startsWith(BRANCH_PREFIX) && pr.head.repo?.full_name === repo);
const refs = await github("GET", `/git/matching-refs/heads/${BRANCH_PREFIX}`);
const branches = refs.map((ref) => ref.ref.replace("refs/heads/", ""));

console.log(`${apply ? "Applying" : "Dry run"} on ${repo}: ${ours.length} open PR(s), ${branches.length} branch(es) under ${BRANCH_PREFIX}`);
for (const pr of ours) {
  console.log(`  close PR #${pr.number} ${pr.title}`);
  if (apply) await github("PATCH", `/pulls/${pr.number}`, { state: "closed" });
}
for (const branch of branches) {
  console.log(`  delete branch ${branch}`);
  if (apply) await github("DELETE", `/git/refs/heads/${branch}`);
}
if (!apply) console.log("Nothing changed. Run again with --apply to do it.");
