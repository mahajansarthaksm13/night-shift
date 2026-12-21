# Night Shift Dependency Doctor

Four [Omega](https://github.com/future-agi/omega) agents work through the night on a Node repository you own.
They upgrade its outdated npm dependencies one at a time and gate every upgrade on the tests **and** the
SonarQube Cloud quality gate. In the morning they leave a `MORNING_REPORT.md`. Kill the process at any
moment and start it again: it resumes from the last completed step.

## At a glance

**Demo video (3 min):** _link coming_ · **Fixture repository:** [mahajansarthaksm13/night-shift-fixture](https://github.com/mahajansarthaksm13/night-shift-fixture) · **Every PR the agents opened:** [fixture pull requests](https://github.com/mahajansarthaksm13/night-shift-fixture/pulls?q=is%3Apr)

### Two real nights, both verified

| Night | Unattended | Result | Tirion | Restarts | Evidence |
| --- | --- | --- | --- | --- | --- |
| Dec 20, 05:19 → 12:45 IST | **7h 26m** | 16 of 16 upgrades as PRs, every SonarQube gate `OK` | 3 code fixes, $0.67 | 0 | [log](evidence/night-2026-12-20/) · [report](evidence/night-2026-12-20/MORNING_REPORT.md) · [verify](evidence/night-2026-12-20/VERIFY_LOG.txt) |
| Dec 20, 23:58 → Dec 21, 07:34 IST | **7h 36m** | 15 PRs ready, 1 held for security review, 16 of 16 gates `OK` | 3 code fixes, $0.65 | **1 (pulled the plug, resumed)** | [log](evidence/night-2026-12-21/) · [report](evidence/night-2026-12-21/MORNING_REPORT.md) · [verify](evidence/night-2026-12-21/VERIFY_LOG.txt) |

`npm run verify-log` on the second night's log:

```
PASS: 1283 entries over 7h 36m; longest gap 0h 29m; 2 process(es), 1 restart(s); 0 human inputs
```

The second night was killed by closing its terminal two minutes in, after six PRs, then started again. The log shows a
second process with `resumed: true` that continued with the next package; no completed step ran twice.

### How it works

```mermaid
flowchart LR
  S["Scout<br/>npm outdated → risk-ranked queue"] --> U["Upgrader<br/>branch · install · test"]
  U -- "tests fail" --> T["Tirion, headless<br/>supervised by Omega's SubagentSupervisor<br/>inside a LocalSandbox"]
  T -- "fix, re-test" --> U
  U -- "still failing" --> H["Rolled back<br/>needs a human"]
  U -- "tests pass" --> G["Gatekeeper<br/>push · draft PR"]
  G --> Q["SonarQube Cloud<br/>PR quality gate"]
  Q --> G
  G -- "gate OK" --> R1["PR ready for review"]
  G -- "security-sensitive fix" --> R2["Draft PR<br/>needs security review"]
  R1 --> RP["Reporter<br/>MORNING_REPORT.md"]
  R2 --> RP
  H --> RP
  DB[("SQLite: Omega workflow<br/>checkpoint after every step")] -.-> U
  DB -.-> G
```

### How Tirion, Omega and SonarQube work together

- **Tirion built the project** (agents, durability layer, tests, fixture, CI) and **fixes code at runtime**:
  when an upgrade breaks the tests, the Upgrader calls Tirion headlessly to repair the source.
- **Omega runs the night.** Every per-package pipeline is an Omega workflow with a checkpoint after each
  step, so a killed process resumes where it stopped. Omega's `SubagentSupervisor` supervises every
  Tirion call (cookbook recipe 52) in a sandbox that never sees your tokens, with per-call and per-night
  cost caps.
- **SonarQube decides what ships.** A PR is marked ready only when the tests pass **and** its SonarQube
  Cloud quality gate is `OK`. This repository's own `main` branch passes its gate on every push.
- **A green build is not the last word on security.** When a Tirion fix touches sanitizing, escaping,
  auth, crypto or token code, the PR stays a draft labelled `needs security review`, even with tests and
  gate green. On the first night Tirion rebuilt `marked`'s removed sanitizer by hand: the tests passed,
  but `javascript:` links were no longer blocked. That is why this hold exists, and on the second night
  it caught the same fix.

- **Two guards a real team would ask for.** No credential reaches npm, git or the tests: child processes
  get an environment with every token removed, the GitHub token goes only to `git fetch`/`git push`, and
  upgrades install with `--ignore-scripts`. And the fixer rules are enforced in code, not just asked for:
  if a fix touches a test file or hand-edits a lockfile, those files are restored and the package goes to
  *needs a human* (`src/agents/fix-guard.mjs`).

### What a morning looks like

```
**15 PRs ready · 1 need you (1 security review) · 0 broken · 7h 36m unattended**
```

The full report lists every PR with its gate link, the source diff of each Tirion fix with its cost,
what needs you and why (with suggested next steps), the key moments of the night and the unattended proof.

## The four agents

| Agent | Job |
| --- | --- |
| **Scout** | Runs `npm outdated`, ranks upgrades by risk (patch < minor < major) and writes the work queue to SQLite. Prereleases, downgrades and non-semver versions are skipped with a reason. |
| **Upgrader** | Upgrades one package at a time on its own branch `night-shift/<pkg>-<version>`: install, test. If the tests fail, it calls **Tirion headlessly** to fix the code (up to 3 tries, each re-tested). Still failing: it rolls back and marks the package *needs human*. It keeps each dependency's specifier style: exact pins stay exact (`--save-exact`). |
| **Gatekeeper** | Pushes a passing branch and opens a **draft** PR, so the fixture's CI runs SonarQube Cloud on it. It polls the PR's quality gate through the SonarQube Cloud API and marks the PR ready for review only when the tests passed **and** the gate is `OK`. A fix that touches security-sensitive code (sanitizing, escaping, XSS, auth, crypto, tokens, or code whose comments say a human must decide) stays a draft labelled `needs security review` even then, and is listed under *Needs you*. |
| **Reporter** | Writes `MORNING_REPORT.md`, which opens with a one-line headline. Then it lists PRs ready to merge with their gate links, what needs you and why, what was skipped and why, what Tirion fixed (with the src/ diff), the night's ambiguous cases, key moments with the full timeline folded away, and the unattended proof. Times are local (`REPORT_TIME_ZONE`). |

When the queue is empty the night enters **watch mode**. Every 30 minutes it fetches the base branch
(for new commits) and re-runs the Scout (for new releases), and it polls waiting gates every 5 minutes.
It stops at `MORNING_TIME` and publishes the report. Agents never ask questions; anything ambiguous
becomes a report entry. See [PLAN.md](PLAN.md) for the design.

## Two repositories, two SonarQube Cloud projects

| Repository | What it is | SonarQube Cloud project |
| --- | --- | --- |
| **night-shift** (this repository, the submission) | The agent team. | Its own project: `sonar-project.properties` here, analysed by `.github/workflows/sonar.yml` on every push to `main` and every PR. **Its `main` branch quality gate must pass.** |
| **night-shift-fixture** ([`fixtures/night-shift-fixture/`](fixtures/night-shift-fixture/README.md), pushed as its own public repository) | The target the agents upgrade: 16 outdated dependencies, a real test suite, 3 planted breaking upgrades. | A separate project with its own `sonar-project.properties` and workflow. The Gatekeeper reads **this** project's PR gates. |

The `fixtures/` folder is excluded from this project's analysis and lint; the fixture is analysed in its
own repository.

## Setup

Requirements: Node.js 22.18 or newer (24 recommended), git, and Tirion on `PATH` for the code fixer.

1. **This project**
   ```sh
   npm ci
   npm run check        # lint (ESLint + SonarJS rules) and tests
   ```
2. **The fixture repository.** Push `fixtures/night-shift-fixture/` to a new public GitHub repository
   (for example `<you>/night-shift-fixture`). Then clone it **outside this project**, and outside your
   home folder's root:
   ```sh
   git clone https://github.com/<you>/night-shift-fixture ../night-shift-fixture
   cd ../night-shift-fixture && npm ci && npm test
   ```
3. **SonarQube Cloud, twice.** On sonarcloud.io, import both repositories as two projects. For each one:
   - put its organization and project key in that repository's `sonar-project.properties`;
   - add a `SONAR_TOKEN` repository secret;
   - turn off Automatic Analysis, because the GitHub workflow runs the scan with coverage.
4. **A fine-grained GitHub token** for the Gatekeeper, scoped **only to the fixture repository**, with
   *Contents: Read and write* and *Pull requests: Read and write*.
5. **Configure.** Copy `.env.example` to `.env` and fill it in. `.env` is git-ignored; never commit it.
   `GITHUB_TOKEN`, `SONAR_TOKEN` and `OMEGA_MODEL_API_KEY` are redacted from the run log.
6. **Tirion.** Check that Tirion runs headlessly in the fixture checkout and has a provider set up:
   ```sh
   tirion -C ../night-shift-fixture doctor
   ```

## Run

```sh
npm start              # runs or resumes tonight's shift until MORNING_TIME
npm run verify-log     # checks the newest runs/<night>.jsonl proves an unattended night
```

Start it in the evening, from cron, Task Scheduler or a terminal you leave open. `npm start` resumes an
unfinished night; after a night's report it starts a new night. Every step is printed as it is logged.

**Pull-the-plug test.** Kill the process at any point (`kill -9`, Task Manager, a power cut) and run
`npm start` again. The night continues from its last completed step: completed upgrades, PRs and
Scout passes are not repeated. Only the step that was running at the kill runs again, as recipe 39
describes. `test/pull-the-plug.test.mjs` does this automatically: it SIGKILLs a night while a test step
is running, restarts it, and checks every count.

## The Tirion code fixer

Each fix attempt runs one headless Tirion turn, supervised by Omega as in cookbook recipe 52: a
`createShellSubagentProfile` launch profile, a `LocalSandbox` rooted at the fixture checkout with
`inheritEnv: false` (your tokens never reach Tirion; `TIRION_PASS_ENV` adds variables it needs), and a
`SubagentSupervisor` that records each attempt in `state/tirion-sessions.json`. PLAN.md lists which
safeguards Omega enforces and which stay in our wrapper, and why. The command line:

```
tirion -C <fixture checkout> --prompt - --mode build --access workspace --shell-sandbox required
       --prompt-permission-mode fail-on-ask --format result-json --timeout 600
       --output-last-message <tmp file> --no-subagents --no-memory-auto-save --quiet
       --extra-instructions "<fixer rules>"
```

- **Where it runs.** The working directory and `-C` are always the fixture checkout. Before each call
  the Upgrader refuses a directory that is inside this project, is your home folder or contains it, or
  is not the root of a git checkout.
- **Permissions.** `--access workspace` lets Tirion edit files inside the checkout without asking.
  `--prompt-permission-mode fail-on-ask` turns every request that would need approval into a failed
  call instead of a prompt, so the fixer never waits for a person. Those requests are network access,
  writes outside the checkout and unsandboxed commands. No `full` access and no `auto-approve-ask`.
  `--shell-sandbox required` refuses commands Tirion cannot sandbox.
- **Rules given to Tirion:**
  - change only source code;
  - no edits to tests or lockfiles;
  - no downgrades, no new dependencies, no network;
  - if the fix needs a product or security decision, change nothing and explain why.
- **Time and cost.** Each call has a 10-minute `--timeout` (`TIRION_TIMEOUT_MINUTES`) and a per-call
  cost cap (`TIRION_SESSION_COST_CAP_USD`). That cap is set to the smaller of `TIRION_CALL_COST_CAP_USD`
  and what is left of `TIRION_NIGHT_COST_CAP_USD`.
  - The cost is read from the result-json, or else from `tirion sessions show <id> --json`.
  - A call whose cost Tirion doesn't report is charged its whole budget.
  - Once the night's cap is reached, Tirion is not called again that night, and the report says so.
- **Logging.** Every call is logged as `tirion.call.started` and `tirion.call.finished`, with its exit
  code, outcome, session id, cost, duration and the number of changed files.
- **Verdict.** Tirion can end `incomplete` (`recovery_exhausted`) even when its fix works, because its
  own in-sandbox test check failed. The Upgrader's own test run decides: a fix after which our tests
  pass is recorded as "fixed (tests verified by Gatekeeper)" and logged as `fix.verified`.

`FIXER_ENGINE=omega` uses an Omega agent with file tools confined to the checkout instead. It needs
`OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY`. `FIXER_ENGINE=off` makes no fix attempts.

## Durability: how a restart resumes

- **State.** All state is in SQLite (`STATE_DB`, using Node's built-in `node:sqlite` in WAL mode):
  - the night (phase, deadline, next watch check, base commit, Tirion spend);
  - the queue;
  - a journal of completed steps;
  - the latest Omega workflow checkpoint of every Scout pass, upgrade and PR opening.
- **Checkpoints.** Each per-package pipeline is an Omega workflow (`defineWorkflow` + `AgentWorkflowRunner`):
  `prepare_branch → install → test_0 → fix_1 → test_1 → fix_2 → test_2 → fix_3 → test_3 → settle`.
  The runner awaits the `workflow.checkpointed` event, so each step's checkpoint is in SQLite before the
  next step starts.
  - On restart, an unfinished workflow continues with `runner.resume(...)`.
  - A finished workflow is not run again.
- **Idempotent steps.** Every tool step is safe to repeat, because the step that was running at the
  kill runs again:
  - `git checkout -B` recreates the branch;
  - a PR is reused if it is already open;
  - an empty commit is skipped;
  - gate polling only reads.
- **The run log** (`runs/<night>.jsonl`): one JSON line per step with `ts`, `seq`, `pid`, `agent`,
  `step` and `event`. Writes are synchronous, and a line torn by a kill is closed on restart.
  `npm run verify-log` checks four things and exits non-zero when one fails:
  - the log spans 6+ hours;
  - no gap between entries is longer than 35 minutes (watch mode writes a heartbeat on every wake);
  - timestamps never go backwards;
  - nothing recorded human input.

## Checks

| Command | What it does |
| --- | --- |
| `npm run lint` | ESLint with `eslint-plugin-sonarjs` (recommended rules). Run it before every commit. |
| `npm test` | All tests, including the pull-the-plug test. No network, keys or Tirion needed. |
| `npm run test:coverage` | Tests plus `coverage/lcov.info` for SonarQube Cloud. |

CI (`.github/workflows/sonar.yml`) runs lint, then coverage, then `SonarSource/sonarqube-scan-action@v9.0.0`
with `SONAR_TOKEN` from repository secrets.

## Packages

Only `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` are installed. Never
install anything from the `@omega/*` npm scope: it belongs to an unrelated party. The Omega cookbook
recipes this project follows (39 crash-safe workflow, 41 nightly scheduled agent) still import
`@omega/core`; here those imports are `@future-agi/omega-core`.

## Resetting the fixture between nights

`scripts/reset-fixture.mjs` closes the open Night Shift pull requests on the fixture repository and deletes
their `night-shift/*` branches, so the next night starts from a clean target. It only touches branches under
`night-shift/`.

```sh
node --env-file=.env scripts/reset-fixture.mjs           # dry run: lists what it would do
node --env-file=.env scripts/reset-fixture.mjs --apply   # closes the PRs and deletes the branches
```

## Tools used to build this

- **Tirion** (Sonar's coding agent) built the project: the agents, the durability layer, the tests, the
  fixture repository and the CI setup.
- **Claude** (Anthropic) was used for review and planning; it did not write the agents or their tests.
