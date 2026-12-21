import { dirname } from "node:path";
import { configProblems, loadConfig } from "./config.mjs";
import { systemClock } from "./clock.mjs";
import { createExec } from "./exec.mjs";
import { createGithub } from "./github.mjs";
import { createModel } from "./model.mjs";
import { ensureOmegaStoreKey } from "./omega-store-key.mjs";
import { runNight } from "./night-shift.mjs";
import { StateStore } from "./store.mjs";

const config = loadConfig();
const problems = configProblems(config);
if (problems.length > 0) {
  console.error(`Night Shift cannot start:\n- ${problems.join("\n- ")}\nSee .env.example.`);
  process.exit(2);
}

// The key for Omega's encrypted Tirion session store lives with the night's state, not in ~/.omega.
ensureOmegaStoreKey(dirname(config.stateDb));

const store = new StateStore(config.stateDb);
const github = config.github.token && config.github.repo ? createGithub(config.github) : undefined;
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => controller.abort());
}

try {
  const result = await runNight(
    { config, store, exec: createExec({ secrets: config.secrets }), model: createModel(), clock: systemClock, fetch: globalThis.fetch, github, echo: true },
    { signal: controller.signal }
  );
  if (result.phase === "done") console.log(`\n${result.reportStep?.result?.headline ?? ""}\nReport: ${config.reportPath}`);
  else console.log(`\nStopped in phase "${result.phase}". Run again to resume night ${result.nightId}.`);
} finally {
  store.close();
}
