import { echoModel, gatewayModel } from "@future-agi/omega-core";

/**
 * The model the agents reason with. With `OMEGA_MODEL_BASE_URL` set it is an OpenAI-compatible
 * Chat Completions endpoint configured by the `OMEGA_MODEL_*` variables. Without it the agents run on
 * Omega's keyless echo model: the mechanical work still runs, but the Upgrader makes no code-fix
 * attempts and the Reporter writes no narrative, and the report says so.
 */
/**
 * The Reporter's narrative waits up to 2 minutes for the first byte of the answer (Omega's default is
 * 60 s), because a slow gateway at report time is common and the narrative has a fallback anyway.
 */
export const NARRATIVE_FIRST_BYTE_TIMEOUT_MS = 120_000;

export function createModel(env = process.env) {
  if (env.OMEGA_MODEL_BASE_URL) {
    return {
      provider: gatewayModel({ env }),
      // Same provider id and endpoint, so the Reporter's agent names it the same way.
      narrativeProvider: gatewayModel({ env, firstByteTimeoutMs: NARRATIVE_FIRST_BYTE_TIMEOUT_MS }),
      live: true
    };
  }
  return { provider: echoModel(), live: false };
}
