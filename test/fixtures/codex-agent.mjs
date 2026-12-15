// Fake `codex exec --json` stream: one JSON object per line.
// Scenario is selected with AGENTGATE_CODEX: ok | changed.
import process from "node:process";

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

const scenario = process.env.AGENTGATE_CODEX || "ok";
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

emit({ type: "thread.started", thread_id: "thread-test" });
emit({ type: "turn.started" });
emit({ type: "item.completed", item: { type: "reasoning", text: `Thinking about ${prompt.trim().slice(0, 24)}` } });

if (scenario === "fail") {
  emit({ type: "turn.failed", error: { message: "model refused the prompt" } });
  process.exitCode = 1;
} else if (scenario === "changed") {
  emit({
    type: "item.completed",
    item: { type: "command_execution", command: "node check.mjs --verbose", aggregated_output: "check: ok (verbose)\n", exit_code: 0, status: "completed" },
  });
  emit({ type: "item.completed", item: { type: "agent_message", text: "Ran the verbose check instead." } });
} else {
  emit({
    type: "item.completed",
    item: { type: "command_execution", command: "node check.mjs", aggregated_output: "check: ok\n", exit_code: 0, status: "completed" },
  });
  emit({
    type: "item.completed",
    item: { type: "file_change", changes: [{ path: "src/cart.js", kind: "update" }], status: "completed" },
  });
  emit({ type: "item.completed", item: { type: "agent_message", text: "Fixed the cart total: clamp quantity to >= 0." } });
}

emit({ type: "turn.completed", usage: scenario === "bad-usage" ? { input_tokens: -5, output_tokens: 120 } : { input_tokens: 1200, output_tokens: 120 } });
