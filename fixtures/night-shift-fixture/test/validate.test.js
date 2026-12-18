import assert from "node:assert/strict";
import { test } from "node:test";
import { validateUser } from "../src/index.js";

test("accepts a complete user", () => {
  assert.deepEqual(validateUser({ name: "Ada", age: 36, role: "admin" }), { valid: true, errors: [] });
});

test("names the field with the wrong type", () => {
  const result = validateUser({ name: "Ada", age: 36.5, role: "member" });
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors, [{ field: "age", keyword: "type" }]);
});

test("names every missing required field", () => {
  const result = validateUser({ age: 3 });
  assert.equal(result.valid, false);
  assert.deepEqual(
    result.errors.map((error) => error.field).sort(),
    ["name", "role"]
  );
});

test("rejects an unknown role", () => {
  const result = validateUser({ name: "Bo", role: "owner" });
  assert.deepEqual(result.errors, [{ field: "role", keyword: "enum" }]);
});
