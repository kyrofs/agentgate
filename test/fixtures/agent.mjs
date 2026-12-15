import fs from "node:fs";
import path from "node:path";
// Deterministic fake agent speaking the generic protocol (docs/events.md).
// Scenario is selected with AGENTGATE_SCENARIO: ok | changed | slow | plain | failrun.
import process from "node:process";

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

const scenario = process.env.AGENTGATE_SCENARIO || "ok";
const emit = (event) => process.stdout.write(`${JSON.stringify({ agentgate: event })}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (scenario === "plain") {
  process.stdout.write("plain text answer\n");
} else if (scenario === "slow") {
  emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs" } });
  await sleep(60000);
} else if (scenario === "changed") {
  emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs --verbose" } });
  emit({ type: "tool_result", ok: true, output: "check: ok (verbose)" });
  emit({ type: "tool_call", name: "read_file", args: { path: "src/cart.js" } });
  emit({ type: "tool_result", ok: true, output: "export function total() {}" });
  emit({ type: "usage", input: 1300, output: 90 });
  emit({ type: "assistant", text: "Done." });
} else if (scenario === "protocol-later") {
  // Emits a malformed usage frame only on later attempts (--runs merge test).
  const counterFile = path.join(process.cwd(), ".protocol-count");
  const count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0;
  fs.writeFileSync(counterFile, String(count + 1));
  emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs" } });
  emit({ type: "tool_result", ok: true, output: "check: ok" });
  emit({ type: "usage", input: count > 0 ? -5 : 1200, output: count > 0 ? "nope" : 120 });
  emit({ type: "assistant", text: "Done." });
} else if (scenario === "equivalent") {
  emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs" } });
  emit({ type: "tool_result", ok: true, output: "check: ok" });
  emit({ type: "usage", input: 1200, output: 120 });
  emit({ type: "assistant", text: `Prompt was: ${prompt.trim()}. Fixed the cart total: clamp quantity to >= 1. cwd=${process.cwd()}` });
} else {
  emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs" } });
  emit({ type: "tool_result", ok: true, output: "check: ok" });
  emit({ type: "usage", input: 1200, output: 120 });
  emit({
    type: "assistant",
    text: `Prompt was: ${prompt.trim()}. Fixed the cart total: clamp quantity to >= 0. cwd=${process.cwd()}`,
  });
}

if (scenario === "failrun") process.exitCode = 1;
if (scenario === "flaky") {
  // Fails every run except the first: --runs must surface the later failure.
  const counterFile = path.join(process.cwd(), ".flaky-count");
  const count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0;
  fs.writeFileSync(counterFile, String(count + 1));
  if (count > 0) {
    process.stderr.write("second run failed\n");
    process.exitCode = 1;
  }
}
