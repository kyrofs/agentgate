import { CASSETTE_VERSION } from "./cassette.mjs";

function formatDelta(value) {
  if (value === null) return "n/a";
  // Growth from zero cost is infinite: JSON cannot carry that, so both forms
  // say so instead of printing a number the JSON cannot reproduce.
  if (!Number.isFinite(value)) return value > 0 ? "+∞" : "-∞";
  const sign = value > 0 ? "+" : "";
  return `${sign}${Math.round(value * 100)}%`;
}

// Agent-controlled strings must not fabricate report lines: strip control
// bytes and collapse newlines before any rendering.
function singleLine(value) {
  return String(value).replace(/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/g, (ch) =>
    ch === "\n" || ch === "\r" || ch === "\t" ? " " : "",
  );
}

function formatTool(tool) {
  // Arguments are agent-controlled: escape them like the tool name.
  const args = tool?.args === undefined ? "" : ` ${singleLine(JSON.stringify(tool.args))}`;
  return `${singleLine(tool?.name ?? "unknown")}${args}`;
}

export function serializeResult(result) {
  return {
    id: result.id,
    verdict: result.verdict,
    fail: result.fail,
    routeChanged: result.routeChanged,
    similarity: result.similarity,
    threshold: result.threshold,
    tools: {
      baseline: result.baseline.tools.length,
      candidate: result.candidate.tools.length,
    },
    unstableTools: result.unstableCounts ?? { baseline: 0, candidate: 0 },
    costDelta: result.costDelta,
    latencyDelta: result.latencyDelta,
    durationMs: result.candidate.durationMs,
    spawnError: result.candidate.runEnd?.spawnError ?? null,
    stderrPreview: result.candidate.runEnd?.stderrPreview ?? "",
    failures: result.failures,
    notes: result.candidate.runEnd?.notes ?? [],
    checks: result.checks,
    toolOps: result.toolOps.map((op) => ({
      type: op.type,
      baseline: op.baseline ? { seq: op.baseline.seq, name: op.baseline.name, args: op.baseline.args } : undefined,
      candidate: op.candidate ? { seq: op.candidate.seq, name: op.candidate.name, args: op.candidate.args } : undefined,
    })),
  };
}

export function formatTerminal(title, results) {
  const failed = results.filter((result) => result.fail).length;
  const lines = [`${title} — ${results.length} case(s), ${failed} failed`, ""];
  for (const result of results) {
    const status = result.fail ? "FAIL" : "PASS";
    const tools = `${result.candidate.tools.length} tool(s)`;
    lines.push(`  ${status}  ${singleLine(result.id)}  ${result.verdict}  ${tools}  ${result.candidate.durationMs}ms`);
    if (result.verdict !== "identical") {
      lines.push(`        answer similarity ${result.similarity} (threshold ${result.threshold}), route ${result.routeChanged ? "changed" : "same"}`);
      for (const op of result.toolOps) {
        if (op.type === "same") continue;
        if (op.type === "reorder") {
          lines.push("        ~ call order differs");
        } else if (op.type === "change") {
          lines.push(`        - ${formatTool(op.baseline)}`);
          lines.push(`        + ${formatTool(op.candidate)}`);
        } else if (op.type === "remove") {
          lines.push(`        - ${formatTool(op.baseline)}`);
        } else {
          lines.push(`        + ${formatTool(op.candidate)}`);
        }
      }
    }
    if (result.unstableCounts && result.unstableCounts.baseline + result.unstableCounts.candidate > 0) {
      lines.push(`        ~ ${result.unstableCounts.baseline + result.unstableCounts.candidate} unstable call(s) ignored (not repeated in every run)`);
    }
    for (const failure of result.failures) lines.push(`        ! ${singleLine(failure)}`);
  }
  if (results.length === 0) lines.push("  no cases matched");
  return lines.join("\n");
}

export function formatJson(title, results) {
  return JSON.stringify(
    {
      version: CASSETTE_VERSION,
      title,
      ok: results.every((result) => !result.fail),
      cases: results.map(serializeResult),
    },
    null,
    2,
  );
}

function mdCell(value) {
  return singleLine(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

export function formatMarkdown(title, results) {
  const lines = [`## ${title}`, "", "| case | verdict | tools | similarity | cost | latency |", "|---|---|---|---|---|---|"];
  for (const result of results) {
    lines.push(
      `| ${mdCell(result.id)} | ${result.verdict} | ${result.candidate.tools.length} | ${result.similarity} | ${formatDelta(result.costDelta)} | ${formatDelta(result.latencyDelta)} |`,
    );
  }
  return lines.join("\n");
}

function xmlEscape(value) {
  return String(value)
    // XML 1.0 forbids most C0 controls; one stray byte makes the whole report
    // unparseable, so drop them before escaping.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFDD0-\uFDEF\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function opLines(result) {
  const lines = [];
  for (const op of result.toolOps) {
    if (op.type === "same") continue;
    if (op.type === "change") {
      lines.push(`- ${formatTool(op.baseline)}`);
      lines.push(`+ ${formatTool(op.candidate)}`);
    } else if (op.type === "remove") {
      lines.push(`- ${formatTool(op.baseline)}`);
    } else {
      lines.push(`+ ${formatTool(op.candidate)}`);
    }
  }
  return lines;
}

export function formatJunit(title, results) {
  const failures = results.filter((result) => result.fail).length;
  const totalTime = results.reduce((sum, result) => sum + (result.candidate.durationMs ?? 0), 0);
  const cases = results.map((result) => {
    const time = Math.round((result.candidate.durationMs ?? 0)) / 1000;
    const head = `    <testcase name="${xmlEscape(result.id)}" classname="agentgate" time="${time}"`;
    if (!result.fail) return `${head}/>`;
    const body = [
      `verdict: ${result.verdict}`,
      `route: ${result.routeChanged ? "changed" : "same"}, answer similarity ${result.similarity} (threshold ${result.threshold})`,
      ...opLines(result),
      ...result.failures.map((failure) => `! ${failure}`),
    ].join("\n");
    return [
      `${head}>`,
      `      <failure message="${xmlEscape(result.verdict)}">${xmlEscape(body)}</failure>`,
      "    </testcase>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xmlEscape(title)}" tests="${results.length}" failures="${failures}" errors="0" time="${Math.round(totalTime) / 1000}">`,
    `  <testsuite name="${xmlEscape(title)}" tests="${results.length}" failures="${failures}" errors="0" time="${Math.round(totalTime) / 1000}" timestamp="${xmlEscape(results[0]?.baseline?.runStart?.ts ?? results[0]?.runStart?.ts ?? "1970-01-01T00:00:00.000Z")}">`,
    ...cases,
    "  </testsuite>",
    "</testsuites>",
  ].join("\n");
}
