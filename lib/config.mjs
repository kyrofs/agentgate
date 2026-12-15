import fs from "node:fs";
import path from "node:path";
import { UserError } from "./errors.mjs";

export const DEFAULT_POLICY = {
  failOn: "changed",
  answerSimilarity: 0.85,
  maxLatencyDelta: 0.5,
  maxCostDelta: 0.5,
  minLatencyMs: 500,
};

const NUMERIC_KEYS = ["answerSimilarity", "maxLatencyDelta", "maxCostDelta", "minLatencyMs"];
const KNOWN_KEYS = new Set(["failOn", ...NUMERIC_KEYS]);

export function configFile(projectDir) {
  return path.join(projectDir, ".agentgate", "config.json");
}

export function loadConfig(projectDir) {
  const file = configFile(projectDir);
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      throw new UserError(`${file}: invalid JSON (${error.message})`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserError(`${file}: must be a JSON object`);
  }
  for (const key of Object.keys(raw)) {
    // A typo like "policiy" used to disable the gate silently.
    if (key !== "policy") throw new UserError(`${file}: unknown key "${key}"`);
  }
  if (raw.policy === null) throw new UserError(`${file}: policy must be a JSON object`);
  const overrides = raw.policy ?? {};
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new UserError(`${file}: policy must be a JSON object`);
  }
  for (const key of Object.keys(overrides)) {
    // A typo in a threshold name used to leave the default in place silently.
    if (!KNOWN_KEYS.has(key)) throw new UserError(`${file}: unknown policy key "${key}"`);
  }
  const policy = { ...DEFAULT_POLICY, ...overrides };
  if (!["changed", "identical"].includes(policy.failOn)) {
    throw new UserError(`${file}: policy.failOn must be "changed" or "identical"`);
  }
  if (typeof policy.answerSimilarity !== "number" || !Number.isFinite(policy.answerSimilarity) || policy.answerSimilarity < 0 || policy.answerSimilarity > 1) {
    throw new UserError(`${file}: policy.answerSimilarity must be a number between 0 and 1`);
  }
  for (const key of ["maxLatencyDelta", "maxCostDelta", "minLatencyMs"]) {
    if (typeof policy[key] !== "number" || !Number.isFinite(policy[key]) || policy[key] < 0) {
      throw new UserError(`${file}: policy.${key} must be a finite non-negative number`);
    }
  }
  return { policy };
}
