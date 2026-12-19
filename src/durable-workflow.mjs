import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry
} from "@future-agi/omega-core";

const LOGGED_EVENTS = new Set(["workflow.step.started", "workflow.step.finished", "workflow.step.failed", "workflow.step.retrying"]);

/**
 * Runs an Omega workflow whose checkpoints live in SQLite (the pattern of cookbook recipe 39, with a
 * SQLite saver instead of a JSON file). The runner awaits `onEvent`, so each `after_superstep`
 * checkpoint is stored before the next step starts. On a later call with the same `key`:
 * - a finished workflow is not run again;
 * - an unfinished one resumes from its last checkpoint, so completed steps are not repeated
 *   and the step that was running when the process died runs again.
 */
export async function runDurableWorkflow({ store, nightId, key, workflow, input, tools, model, log, agent }) {
  const saved = store.loadCheckpoint(key);
  if (saved?.phase === "finished") {
    log.write(agent, key, "workflow.already_finished", { workflowRunId: saved.workflowRunId });
    return { status: "succeeded", replayed: true };
  }

  const registry = new ToolRegistry();
  for (const definition of tools) registry.register(definition);
  const runtime = new OmegaRuntime({ tools: registry, providers: new ProviderRegistry().register(model) });

  // The last step failure, so the caller can store the real error instead of pointing at the log.
  let failure;
  const onEvent = (event) => {
    if (event.kind === "workflow.step.failed") failure = { step: event.nodeId, error: event.error };
    if (event.kind === "workflow.checkpointed" && event.checkpoint) {
      store.saveCheckpoint(key, nightId, event.workflowRunId, event.checkpoint);
      log.write(agent, key, "checkpoint.saved", {
        phase: event.checkpoint.phase,
        superstep: event.checkpoint.superstep,
        completed: event.checkpoint.completedNodeIds,
        next: event.checkpoint.nextNodeIds
      });
    } else if (LOGGED_EVENTS.has(event.kind)) {
      log.write(agent, key, event.kind, { node: event.nodeId, attempt: event.attempt, error: event.error });
    }
  };
  const runner = new AgentWorkflowRunner({ runtime, agents: [], onEvent, journal: false });

  let result;
  if (saved) {
    log.write(agent, key, "workflow.resuming", { fromPhase: saved.phase, next: saved.checkpoint.nextNodeIds });
    result = await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
  } else {
    log.write(agent, key, "workflow.started", {});
    result = await runner.run(workflow, { input });
  }
  log.write(agent, key, "workflow.ended", { status: result.status, workflowRunId: result.id });
  if (result.status === "succeeded") return { status: result.status, replayed: false };
  return { status: result.status, replayed: false, error: failure?.error ?? result.statusReason, failedStep: failure?.step };
}
