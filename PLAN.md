# Night Shift Dependency Doctor: plan

## Goal

Four Omega agents work unattended overnight on a target Node repository that you own: the
`night-shift-fixture` repository. They upgrade outdated npm dependencies one at a time and gate each
upgrade on its tests and on the SonarQube Cloud quality gate. In the morning they leave a
`MORNING_REPORT.md`. Killing the process at any moment and starting it again resumes from the last
completed step.

Reference recipes (github.com/future-agi/omega):

- `examples/cookbook/39-crash-safe-workflow`: `defineWorkflow` + `AgentWorkflowRunner`, plus an
  `onEvent` saver that persists every `workflow.checkpointed` event before the next superstep, and
  `runner.resume(workflow, input, { checkpoint })` after a crash. Here the saver writes to SQLite.
- `examples/cookbook/41-nightly-scheduled-agent`: the schedule's state lives on disk, so a restart
  neither repeats nor skips work. Here the night's deadline, next watch check and phase are in SQLite.

The recipes import `@omega/core`. This project imports only `@future-agi/omega-*`, because the
`@omega/*` npm scope belongs to an unrelated party.

## Agents

| Agent | Omega pieces | What it does |
| --- | --- | --- |
| Scout | `agent()` + workflow `scout` (tool steps) | `npm outdated --json --long`, ranks risk patch < minor < major (below 1.0 one level riskier), and queues items in SQLite. Prerelease, downgrade, non-semver and not-installed items are skipped with a reason. |
| Upgrader | `agent()` + workflow `upgrade` (tool steps) | One package per branch `night-shift/<pkg>-<version>`: bump, install, test. On failure, **Tirion** runs headlessly as the code fixer (max 3 tries, each its own checkpointed step and re-test; it must also update any nearby comment its change makes untrue). Still failing: roll back and mark `needs_human`. The install keeps the dependency's specifier style: an exact pin is installed with `--save-exact`, `~`/`^` ranges with `--save-prefix`. A fix whose src/ diff, or the 20 lines above / 5 below each change, touches sanitize/escape/XSS/auth/crypto/token code or a comment saying a human must decide is marked for **security review** (`src/security-review.mjs`). |
| Gatekeeper | `agent()` + workflow `gate` (tool steps) + polling | Pushes the branch with `GITHUB_TOKEN` (git config variables, never the command line) and opens a **draft** PR through the GitHub REST API. The fixture's CI analyses the PR in SonarQube Cloud; the Gatekeeper polls `api/qualitygates/project_status?pullRequest=N` and marks the PR ready (GraphQL `markPullRequestReadyForReview`) only when tests passed **and** the gate is `OK`. A red gate, no result within `GATE_TIMEOUT_MINUTES`, or a missing config leaves the PR a draft, with a report entry. A fix marked for security review gets the `needs security review` label and **stays a draft even when tests and the gate pass** (status `security_review`, under Needs you and counted in the headline). |
| Reporter | `agent()` for an optional narrative + deterministic Markdown | `MORNING_REPORT.md` opens with a one-line headline, e.g. `5 PRs ready · 2 need you · 0 broken · 6h 41m unattended`. Then: an optional model-written "In short" narrative (with `OMEGA_MODEL_*` set), summary, PRs ready to merge with each PR's SonarQube gate link (one table), fixed overnight by Tirion (src/ diff, cost, duration, what was verified), needs you (the full reason from its start, plus suggested next steps), skipped by the Scout, ambiguous cases, about 8 key moments with the full timeline folded in `<details>`, and the unattended proof (span, largest gap, restarts, human inputs). All times are local (`REPORT_TIME_ZONE`, e.g. "1:51 PM IST"). The narrative must be at most 4 sentences and 80 words of plain prose, quoting errors exactly and naming a repeated error once with its count; a reply that breaks these limits is replaced by a deterministic one-paragraph summary (`narrative.rejected` in the run log). |

How the headline counts:

- **need you**: needs_human, gate failed, gate timed out or unknown, committed locally, or unfinished by morning.
- **broken**: an agent's own workflow failed.
- **unattended**: the span of the run log.

Agents never ask questions. The Tirion fixer runs with `fail-on-ask`; nothing reads stdin, and every
ambiguous case becomes a report entry (the `notes` table).

## Tirion as the fixer

