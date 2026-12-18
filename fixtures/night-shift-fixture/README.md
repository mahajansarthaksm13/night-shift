# night-shift-fixture

The target repository for the [Night Shift Dependency Doctor](../../README.md). Push this folder as its
own public GitHub repository; the Night Shift works on a clone of it.

- 16 real npm dependencies, pinned to outdated versions (exact versions, no `^`).
- A real `node --test` suite (19 tests) with lcov coverage: `npm test`, `npm run test:coverage`.
- Its own SonarQube Cloud project: `sonar-project.properties` and `.github/workflows/sonar.yml`.

## Planted upgrades

Checked one at a time against the latest releases (December 2026): 13 upgrades pass as they are, 3 break.

| Upgrade | What breaks | Expected outcome |
| --- | --- | --- |
| `commander` 6.2.1 → 15.x | Option values are no longer properties of the command (`program.port`); they come from `program.opts()`. `cli.test.js` fails. | A small code fix in `src/cli.js`: the fixer should get it. |
| `ajv` 6.12.6 → 8.x | `dataPath` (".age") became `instancePath` ("/age"). `validate.test.js` fails. | A small code fix in `src/validate.js`: the fixer should get it. |
| `marked` 4.3.0 → 18.x | The `sanitize` option was removed, so user-written `<script>` passes through. The XSS test fails. | Needs a sanitizer dependency and a security decision: the fixer is told not to add dependencies, so this should end as **needs human**. |

## Set up

```sh
npm ci
npm test
```

Create a SonarQube Cloud project for this repository (separate from the night-shift project), put its
organization and key in `sonar-project.properties`, and add `SONAR_TOKEN` as a repository secret. Pull
requests from branches of this repository are analysed by the workflow, which is what the Gatekeeper
waits for.
