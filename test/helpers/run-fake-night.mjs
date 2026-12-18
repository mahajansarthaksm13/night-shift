// Runs one night against the scripted environment in process.argv[2]; used by the pull-the-plug test.
import { echoModel } from "@future-agi/omega-core";
import { runNight } from "../../src/night-shift.mjs";
import { StateStore } from "../../src/store.mjs";
import { createFakeExec, fakeClock, OUTDATED, testConfig } from "./fake-env.mjs";

const dir = process.argv[2];
const hang = process.env.NS_TEST_HANG;
const config = testConfig(dir);
const store = new StateStore(config.stateDb);
const exec = createFakeExec(dir, {
  outdated: OUTDATED,
  behavior: { alpha: "pass", beta: hang === "beta" ? "hang" : "pass", gamma: "fail" }
});
const result = await runNight({
  config,
  store,
  exec,
  model: { provider: echoModel(), live: false },
  clock: fakeClock(process.env.NS_TEST_START ?? "2026-12-19T22:00:00"),
  fetch: undefined,
  github: undefined,
  echo: false
});
store.close();
process.stdout.write(JSON.stringify(result));
