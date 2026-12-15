// Fake agent whose route is not reproducible: the first run reads one more
// file than the rest. Used to check that --runs marks such calls unstable
// instead of reporting them as route changes.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

const counterFile = process.env.AGENTGATE_FLAKY_COUNTER
  ? path.resolve(process.env.AGENTGATE_FLAKY_COUNTER)
  : path.join(process.cwd(), ".flaky-count");

let previous = 0;
try {
  previous = Number(fs.readFileSync(counterFile, "utf8").trim()) || 0;
} catch {
  previous = 0;
}
const count = previous + 1;
fs.writeFileSync(counterFile, String(count));

const emit = (event) => process.stdout.write(`${JSON.stringify({ agentgate: event })}\n`);

emit({ type: "tool_call", name: "shell", args: { command: "node check.mjs" } });
emit({ type: "tool_result", ok: true, output: "check: ok" });

if (count === 1) {
  emit({ type: "tool_call", name: "read_file", args: { path: "src/cart.js" } });
  emit({ type: "tool_result", ok: true, output: "export function total() {}" });
}

emit({ type: "usage", input: 1200, output: 120 });
emit({ type: "assistant", text: "Fixed the cart total: clamp quantity to >= 0." });
