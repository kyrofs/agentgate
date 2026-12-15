import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PREVIEW_LIMIT = 2048;

const SECRET_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>"],
  [/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/g, "<redacted-token>"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>"],
  [/["'](?:password|passwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization|client[_-]?secret|credentials?)["']\s*:\s*"(?:[^"\\]|\\.)*"/gi, (match, offset, whole) => {
    const colon = match.indexOf(":");
    return match.slice(0, colon + 1) + '"<redacted>"';
  }],
  [/(\"(?:[^"\\]|\\.)*\")\s*:\s*\"(?:[^"\\]|\\.)*\"/g, (match, quotedKey) => {
    let key;
    try {
      key = JSON.parse(quotedKey);
    } catch {
      return match;
    }
    if (!isSecretKey(key)) return match;
    const colon = match.indexOf(":", quotedKey.length);
    return match.slice(0, colon) + ':"<redacted>"';
  }],
  [/\b(password|passwd|token|secret|api[_-]?key|authorization)\s*["']?\s*[=:]\s*["']?[^\s"',;]+/gi, "$1=<redacted>"],
];

// A JSON/map key such as {"password": "..."} is a credential even when the value
// has no inline key=value form; the key name alone decides it.
const SECRET_KEY = /(?:^|[_-])(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization|auth|cookie|session[_-]?id|client[_-]?secret)(?:$|[_-])/i;

// camelCase keys (accessToken, refreshToken, authToken) are credentials too.
function snakeKey(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();
}

export function isSecretKey(key) {
  if (typeof key !== "string") return false;
  const snake = snakeKey(key);
  return SECRET_KEY.test(key) || SECRET_KEY.test(snake);
}

// Baselines are committed: a credential that reaches a cassette reaches git.
export function redactText(text) {
  let out = String(text ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI, "");
}

export function normalizeText(text, ctx = {}) {
  let out = redactText(stripAnsi(text)).replace(/\r\n/g, "\n");
  const pairs = [];
  if (ctx.repoDir) pairs.push([ctx.repoDir, "<repo>"]);
  if (ctx.projectDir) pairs.push([ctx.projectDir, "<project>"]);
  pairs.push([homedir(), "<home>"], [tmpdir(), "<tmp>"]);
  for (const [from, to] of pairs) {
    if (!from) continue;
    out = out.split(from).join(to);
    // Cassettes are JSON: a Windows path arrives with doubled backslashes.
    const escaped = from.replaceAll("\\", "\\\\");
    out = out.split(escaped).join(to);
    const forward = from.replaceAll("\\", "/");
    if (forward !== from) out = out.split(forward).join(to);
  }
  return out;
}

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export function hashValue(value) {
  return `sha256:${createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16)}`;
}

// A committed cassette stores the 2 KB preview, so the diff cannot see the
// tail. A bounded bag of whole-answer token hashes keeps the tail comparable
// without storing the answer itself.
export function answerSketch(text, buckets = 64) {
  const counts = new Map();
  for (const token of stripAnsi(text).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) {
    // Bucket every token by its hash instead of keeping the first N sorted
    // tokens: a long tail must not fall off the sketch and read as unchanged.
    const hash = createHash("sha256").update(token).digest("hex");
    const bucket = (Number.parseInt(hash.slice(0, 12), 16) % buckets).toString(16);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}:${count}`)
    .join(",");
}

export function mergeSketches(sketches, buckets = 64) {
  const totals = new Map();
  for (const sketch of sketches) {
    for (const part of String(sketch ?? "").split(",")) {
      if (!part) continue;
      const [key, count] = part.split(":");
      totals.set(key, (totals.get(key) ?? 0) + Number(count));
    }
  }
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}:${count}`)
    .join(",");
}

export function preview(text, limit = PREVIEW_LIMIT) {
  const clean = stripAnsi(text);
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit)}\n… (${clean.length - limit} more chars)`;
}
