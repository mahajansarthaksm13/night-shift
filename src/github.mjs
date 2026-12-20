/**
 * The GitHub calls the Gatekeeper makes, with a fine-grained token scoped to the fixture repo
 * (contents and pull requests read/write). The token goes in a header, never in a URL or argument.
 */
export function createGithub({ token, repo, apiUrl = "https://api.github.com", fetch = globalThis.fetch }) {
  const [owner] = String(repo).split("/");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "night-shift-dependency-doctor"
  };

  async function request(method, path, body) {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(`GitHub ${method} ${path} failed: ${response.status} ${data?.message ?? ""}`.trim());
    return data;
  }

  return {
    async findOpenPullRequest(branch) {
      const query = new URLSearchParams({ head: `${owner}:${branch}`, state: "open" });
      const pulls = await request("GET", `/repos/${repo}/pulls?${query}`);
      return pulls[0];
    },
    createDraftPullRequest({ branch, base, title, body }) {
      return request("POST", `/repos/${repo}/pulls`, { head: branch, base, title, body, draft: true });
    },
    /** Adds labels to a PR (PRs are issues to this endpoint); GitHub creates a label that does not exist yet. */
    addLabels(number, labels) {
      return request("POST", `/repos/${repo}/issues/${number}/labels`, { labels });
    },
    getPullRequest(number) {
      return request("GET", `/repos/${repo}/pulls/${number}`);
    },
    async markReadyForReview(nodeId) {
      const query = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";
      const result = await request("POST", "/graphql", { query, variables: { id: nodeId } });
      if (result?.errors?.length) throw new Error(`GitHub GraphQL failed: ${result.errors[0].message}`);
      return result;
    }
  };
}

/**
 * Environment for one `git push` that authenticates with the token through git's own config
 * variables, so the token is never in the command line or the remote URL.
 */
export function gitAuthEnv(token, host = "github.com") {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
  };
}