Tirion has a headless mode (`tirion --prompt`), so the Upgrader's fix step calls it. **Omega supervises
it** with the CLI-agent pattern of cookbook recipe 52 and the how-to *Supervise CLI coding agents*:

- `createShellSubagentProfile` describes the launch: command, arguments, the cost-cap variable and a
  time limit. The fix prompt is the session's task, written to Tirion's stdin (`--prompt -`).
- `LocalSandbox({ root: <fixture checkout>, inheritEnv: false, secretEnv, commandAllowlist })` runs
  it: the working directory is the checkout, only `PATH`, `HOME`, the temp variables and the names in
  `TIRION_PASS_ENV` (Tirion's own config folders) reach it, so `GITHUB_TOKEN`, `SONAR_TOKEN` and the
  Omega model key never do, and only the Tirion binary may run.
- `SubagentSupervisor` with a `FileSubagentSessionStore` (`state/tirion-sessions.json`) and a fixed
  `supervisorId` runs each attempt as a session (`start`, then `wait`). After a crash, the next call's
  `sweepStaleSessions()` marks the dead process's session failed. The store is encrypted with Omega's
  store key. Omega would create that key in `~/.omega` through a hard link, which some drives and
  sandboxes refuse, so `npm start` keeps one in `state/omega-store.key` and passes it as `OMEGA_STORE_KEY`.

What recipe 52 cannot express, so our wrapper keeps it:

| Safeguard | Why it stays ours |
| --- | --- |
| `fail-on-ask`, `--access workspace`, `--shell-sandbox required` | The Omega sandbox confines *how Tirion is started*. It cannot confine what Tirion's own tools do: `confineShell` enforces writes only on macOS (and Linux mounts), not on Windows. Tirion's own flags are the write and approval boundary, so they stay in the profile's arguments. |
| Workspace only in the fixture dir | `LocalSandbox` accepts any root. `workdirProblem()` refuses a root inside this project, the home folder or a folder containing it, or a non-git-root, before the supervisor starts. |
| Timeout | Both: Tirion's `--timeout` (10 min) stops it cleanly and still writes its result; the profile's `timeoutMs` (that plus a minute) is the supervisor's kill backstop. |
| Per-call and per-night cost caps | Omega's spend budgets count Omega's own model calls, not a foreign CLI's provider spend. The per-call cap goes to Tirion as `TIRION_SESSION_COST_CAP_USD`; the cost is read from result-json and the night's total kept in SQLite. |
| Run-log events | The supervisor writes trace events to a `TraceSink`, not our JSONL run log. We write `tirion.call.started` / `tirion.call.finished` around `start`/`wait`, with the supervisor's session id. |
| Crash-resume of the step | The session store records sessions; resuming the night's step is still our SQLite checkpoint. |

**Why Tirion says `incomplete` for a fix that works.** In the real night's result-json the fix runs end
with `exit_code: 1`, `exit_classification: "incomplete"`, `outcome: { status: "incomplete", reason:
"recovery_exhausted" }`, and stderr says *the check `shell: npm test` still fails ... with no file changed
since*. Tirion grades its own edit by running `npm test` inside its shell sandbox, and there that check
failed, though the same tests pass 19/19 when the Upgrader runs them outside it (reproduced on a copy of
the fixture with commander 15). So Tirion's verdict is not the judge: the Upgrader's own test run is.
When it passes after a fix, the fix is recorded as `fixed (tests verified by Gatekeeper)` and logged as
`fix.verified`, with Tirion's own outcome kept beside it.

- **Command:** `tirion -C <fixture checkout> --prompt - --mode build --access workspace --shell-sandbox required --prompt-permission-mode fail-on-ask --format result-json --timeout 600 ...`
- **Edits without prompts:** workspace access allows file edits in the checkout without asking. Any
  request that would need approval fails the call instead of prompting. There is no `full` access and
  no `auto-approve-ask`.
- **Working directory:** the fixture checkout only. A directory inside this project, the home folder or
  a folder containing it, or a non-git-root is refused before the call.
- **Cost:** a per-call cap (`TIRION_SESSION_COST_CAP_USD`) and a per-night cap
  (`TIRION_NIGHT_COST_CAP_USD`). Cost is parsed from result-json, or else from `tirion sessions show`.
  An unknown cost is charged the call's whole budget. When the cap is hit, no more calls are made that
  night, and the report gets an entry.
- **Logging:** each call is logged (`tirion.call.started` / `tirion.call.finished` with exit, outcome,
  cost and duration).
- **Alternatives:** `FIXER_ENGINE=omega` (an Omega agent with confined file tools on `OMEGA_MODEL_*`) or `off`.

## Durability

- **SQLite:** `node:sqlite` (built into Node 22.18+, no native addon) in WAL mode, with synchronous
  writes. Tables:
  - `nights`: phase, deadline, next check, base sha, Tirion spend;
  - `queue`;
  - `steps`: the journal of completed orchestration steps;
  - `checkpoints`: the latest Omega checkpoint per workflow key;
  - `notes`.
- **Orchestration steps** (preflight, watch checks, report) run through `store.step(key, fn)`: a
  completed key returns its saved result.
- **Per-package workflows** save each checkpoint in `onEvent` before the next superstep. An unfinished
  one is resumed with `runner.resume`; a finished one is not re-run.
- **Tool steps are idempotent,** because the step running at the kill runs again: `git checkout -B`,
  reuse an open PR, skip an empty commit, and read-only gate polls.

## Night loop

1. **Preflight**, once per night. The checkout must be outside this project and clean. Then it checks
   out the base branch, runs `git fetch --prune <remote>` (the Gatekeeper runs it again before each
   push, because a tracking ref left by a branch deleted on GitHub makes `--force-with-lease` refuse
   with "stale info"), records the base sha, and runs `npm ci` and `npm test` on the base
   branch. Any failure becomes a report entry, and the night goes straight to the report.
2. **Scout**, then each item in risk order: upgrade, then (if the tests passed) gate.
3. **Watch mode** when the queue is empty, every `WATCH_INTERVAL_MINUTES` (30):
   - fetch the base branch, fast-forward and `npm ci` if it moved;
   - re-run the Scout and process any new items;
   - poll gates every `GATE_POLL_MINUTES`;
   - write a heartbeat on every wake.
4. At `MORNING_TIME` (computed once per night and stored), the Reporter publishes the report.

## Run log

`runs/<nightId>.jsonl`: one JSON object per line, with `ts`, `seq`, `pid`, `agent`, `step`, `event` and
data. Secret-named keys and known secret values (GitHub, Sonar and model tokens) are redacted. A line
torn by a kill is closed on restart. `npm run verify-log` checks:

- 6h+ span;
- no gap over 35 minutes;
- monotonic timestamps;
- zero human inputs;
- the restart count.

## Repositories and SonarQube Cloud

- **night-shift** (this repository, the submission) has its own SonarQube Cloud project:
  - `.github/workflows/sonar.yml` runs on push to `main` and on PRs, with lint → lcov coverage →
    `SonarSource/sonarqube-scan-action@v9.0.0`, and `SONAR_TOKEN` from secrets;
  - `fixtures/**` is excluded;
  - its main-branch quality gate must pass.
- **night-shift-fixture** (`fixtures/night-shift-fixture/`, pushed as its own public repository) has a
  separate SonarQube Cloud project, its own workflow and properties.
  - 16 real dependencies pinned to outdated versions, and 19 `node --test` tests with lcov coverage.
  - Each upgrade was checked alone against the latest releases: 13 pass. 3 planted breaks fail:
    - `commander` 6 → 15 (options via `opts()`): a fixable code change;
    - `ajv` 6 → 8 (`dataPath` → `instancePath`): a fixable code change;
    - `marked` 4 → 18 (`sanitize` removed): needs a sanitizer dependency and a security decision, so
      it should end as needs human.
- Local early check: `eslint-plugin-sonarjs` through `npm run lint`, before every commit.

## Tests

`node --test`:

- semver and Scout ranking;
- the store and step journal;
- run-log redaction and torn lines;
- config;
- the Tirion fixer, through a scripted `tirion` (arguments, cwd, cost, cost cap, refused work directories);
- the Gatekeeper (green, red and silent gates; the token never in arguments or logs);
- the Reporter (headline, gate links);
- in-process nights (dirty checkout, watch mode with a base-branch move and gate polling, abort and resume);
- the **pull-the-plug test**: it SIGKILLs a child process mid-step, restarts it, and checks that
  completed steps ran once, the interrupted step ran again, and the log verifies across the restart.
