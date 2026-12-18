import js from "@eslint/js";
import sonarjs from "eslint-plugin-sonarjs";
import globals from "globals";

export default [
  {
    // The fixture is its own repository with its own Sonar project and CI.
    ignores: ["node_modules/**", "coverage/**", "runs/**", "state/**", "fixtures/**"]
  },
  js.configs.recommended,
  sonarjs.configs.recommended,
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node }
    }
  },
  {
    files: ["test/**"],
    rules: {
      // Tests create temporary directories on purpose.
      "sonarjs/publicly-writable-directories": "off",
      "sonarjs/no-os-command-from-path": "off"
    }
  }
];
