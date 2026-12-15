import { answerSketch, hashValue, isSecretKey, normalizeText, preview } from "../normalize.mjs";

// Parses the line-oriented generic protocol documented in docs/events.md:
// every protocol event is a JSON line {"agentgate": {type: ...}}.
// Non-protocol lines are treated as plain assistant output when no explicit
// assistant event was emitted.
export function createGenericParser(ctx = {}) {
  const events = [];
  const plain = [];
  let seq = 0;
  let lastToolSeq = null;
  let usage = null;
  let sawAssistant = false;
  const protocolErrors = [];

  return {
    push(line) {
      const text = line.replace(/\r$/, "");
      if (!text.trim()) return null;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        plain.push(text);
        return null;
      }
      const event = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.agentgate : null;
      if (!event || typeof event !== "object" || typeof event.type !== "string") {
        plain.push(text);
        return null;
      }
      if (event.type === "tool_call") {
        seq += 1;
        const args = event.args ?? {};
        const normalizedArgs = normalizeArgs(args, ctx);
        // The whole blob is stored: the cassette validator derives the hash
        // from it, so a 2048-byte preview cut cannot hide a changed tail.
        // Credentials are redacted by normalizeText before they reach here.
        const stored = {
          v: 1,
          type: "tool_call",
          seq,
          name: String(event.name ?? "unknown"),
          args: normalizedArgs,
          argsHash: hashValue(normalizedArgs),
        };
        if (event.id !== undefined) stored.id = String(event.id);
        events.push(stored);
        lastToolSeq = seq;
        return stored;
      }
      if (event.type === "tool_result") {
        const target = Number.isInteger(event.seq) ? event.seq : lastToolSeq ?? seq;
        const output = typeof event.output === "string" ? event.output : JSON.stringify(event.output ?? "");
        const normalized = normalizeText(output, ctx);
        const stored = {
          v: 1,
          type: "tool_result",
          seq: target,
          ok: event.ok !== false,
          outputHash: hashValue(normalized),
          preview: preview(normalized),
          bytes: Buffer.byteLength(output),
        };
        events.push(stored);
        return stored;
      }
      if (event.type === "assistant") {
        sawAssistant = true;
        const normalized = normalizeText(String(event.text ?? ""), ctx);
        const stored = {
          v: 1,
          type: "assistant",
          seq: seq + 1,
          text: normalized,
          textHash: hashValue(normalized),
          answerSketch: answerSketch(normalized),
          bytes: normalized.length,
        };
        seq += 1;
        events.push(stored);
        return stored;
      }
      if (event.type === "usage") {
        // A missing or non-numeric counter is not zero: recording 0 would let a
        // broken adapter pass the cost gate as if it used no tokens.
        const count = (value) =>
          typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
        const input = count(event.input);
        const output = count(event.output);
        if (input === null || output === null) {
          protocolErrors.push(`usage counters must be non-negative integers, got ${JSON.stringify(event)}`);
          return null;
        }
        usage = { input, output };
        return { type: "usage", ...usage };
      }
      if (event.type === "note") {
        const stored = { v: 1, type: "note", seq: seq + 1, text: normalizeText(String(event.text ?? ""), ctx) };
        seq += 1;
        events.push(stored);
        return stored;
      }
      // run_start/run_end are lifecycle markers owned by the recorder: the
      // agent must not supply them, but seeing one is not a protocol error.
      if (event.type === "run_start" || event.type === "run_end") return null;
      // A protocol typo must not silently produce a route with fewer calls.
      protocolErrors.push(`unknown agentgate event type ${JSON.stringify(event.type)}`);
      return null;
    },
    finish() {
      if (!sawAssistant && plain.length > 0) {
        seq += 1;
        // Same storage rule as a structured answer: 2 KB preview plus the hash
        // of the whole text, so identical is derived from the full value.
        const normalized = normalizeText(plain.join("\n"), ctx);
        events.push({
          v: 1,
          type: "assistant",
          seq,
          text: normalized,
          textHash: hashValue(normalized),
          answerSketch: answerSketch(normalized),
          bytes: normalized.length,
        });
      }
      return { events, usage, protocolErrors };
    },
  };
}

function normalizeArgs(value, ctx) {
  if (typeof value === "string") return normalizeText(value, ctx);
  if (Array.isArray(value)) return value.map((item) => normalizeArgs(item, ctx));
  if (value && typeof value === "object") {
    // A plain object would turn {"__proto__": {...}} into a prototype write and
    // drop the key, making two different call shapes collide.
    const out = Object.create(null);
    // Credentials can sit in argument keys as well as values; normalize keys too,
    // and drop the value of any key whose name names a credential.
    for (const [key, item] of Object.entries(value)) {
      const outKey = normalizeText(key, ctx);
      out[outKey] = isSecretKey(key) || isSecretKey(outKey) ? "<redacted>" : normalizeArgs(item, ctx);
    }
    return out;
  }
  return value;
}
