import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSettings, mapLimited, toYaml } from "../src/index.js";

test("YAML settings override .env settings", () => {
  const settings = loadSettings({ envText: "PORT=3000\nNAME=fixture\n", yamlText: "PORT: 8080\nfeatures:\n  - search\n" });
  assert.deepEqual(settings, { PORT: 8080, NAME: "fixture", features: ["search"] });
});

test("settings serialize to YAML", () => {
  assert.equal(toYaml({ port: 8080, tags: ["a"] }), "port: 8080\ntags:\n  - a\n");
});

test("mapLimited keeps order and the concurrency limit", async () => {
  let running = 0;
  let peak = 0;
  const results = await mapLimited([30, 10, 20, 5], 2, async (delay) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, delay));
    running -= 1;
    return delay * 2;
  });
  assert.deepEqual(results, [60, 20, 40, 10]);
  assert.equal(peak, 2);
});
