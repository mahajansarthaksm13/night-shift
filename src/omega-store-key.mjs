import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Omega encrypts its file stores (here, the Tirion session store) with OMEGA_STORE_KEY, else with a
 * key file it creates under ~/.omega through a hard link, which some drives and sandboxes refuse. The
 * night keeps one random key with its own state instead, created once and reused after a restart, so
 * a resumed night can still read the sessions it wrote. A key the user set in OMEGA_STORE_KEY wins.
 */
export function ensureOmegaStoreKey(stateDir, env = process.env) {
  if (env.OMEGA_STORE_KEY?.trim()) return undefined;
  const file = join(stateDir, "omega-store.key");
  mkdirSync(stateDir, { recursive: true });
  try {
    writeFileSync(file, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  env.OMEGA_STORE_KEY = readFileSync(file, "utf8").trim();
  return file;
}
