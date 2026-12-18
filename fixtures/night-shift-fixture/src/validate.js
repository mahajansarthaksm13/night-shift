import Ajv from "ajv";

const userSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1 },
    age: { type: "integer", minimum: 0 },
    role: { type: "string", enum: ["admin", "member", "guest"] }
  },
  required: ["name", "role"],
  additionalProperties: false
};

const ajv = new Ajv({ allErrors: true });
const checkUser = ajv.compile(userSchema);

/**
 * Validates a user record and returns stable, library-independent error codes.
 *
 * Planted break: Ajv 6 reports the failing field in `dataPath` (".age"). Ajv 8 renamed it to
 * `instancePath` and uses JSON Pointer ("/age"), so `field` comes out empty after the upgrade and
 * the validation tests fail. The fix is a small code change.
 */
export function validateUser(user) {
  if (checkUser(user)) return { valid: true, errors: [] };
  const errors = checkUser.errors.map((error) => {
    const field = error.keyword === "required" ? error.params.missingProperty : (error.dataPath ?? "").replace(/^\./, "");
    return { field, keyword: error.keyword };
  });
  return { valid: false, errors };
}
