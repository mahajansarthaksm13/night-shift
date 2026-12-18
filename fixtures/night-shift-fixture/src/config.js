import dotenv from "dotenv";
import pLimit from "p-limit";
import YAML from "yaml";

/** Reads settings from .env text and YAML text; YAML wins where both set a key. */
export function loadSettings({ envText = "", yamlText = "" } = {}) {
  const fromEnv = dotenv.parse(envText);
  const fromYaml = yamlText.trim() ? YAML.parse(yamlText) : {};
  return { ...fromEnv, ...fromYaml };
}

export function toYaml(settings) {
  return YAML.stringify(settings);
}

/** Runs `task` over `items` with at most `concurrency` running at once, keeping input order. */
export async function mapLimited(items, concurrency, task) {
  const limit = pLimit(concurrency);
  return Promise.all(items.map((item) => limit(() => task(item))));
}
