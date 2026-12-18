import { echoModel, gatewayModel } from "@future-agi/omega-core";

/**
 * The model the agents reason with. With `OMEGA_MODEL_BASE_URL` set it is an OpenAI-compatible
 * Chat Completions endpoint configured by the `OMEGA_MODEL_*` variables. Without it the agents run on
 * Omega's keyless echo model: the mechanical work still runs, but the Upgrader makes no code-fix
 * attempts and the Reporter writes no narrative, and the report says so.
 */
export function createModel(env = process.env) {
  if (env.OMEGA_MODEL_BASE_URL) {
    return { provider: gatewayModel({ env }), live: true };
  }
  return { provider: echoModel(), live: false };
}
