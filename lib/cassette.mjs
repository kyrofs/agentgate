import fs from "node:fs";
import path from "node:path";
import { UserError } from "./errors.mjs";
import { answerSketch, hashValue } from "./normalize.mjs";

export function assertWritable(rootDir, file) {
  const agentDir = path.join(rootDir, ".agentgate");
  let agentStat = null;
  try {
    agentStat = fs.lstatSync(agentDir);
  } catch {
    agentStat = null;
  }
  if (agentStat && agentStat.isSymbolicLink()) {
    throw new UserError(`${agentDir} is a symlink; refusing to write outside the project`);
  }
  const root = fs.realpathSync(agentDir);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new UserError(`${dir} resolves outside ${root}; refusing to follow a symlink`);
  }
  let stat = null;
  try {
    stat = fs.lstatSync(file);
  } catch {
    stat = null;
  }
  if (stat && stat.isSymbolicLink()) {
    throw new UserError(`${file} is a symlink; refusing to overwrite its target`);
  }
  if (stat && stat.nlink > 1) {
    throw new UserError(`${file} has ${stat.nlink} hard links; refusing to overwrite a shared file`);
  }
}

export const CASSETTE_VERSION = 1;

export function cassetteDir(projectDir, caseId) {
  return path.join(projectDir, ".agentgate", "cassettes", caseId);
}

export function cassetteFile(projectDir, caseId, kind) {
  return path.join(cassetteDir(projectDir, caseId), `${kind}.jsonl`);
}

export function writeCassette(file, events, rootDir) {
  if (rootDir) assertWritable(rootDir, file);
  validateEvents(events, file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = events.map((event) => JSON.stringify(event)).join("\n");
  fs.writeFileSync(file, `${body}\n`);
}

// A cassette is a contract with a reader: a wrong shape must name the line,
// not surface later as a TypeError inside the diff.
function validateEvents(events, file) {
  const fail = (index, message) => {
    throw new UserError(`${file}:${index + 1}: ${message}`);
  };
  let seenStart = false;
  let seenEnd = false;
  let startChecks = null;
  const calls = new Set();
  const results = new Set();
  events.forEach((event, index) => {
    if (typeof event.v !== "number") fail(index, `event has no numeric "v"`);
    if (event.v !== CASSETTE_VERSION) fail(index, `unsupported cassette version ${event.v}`);
    if (event.type === "run_start") {
      if (seenStart) fail(index, "duplicate run_start");
      seenStart = true;
      startChecks = event.checksCount ?? null;
      if (typeof event.case !== "string" || typeof event.promptHash !== "string" || typeof event.checksHash !== "string") fail(index, "run_start needs case, promptHash and checksHash");
      if (!Array.isArray(event.command) || event.command.some((part) => typeof part !== "string")) fail(index, "run_start.command must be an array of strings");
      // Optional for cassettes written before 0.4.2: when present it pins the
      // number of checks, so deleting one from run_end cannot hide a failure.
      if (event.checksCount !== undefined && (!Number.isInteger(event.checksCount) || event.checksCount < 0)) fail(index, "run_start.checksCount must be a non-negative integer");
    } else if (event.type === "run_end") {
      if (seenEnd) fail(index, "duplicate run_end");
      seenEnd = true;
      if (typeof event.ok !== "boolean" || typeof event.timedOut !== "boolean") fail(index, "run_end needs boolean ok and timedOut");
      if (!Number.isFinite(event.durationMs)) fail(index, "run_end.durationMs must be a number");
      if (!Array.isArray(event.checks)) fail(index, "run_end.checks must be an array");
      // Checks are skipped when the setup or the agent itself failed, so the
      // count only pins a run that claims success.
      if (startChecks !== null && event.ok === true && event.checks.length !== startChecks) fail(index, `run_end has ${event.checks.length} checks, run_start declared ${startChecks}`);
      event.checks.forEach((check, position) => {
        const at = `run_end.checks[${position}]`;
        if (!check || typeof check !== "object") fail(index, `${at} must be an object`);
        if (!Array.isArray(check.cmd) || check.cmd.some((part) => typeof part !== "string")) fail(index, `${at}.cmd must be an array of strings`);
        if (!Number.isFinite(check.exit) || !Number.isFinite(check.expectExit)) fail(index, `${at}.exit and .expectExit must be numbers`);
        // A hand-written cassette must not be able to assert a passing check
        // against an exit code that contradicts it.
        // -1 means the check never ran (spawn error or timeout); no cassette
        // may present that as a passing check.
        check.ok = check.exit === check.expectExit && check.exit !== -1;
      });
      if (!Array.isArray(event.notes)) fail(index, "run_end.notes must be an array");
      // A hand-written usage block must not poison the cost gate with NaN.
      if (event.usage !== undefined && event.usage !== null) {
        for (const key of ["input", "output"]) {
          const value = event.usage[key];
          if (!Number.isInteger(value) || value < 0) fail(index, `run_end.usage.${key} must be a non-negative integer`);
        }
      }
    } else if (event.type === "tool_call") {
      if (typeof event.name !== "string" || typeof event.argsHash !== "string") fail(index, "tool_call needs name and argsHash");
      if (calls.has(event.seq)) fail(index, `duplicate tool_call seq ${event.seq}`);
      calls.add(event.seq);
      // Rewriting arguments while keeping the old hash would defeat a replay:
      // the hash is derived from whatever is stored, including strings and
      // truncated previews, never trusted from the file.
      event.argsHash = hashValue(event.args ?? null);
    } else if (event.type === "tool_result") {
      if (typeof event.ok !== "boolean") fail(index, "tool_result.ok must be a boolean");
      if (!calls.has(event.seq)) fail(index, `tool_result for seq ${event.seq} has no preceding tool_call`);
      if (results.has(event.seq)) fail(index, `duplicate tool_result for seq ${event.seq}`);
      results.add(event.seq);
    } else if (event.type === "assistant") {
      if (typeof event.text !== "string") fail(index, "assistant.text must be a string");
      // The preview below 2 KB is the whole answer: its hash must follow it.
      // Above that the stored hash is the only proof of the tail, so it stays,
      // but the sketch is always derived from the stored text.
      // The whole answer lives in the cassette: hash and sketch follow it.
      event.textHash = hashValue(event.text);
      event.answerSketch = answerSketch(event.text);
    } else if (event.type === "note") {
      if (typeof event.text !== "string") fail(index, "note.text must be a string");
    } else if (event.type !== "usage") {
      fail(index, `unknown event type ${JSON.stringify(event.type)}`);
    }
  });}

export function readCassette(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new UserError(`cassette not found at ${file}`);
  }
  const events = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      throw new UserError(`${file}:${index + 1}: invalid JSON (${error.message})`);
    }
    if (!event || typeof event !== "object" || typeof event.type !== "string") {
      throw new UserError(`${file}:${index + 1}: event must be an object with a "type"`);
    }
    events.push(event);
  });
  if (events.length === 0) throw new UserError(`${file}: empty cassette`);
  if (events[0].type !== "run_start") throw new UserError(`${file}: first event must be run_start`);
  if (!events.some((event) => event.type === "run_end")) throw new UserError(`${file}: cassette has no run_end`);
  validateEvents(events, file);
  return events;
}
