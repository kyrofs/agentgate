import { answerSketch, hashValue, isSecretKey, normalizeText, preview } from "../normalize.mjs";

// Parses `codex exec --json` event streams (codex-cli 0.4x and newer emit one
// JSON object per line):
//   {"type":"thread.started","thread_id":"..."}
//   {"type":"item.completed","item":{"type":"command_execution", ...}}
//   {"type":"turn.completed","usage":{"input_tokens":N,"output_tokens":M}}
// Only completed items are recorded: streamed updates would duplicate calls.
export function createCodexParser(ctx = {}) {
  const events = [];
  let seq = 0;
  let usage = null;
  let failed = false;
  const notes = [];
  const protocolErrors = [];

  const pushToolCall = (name, args) => {
    const normalized = normalizeArgs(args, ctx);
    seq += 1;
    // The whole argument value is stored so a changed tail past 2 KB cannot be
    // hidden: the cassette derives argsHash from it.
    const stored = {
      v: 1,
      type: "tool_call",
      seq,
      name,
      args: normalized,
      argsHash: hashValue(normalized),
    };
    events.push(stored);
    return stored;
  };

  const pushToolResult = (seqId, ok, output) => {
    const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
    const normalized = normalizeText(text, ctx);
    events.push({
      v: 1,
      type: "tool_result",
      seq: seqId,
      ok: ok !== false,
      outputHash: hashValue(normalized),
      preview: preview(normalized),
      bytes: Buffer.byteLength(normalized),
    });
  };

  return {
    push(line) {
      const text = line.replace(/\r$/, "");
      if (!text.trim()) return null;
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        notes.push(text);
        return null;
      }
      if (!frame || typeof frame !== "object" || typeof frame.type !== "string") return null;

      if (frame.type === "turn.completed" && frame.usage) {
        // A missing, negative or fractional counter is not zero: clamping it
        // would let a broken adapter pass the cost gate as if it used no tokens.
        const count = (value) =>
          typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
        const input = count(frame.usage.input_tokens ?? frame.usage.input);
        const output = count(frame.usage.output_tokens ?? frame.usage.output);
        if (input === null || output === null) {
          protocolErrors.push(`usage counters must be non-negative integers, got ${JSON.stringify(frame.usage)}`);
          return null;
        }
        usage = { input, output };
        return { type: "usage", ...usage };
      }
      if (frame.type === "turn.failed" || frame.type === "error") {
        failed = true;
        const message = String(frame.error?.message ?? frame.message ?? "codex reported an error");
        notes.push(message);
        seq += 1;
        const stored = { v: 1, type: "note", seq, text: normalizeText(message, ctx) };
        events.push(stored);
        return stored;
      }
      if (frame.type !== "item.completed") return null;

      const item = frame.item;
      if (!item || typeof item !== "object" || typeof item.type !== "string") return null;

      if (item.type === "command_execution") {
        const raw = item.command;
        // Keep argv boundaries: two different commands must not share a hash.
        const command = Array.isArray(raw) ? raw.map(String) : String(raw ?? "");
        const args = {
          command,
          display: Array.isArray(command) ? command.join(" ") : command,
        };
        const call = pushToolCall("shell", args);
        pushToolResult(call.seq, item.exit_code === 0 || item.status === "completed" && item.exit_code === undefined, item.aggregated_output ?? item.output ?? "");
        return call;
      }
      if (item.type === "file_change") {
        const changes = Array.isArray(item.changes)
          ? item.changes.map((change) => ({ path: String(change.path ?? ""), kind: String(change.kind ?? "update") }))
          : [];
        const call = pushToolCall("apply_patch", { changes });
        pushToolResult(call.seq, item.status !== "failed", item.output ?? "ok");
        return call;
      }
      if (item.type === "mcp_tool_call") {
        const name = `${item.server ?? "mcp"}.${item.tool ?? "tool"}`;
        const call = pushToolCall(name, item.arguments ?? {});
        pushToolResult(call.seq, item.error === undefined || item.error === null, item.result ?? item.error ?? "");
        return call;
      }
      if (item.type === "agent_message") {
        seq += 1;
        const normalized = normalizeText(String(item.text ?? ""), ctx);
        const stored = {
          v: 1,
          type: "assistant",
          seq,
          text: normalized,
          textHash: hashValue(normalized),
          answerSketch: answerSketch(normalized),
          bytes: normalized.length,
        };
        events.push(stored);
        return stored;
      }
      if (item.type === "todo_list" && Array.isArray(item.items)) {
        seq += 1;
        const stored = {
          v: 1,
          type: "note",
          seq,
          text: normalizeText(item.items.map((todo) => `${todo.completed ? "x" : " "} ${todo.text ?? ""}`).join("\n"), ctx),
        };
        events.push(stored);
        return stored;
      }
      // reasoning and other item kinds are deliberately not recorded: their text
      // varies between models without changing the route or the answer.
      return null;
    },
    finish() {
      return { events, usage, notes, protocolErrors, failed };
    },
    notes,
  };
}

function normalizeArgs(value, ctx) {
  if (typeof value === "string") return normalizeText(value, ctx);
  if (Array.isArray(value)) return value.map((item) => normalizeArgs(item, ctx));
  if (value && typeof value === "object") {
    const out = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      const outKey = normalizeText(key, ctx);
      out[outKey] = isSecretKey(key) || isSecretKey(outKey) ? "<redacted>" : normalizeArgs(item, ctx);
    }
    return out;
  }
  return value;
}
