import { agent, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { runDurableWorkflow } from "../durable-workflow.mjs";
import { npm, tail } from "../git.mjs";
import { classifyUpgrade, RISK_RANK } from "../semver.mjs";

const AGENT = "scout";

/** Turns `npm outdated --json --long` output into ranked queue items, safest first. */
export function rankOutdated(outdated) {
  const items = Object.entries(outdated ?? {}).map(([name, info]) => {
    const target = info.latest;
    if (!info.current) {
      return { name, target: String(target), current: null, risk: "ambiguous", reason: "not installed locally (missing from node_modules)" };
    }
    const { risk, reason } = classifyUpgrade(info.current, target);
    return { name, target: String(target), current: info.current, risk, reason: reason ?? null, depType: info.type ?? null };
  });
  return items
    .map((item) => ({
      ...item,
      riskRank: RISK_RANK[item.risk],
      status: item.risk === "ambiguous" ? "skipped" : "pending"
    }))
    .sort((a, b) => a.riskRank - b.riskRank || a.name.localeCompare(b.name));
}

function scoutTools(ctx) {
  const listOutdated = tool({
    name: "list_outdated",
    description: "Run `npm outdated --json --long` in the target repository.",
    execute: async () => {
      const result = await npm(ctx, ["outdated", "--json", "--long"], { timeoutMs: 300_000 });
      // npm outdated exits 1 when something is outdated; the JSON on stdout is what counts.
      const text = result.stdout.trim();
      if (!text) return { ok: result.code === 0, outdated: {}, error: tail(result.stderr, 1000) };
      try {
        return { ok: true, outdated: JSON.parse(text) };
      } catch {
        return { ok: false, outdated: {}, error: `npm outdated printed no JSON: ${tail(text, 500)}` };
      }
    }
  });

  const writeQueue = tool({
    name: "write_queue",
    description: "Rank outdated packages by risk and add them to the night's work queue.",
    inputSchema: { type: "object", properties: { scan: { type: "object" } }, required: ["scan"] },
    execute: ({ scan }) => {
      const ranked = rankOutdated(scan.outdated);
      const added = ctx.store.enqueue(ctx.nightId, ranked);
      ctx.log.write(AGENT, "write_queue", "queue.updated", {
        found: ranked.length,
        added,
        scanOk: scan.ok,
        scanError: scan.error ?? null,
        ranked: ranked.map((item) => `${item.name}@${item.target}:${item.risk}`)
      });
      return { found: ranked.length, added };
    }
  });

  return [listOutdated, writeQueue];
}

export function scoutAgent(ctx) {
  return agent({
    id: "scout",
    name: "Scout",
    description: "Finds outdated npm dependencies and ranks upgrades by risk.",
    instructions:
      "List outdated dependencies, rank them patch < minor < major, and queue them. " +
      "Never ask a human; anything ambiguous is queued as skipped with a reason for the report.",
    model: ctx.model.id,
    tools: scoutTools(ctx)
  });
}

const scoutWorkflow = defineWorkflow({
  id: "scout",
  name: "Scout: outdated dependencies to work queue",
  steps: [
    inputStep(),
    toolStep("list_outdated", "list_outdated"),
    toolStep("write_queue", "write_queue", { arguments: { scan: "{{nodes.list_outdated.content}}" } }),
    outputStep("final", { inputFrom: "nodes.write_queue.content" })
  ]
}).workflow;

/** One Scout pass; `round` names it so a restart never repeats a pass that finished. */
export function runScout(ctx, round) {
  const scout = scoutAgent(ctx);
  return runDurableWorkflow({
    store: ctx.store,
    nightId: ctx.nightId,
    key: `${ctx.nightId}:scout:${round}`,
    workflow: scoutWorkflow,
    input: { round },
    tools: scout.tools,
    model: ctx.model,
    log: ctx.log,
    agent: AGENT
  });
}
