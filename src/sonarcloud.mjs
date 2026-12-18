/** Link to a pull request's analysis in SonarQube Cloud. */
export function gateUrl({ hostUrl, projectKey }, pullRequest) {
  const query = new URLSearchParams({ id: projectKey, pullRequest: String(pullRequest) });
  return `${hostUrl}/summary/new_code?${query}`;
}

export function sonarConfigured(sonar) {
  return Boolean(sonar.projectKey && sonar.token);
}

/**
 * The quality gate of one pull request's analysis: `OK`, `ERROR`, or `PENDING` while SonarQube
 * Cloud has no analysis for it yet. Failed conditions are returned for the report.
 */
export async function pullRequestGate(sonar, pullRequest, fetch = globalThis.fetch) {
  const query = new URLSearchParams({ projectKey: sonar.projectKey, pullRequest: String(pullRequest) });
  const response = await fetch(`${sonar.hostUrl}/api/qualitygates/project_status?${query}`, {
    headers: { Authorization: `Bearer ${sonar.token}` }
  });
  if (response.status === 404) return { status: "PENDING", conditions: [] };
  if (!response.ok) throw new Error(`SonarQube Cloud gate request failed: ${response.status}`);
  const { projectStatus } = await response.json();
  const conditions = (projectStatus?.conditions ?? [])
    .filter((condition) => condition.status === "ERROR")
    .map(({ metricKey, actualValue, errorThreshold, comparator }) => ({ metricKey, actualValue, errorThreshold, comparator }));
  const status = projectStatus?.status;
  if (status === "OK" || status === "ERROR") return { status, conditions };
  // NONE: the PR has not been analysed yet. WARN no longer exists in SonarQube Cloud; treat it as not green.
  return { status: status === "WARN" ? "ERROR" : "PENDING", conditions };
}
