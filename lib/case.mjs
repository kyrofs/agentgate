import fs from "node:fs";
import path from "node:path";
import { UserError } from "./errors.mjs";
import { ADAPTERS } from "./adapters/index.mjs";

const ID = /^[a-z0-9][a-z0-9._-]*$/;

export function casesDir(projectDir) {
  return path.join(projectDir, ".agentgate", "cases");
}

export function caseFile(projectDir, id) {
  return path.join(casesDir(projectDir), `${id}.json`);
}

export function loadCase(projectDir, id) {
  if (!ID.test(id)) throw new UserError(`invalid case id ${JSON.stringify(id)}`);
  const file = caseFile(projectDir, id);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new UserError(`case ${JSON.stringify(id)} not found at ${file}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new UserError(`${file}: invalid JSON (${error.message})`);
  }
  const kase = validateCase(data, file);
  // Cassettes are keyed by data.id, list is keyed by file name: a mismatch
  // would let two cases share one baseline.
  if (kase.id !== id) {
    throw new UserError(`${file}: "id" is ${JSON.stringify(kase.id)} but the file is ${id}.json`);
  }
  return kase;
}

const KNOWN_CASE_KEYS = new Set(["id", "prompt", "command", "repo", "adapter", "runs", "setup", "checks", "env", "timeoutMs"]);

export function validateCase(data, source = "case") {
  const fail = (message) => {
    throw new UserError(`${source}: ${message}`);
  };
  if (!data || typeof data !== "object" || Array.isArray(data)) fail("must be a JSON object");
  for (const key of Object.keys(data)) {
    if (!KNOWN_CASE_KEYS.has(key)) fail(`unknown key ${JSON.stringify(key)}`);
  }
  if (typeof data.id !== "string" || !ID.test(data.id)) fail('"id" must match [a-z0-9][a-z0-9._-]*');
  if (typeof data.prompt !== "string" || data.prompt.trim() === "") fail('"prompt" must be a non-empty string');
  if (!Array.isArray(data.command) || data.command.length === 0 || data.command.some((part) => typeof part !== "string" || part === "")) {
    fail('"command" must be a non-empty array of strings');
  }
  if (data.repo !== undefined && (typeof data.repo !== "string" || data.repo === "")) fail('"repo" must be a non-empty string');
  const timeoutMs = data.timeoutMs ?? 300000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) fail('"timeoutMs" must be an integer >= 1000');

  const adapter = data.adapter ?? "generic";
  if (!ADAPTERS.includes(adapter)) fail('"adapter" must be one of ' + ADAPTERS.join(", "));

  const runs = data.runs ?? 1;
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) fail('"runs" must be an integer between 1 and 10');

  const setup = data.setup ?? [];
  if (!Array.isArray(setup)) fail('"setup" must be an array of argv arrays');
  setup.forEach((step, index) => {
    if (!Array.isArray(step) || step.length === 0 || step.some((part) => typeof part !== "string" || part === "")) {
      fail(`setup[${index}] must be a non-empty array of strings`);
    }
  });

  const checks = data.checks ?? [];
  if (!Array.isArray(checks)) fail('"checks" must be an array');
  checks.forEach((check, index) => {
    if (!check || typeof check !== "object" || Array.isArray(check)) fail(`checks[${index}] must be an object`);
    if (!Array.isArray(check.cmd) || check.cmd.length === 0 || check.cmd.some((part) => typeof part !== "string" || part === "")) {
      fail(`checks[${index}].cmd must be a non-empty array of strings`);
    }
    if (check.expectExit !== undefined && !Number.isInteger(check.expectExit)) fail(`checks[${index}].expectExit must be an integer`);
  });

  const env = data.env ?? {};
  if (!env || typeof env !== "object" || Array.isArray(env)) fail('"env" must be an object');
  const cleanEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`env key ${JSON.stringify(key)} is not a valid variable name`);
    cleanEnv[key] = String(value);
  }

  return {
    id: data.id,
    prompt: data.prompt,
    command: data.command,
    repo: data.repo ?? ".",
    setup,
    checks,
    env: cleanEnv,
    timeoutMs,
    adapter,
    runs,
  };
}

export function listCaseIds(projectDir) {
  const dir = casesDir(projectDir);
  if (!fs.existsSync(dir)) return [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    // An unreadable directory must not look like an empty one.
    throw new UserError(`cannot read ${dir}: ${error.code ?? error.message}`);
  }
  const ids = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));
  for (const id of ids) {
    // `accept` only takes lowercase ids; a file it cannot name would vanish
    // from list and never be replayed.
    if (!ID.test(id)) throw new UserError(`${path.join(dir, `${id}.json`)}: file name must match [a-z0-9][a-z0-9._-]*`);
  }
  return ids.sort();
}
