import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCliArgs } from "../src/index.js";

test("defaults when no flags are given", () => {
  assert.deepEqual(parseCliArgs([]), { port: 3000, host: "127.0.0.1", verbose: false });
});

test("reads every flag", () => {
  assert.deepEqual(parseCliArgs(["--port", "8080", "-H", "0.0.0.0", "--verbose"]), {
    port: 8080,
    host: "0.0.0.0",
    verbose: true
  });
});
