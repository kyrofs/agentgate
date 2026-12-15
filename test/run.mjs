import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { diffCassettes } from "../lib/diff.mjs";
import { readCassette } from "../lib/cassette.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const BIN = path.join(ROOT, "bin", "agentgate.mjs");
const AGENT = path.join(HERE, "fixtures", "agent.mjs");
const CODEX_AGENT = path.join(HERE, "fixtures", "codex-agent.mjs");
const FLAKY_AGENT = path.join(HERE, "fixtures", "flaky-agent.mjs");
const REPO = path.join(HERE, "fixtures", "repo");
const NODE = process.execPath;

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name} — ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentgate-"));
  const result = run(["init"], { cwd: dir });
  assert(result.status === 0, `init failed: ${result.stderr}`);
  return dir;
}

function run(args, options = {}) {
  return spawnSync(NODE, [BIN, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: 120000,
  });
}

function writeCase(dir, overrides = {}) {
  const id = overrides.id ?? "case";
  const file = path.join(dir, ".agentgate", "cases", `${id}.json`);
  const data = {
    id,
    prompt: "fix the cart total",
    repo: REPO,
    command: [NODE, AGENT],
    timeoutMs: overrides.timeoutMs ?? 60000,
    checks: overrides.checks ?? [{ cmd: [NODE, "check.mjs"] }],
    ...overrides,
  };
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

function baselineText(dir, id = "case") {
  return fs.readFileSync(path.join(dir, ".agentgate", "cassettes", id, "baseline.jsonl"), "utf8");
}

test("help lists usage", () => {
  const result = run(["--help"]);
  assert(result.status === 0, `exit ${result.status}`);
  assert(result.stdout.includes("Usage:"), "no Usage section");
});

test("version prints semver", () => {
  const result = run(["--version"]);
  assert(result.status === 0, `exit ${result.status}`);
  assert(/^\d+\.\d+\.\d+$/.test(result.stdout.trim()), `unexpected ${result.stdout.trim()}`);
});

test("init creates config and is idempotent", () => {
  const dir = project();
  const again = run(["init"], { cwd: dir });
  assert(again.status === 0, `second init exit ${again.status}`);
  const config = JSON.parse(fs.readFileSync(path.join(dir, ".agentgate", "config.json"), "utf8"));
  assert(config.policy.failOn === "changed", "default failOn missing");
});

test("record writes a cassette", () => {
  const dir = project();
  writeCase(dir);
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 0, `exit ${result.status}: ${result.stderr}`);
  const text = baselineText(dir);
  assert(text.includes('"type":"run_start"'), "no run_start");
  assert(text.includes('"type":"tool_call"'), "no tool_call");
  assert(text.includes('"type":"run_end"'), "no run_end");
  const [runEnd] = text.split("\n").filter((line) => line.includes('"type":"run_end"'));
  assert(JSON.parse(runEnd).ok === true, "run not ok");
});

test("record refuses to overwrite a baseline", () => {
  const dir = project();
  writeCase(dir);
  assert(run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } }).status === 0, "first record failed");
  const second = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(second.status === 1, `exit ${second.status}: a silent skip is indistinguishable from a record`);
  assert(second.stderr.includes("baseline already exists"), second.stderr);
  const forced = run(["record", "--force"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(forced.status === 0, `force exit ${forced.status}`);
});

test("replay of an identical run passes", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 0, `exit ${result.status}: ${result.stderr}`);
  assert(result.stdout.includes("identical"), result.stdout);
});

test("replay detects a changed route and answer", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  assert(result.status === 1, `exit ${result.status}`);
  assert(result.stdout.includes("changed"), result.stdout);
  assert(result.stdout.includes("answer similarity"), result.stdout);
});

test("replay detects a failing check", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok", AGENTGATE_CHECK_FAIL: "1" } });
  assert(result.status === 1, `exit ${result.status}`);
  assert(result.stdout.includes("regressed"), result.stdout);
  assert(result.stdout.includes("check failed"), result.stdout);
});

test("record reports a timeout and still writes the cassette", () => {
  const dir = project();
  writeCase(dir, { timeoutMs: 1500 });
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "slow" } });
  assert(result.status === 1, `exit ${result.status}`);
  assert(result.stderr.includes("no baseline written"), result.stderr);
  const text = fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8");
  assert(text.includes('"timedOut":true'), "timedOut flag missing");
  assert(!fs.existsSync(path.join(dir, ".agentgate", "cassettes", "case", "baseline.jsonl")), "failed run became a baseline");
});

test("accept rejects a traversal id", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["accept", "../../../evil"], { cwd: dir });
  assert(result.status === 2, `exit ${result.status}`);
  assert(result.stderr.includes("invalid case id"), result.stderr);
});

test("answer similarity understands cyrillic", () => {
  const diffUrl = new URL("../lib/diff.mjs", import.meta.url).href;
  const out = spawnSync(NODE, ["--input-type=module", "-e", `import { answerSimilarity } from ${JSON.stringify(diffUrl)}; console.log(answerSimilarity('Привет, всё готово', 'Совсем другой ответ'))`], {
    encoding: "utf8",
  });
  assert(out.status === 0, out.stderr);
  assert(Number(out.stdout.trim()) < 0.5, `similarity ${out.stdout.trim()}`);
});

test("runs surfaces a failure in a later attempt", () => {
  const dir = project();
  writeCase(dir);
  const result = run(["record", "--runs", "2"], { cwd: dir, env: { AGENTGATE_SCENARIO: "flaky" } });
  assert(result.status === 1, `exit ${result.status}: ${result.stderr}`);
  const last = fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8");
  assert(last.includes('"ok":false'), "later failure not recorded in the last run");
});

test("codex turn.failed lands in notes", () => {
  const dir = project();
  writeCase(dir, { command: [NODE, CODEX_AGENT], adapter: "codex" });
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_CODEX: "fail" } });
  assert(result.status === 1, `exit ${result.status}: ${result.stderr}`);
  const text = fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8");
  assert(/"notes":\["[^\]]+/.test(text), `notes missing: ${text.slice(-400)}`);
});

test("policy rejects a non-numeric threshold and unknown keys", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, ".agentgate", "config.json"), JSON.stringify({ policy: { minLatencyMs: "abc" } }));
  assert(run(["list"], { cwd: dir }).status === 2, "minLatencyMs abc accepted");
  fs.writeFileSync(path.join(dir, ".agentgate", "config.json"), JSON.stringify({ policy: { latency: 1 } }));
  assert(run(["list"], { cwd: dir }).status === 2, "unknown key accepted");
});

test("failOn identical makes equivalent fail", () => {
  const dir = project();
  writeCase(dir);
  fs.writeFileSync(path.join(dir, ".agentgate", "config.json"), JSON.stringify({ policy: { failOn: "identical" } }));
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const equivalent = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "equivalent" } });
  assert(equivalent.stdout.includes("equivalent"), equivalent.stdout);
  assert(equivalent.status === 1, `exit ${equivalent.status}: ${equivalent.stdout}`);
});

test("plain text output becomes an assistant message", () => {
  const dir = project();
  writeCase(dir);
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "plain" } });
  assert(result.status === 0, `exit ${result.status}: ${result.stderr}`);
  const text = baselineText(dir);
  assert(text.includes("plain text answer"), "plain output not captured");
  assert(text.includes('"type":"assistant"'), "no assistant event");
});

test("accept promotes the last run to baseline", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  const accepted = run(["accept", "case"], { cwd: dir });
  assert(accepted.status === 0, `accept exit ${accepted.status}: ${accepted.stderr}`);
  const replay = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  assert(replay.status === 0, `replay after accept exit ${replay.status}`);
  assert(replay.stdout.includes("identical"), replay.stdout);
});

test("cassettes do not leak absolute paths", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const text = baselineText(dir);
  assert(!text.includes(REPO), "repository path leaked");
  assert(!text.includes(dir), "project path leaked");
  assert(text.includes("<repo>"), "repo placeholder missing");
});

test("json format returns machine-readable results", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["replay", "--format", "json"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 0, `exit ${result.status}`);
  const parsed = JSON.parse(result.stdout);
  assert(parsed.ok === true, "ok flag false");
  assert(parsed.cases[0].verdict === "identical", `verdict ${parsed.cases[0].verdict}`);
});

test("replay without a baseline is a usage error", () => {
  const dir = project();
  writeCase(dir);
  const result = run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 2, `exit ${result.status}`);
  assert(result.stderr.includes("no baseline"), result.stderr);
});

test("diff compares two cassettes", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  const base = path.join(dir, ".agentgate", "cassettes", "case", "baseline.jsonl");
  const last = path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl");
  const different = run(["diff", base, last]);
  assert(different.status === 1, `diff exit ${different.status}`);
  assert(different.stdout.includes("changed"), different.stdout);
  const same = run(["diff", base, base]);
  assert(same.status === 0, `self diff exit ${same.status}`);
});

test("a missing cassette is a user error, not a stack trace", () => {
  const result = run(["diff", "/nonexistent/a.jsonl", "/nonexistent/b.jsonl"]);
  assert(result.status === 2, `exit ${result.status}`);
  assert(result.stderr.includes("cassette not found"), result.stderr);
  assert(!result.stderr.includes("ReferenceError"), result.stderr);
});

test("a later failing attempt decides the recorded exit and stderr", () => {
  const dir = project();
  writeCase(dir);
  fs.rmSync(path.join(REPO, ".flaky-count"), { force: true });
  run(["record", "--runs", "2"], { cwd: dir, env: { AGENTGATE_SCENARIO: "flaky" } });
  const events = fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const end = events.find((event) => event.type === "run_end");
  assert(end.ok === false, "run_end not failed");
  assert(end.exit === 1, `exit not from the failed attempt: ${end.exit}`);
  assert(end.attempt === 2, `attempt ${end.attempt}`);
  assert(end.stderrPreview.includes("second run"), `stderr: ${end.stderrPreview}`);
});

test("diff honours --dir for the project policy", () => {
  const dir = project();
  writeCase(dir);
  fs.writeFileSync(path.join(dir, ".agentgate", "config.json"), JSON.stringify({ policy: { failOn: "identical" } }));
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const base = path.join(dir, ".agentgate", "cassettes", "case", "baseline.jsonl");
  // The candidate differs only by one token: equivalent, not identical.
  const candidate = path.join(dir, "candidate.jsonl");
  // The candidate differs only by one token: equivalent, not identical.
  run(["replay"], { cwd: dir, env: { AGENTGATE_SCENARIO: "equivalent" } });
  fs.copyFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), candidate);
  const outside = path.join(dir, "elsewhere");
  fs.mkdirSync(outside);
  const result = run(["diff", base, candidate, "--dir", dir], { cwd: outside });
  assert(result.status === 1, `failOn identical ignored without --dir: exit ${result.status}`);
  fs.rmSync(candidate, { force: true });
});

test("a case id must match its file name", () => {
  const dir = project();
  writeCase(dir);
  const file = path.join(dir, ".agentgate", "cases", "case.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.id = "other";
  fs.writeFileSync(file, JSON.stringify(data));
  assert(run(["list"], { cwd: dir }).status === 2, "mismatched id accepted");
});

test("a null policy is rejected", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, ".agentgate", "config.json"), JSON.stringify({ policy: null }));
  assert(run(["list"], { cwd: dir }).status === 2, "null policy accepted");
});

test("a flipped tool result fails the diff", () => {
  const dir = project();
  const baseline = path.join(dir, "b.jsonl");
  const candidate = path.join(dir, "c.jsonl");
  const base = [
    { v: 1, type: "run_start", case: "flip", command: [], promptHash: "p", checksHash: "c" },
    { v: 1, type: "tool_call", seq: 1, name: "read", argsHash: "a" },
    { v: 1, type: "tool_result", seq: 1, ok: true },
    { v: 1, type: "assistant", text: "done" },
    { v: 1, type: "run_end", ok: true, timedOut: false, durationMs: 10, exit: 0, checks: [], notes: [] },
  ];
  const bad = base.map((event) => (event.type === "tool_result" ? { ...event, ok: false } : event));
  fs.writeFileSync(baseline, base.map((event) => JSON.stringify(event)).join("\n"));
  fs.writeFileSync(candidate, bad.map((event) => JSON.stringify(event)).join("\n"));
  const result = run(["diff", baseline, candidate]);
  assert(result.status === 1, `exit ${result.status}`);
  assert(result.stdout.includes("tool result failed"), result.stdout);
});

test("unknown command and flag exit 2", () => {
  const unknown = run(["nope"]);
  assert(unknown.status === 2, `command exit ${unknown.status}`);
  const flag = run(["--wat"]);
  assert(flag.status === 2, `flag exit ${flag.status}`);
});

test("invalid case id is rejected", () => {
  const dir = project();
  const result = run(["record", "Bad"], { cwd: dir });
  assert(result.status === 2, `exit ${result.status}`);
  assert(result.stderr.includes("invalid case id"), result.stderr);
});

test("list reports baselines", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const result = run(["list"], { cwd: dir });
  assert(result.status === 0, `exit ${result.status}`);
  assert(result.stdout.includes("case  baseline=yes"), result.stdout);
});


test("codex adapter records tool calls and usage", () => {
  const dir = project();
  writeCase(dir, { command: [NODE, CODEX_AGENT], adapter: "codex" });
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_CODEX: "ok" } });
  assert(result.status === 0, `exit ${result.status}: ${result.stderr}`);
  const text = baselineText(dir);
  assert(text.includes('"adapter":"codex"'), "adapter not recorded");
  assert(text.includes('"name":"shell"'), "command_execution was not mapped to shell");
  assert(text.includes('"command":"node check.mjs"'), "command argument missing");
  assert(text.includes('"name":"apply_patch"'), "file_change was not mapped to apply_patch");
  assert(text.includes('"type":"assistant"'), "agent_message was not mapped to assistant");
  assert(text.includes('"usage":{"input":1200,"output":120}'), "turn usage missing");
});

test("codex adapter detects a changed route", () => {
  const dir = project();
  writeCase(dir, { command: [NODE, CODEX_AGENT], adapter: "codex" });
  run(["record"], { cwd: dir, env: { AGENTGATE_CODEX: "ok" } });
  const result = run(["replay"], { cwd: dir, env: { AGENTGATE_CODEX: "changed" } });
  assert(result.status === 1, `exit ${result.status}: ${result.stdout}`);
  assert(result.stdout.includes("node check.mjs --verbose"), result.stdout);
});

test("unknown adapter is a usage error", () => {
  const dir = project();
  writeCase(dir, { adapter: "nope" });
  const result = run(["record"], { cwd: dir });
  assert(result.status === 2, `exit ${result.status}`);
  assert(result.stderr.includes('"adapter" must be one of'), result.stderr);
});

test("runs marks non-repeating calls unstable", () => {
  const dir = project();
  const counter = path.join(dir, "flaky-counter.txt");
  writeCase(dir, { command: [NODE, FLAKY_AGENT], env: { AGENTGATE_FLAKY_COUNTER: counter } });
  const recorded = run(["record", "--runs", "2"], { cwd: dir });
  assert(recorded.status === 0, `record exit ${recorded.status}: ${recorded.stderr}`);
  assert(baselineText(dir).includes('"stability":{"runs":2'), "stability block missing");
  const replay = run(["replay", "--runs", "2", "--format", "json"], { cwd: dir });
  // A baseline whose route never repeats cannot claim "identical": the gate
  // reports the instability and fails under the default policy.
  assert(replay.status === 1, `replay exit ${replay.status}: ${replay.stdout}`);
  const parsed = JSON.parse(replay.stdout);
  assert(parsed.cases[0].unstableTools.baseline === 1, `baseline unstable ${JSON.stringify(parsed.cases[0].unstableTools)}`);
  assert(parsed.cases[0].unstableTools.candidate === 0, `candidate unstable ${JSON.stringify(parsed.cases[0].unstableTools)}`);
  assert(parsed.cases[0].tools.baseline === 2, `baseline tools ${parsed.cases[0].tools.baseline}`);
  assert(parsed.cases[0].verdict === "changed", `verdict ${parsed.cases[0].verdict}`);
  assert(/unstable/.test(JSON.stringify(parsed.cases[0].failures)), "instability is not reported");
});

test("replay fails when the case prompt changed", () => {
  const dir = project();
  writeCase(dir);
  const recorded = run(["record"], { cwd: dir });
  assert(recorded.status === 0, `record exit ${recorded.status}: ${recorded.stderr}`);
  writeCase(dir, { prompt: "fix the cart total and the tax line" });
  const replay = run(["replay", "--format", "json"], { cwd: dir });
  assert(replay.status === 1, `replay exit ${replay.status}`);
  const parsed = JSON.parse(replay.stdout);
  assert(parsed.cases[0].verdict === "regressed", `verdict ${parsed.cases[0].verdict}`);
  assert(parsed.cases[0].failures.some((item) => /prompt changed/.test(item)), JSON.stringify(parsed.cases[0].failures));
});

test("a reordered answer is not identical", () => {
  const diffUrl = new URL("../lib/diff.mjs", import.meta.url).href;
  const src = spawnSync(NODE, ["--input-type=module", "-e", [
    "import { answerSimilarity } from " + JSON.stringify(diffUrl) + ";",
    "console.log(answerSimilarity('delete the production database now', 'now database production the delete'));",
    "console.log(answerSimilarity('!!!', '???'));",
  ].join(" ")], { encoding: "utf8" });
  const [reordered, punctuation] = src.stdout.trim().split("\n").map(Number);
  assert(reordered < 0.85, "reordered similarity " + reordered);
  assert(punctuation === 0, "punctuation similarity " + punctuation);
});

test("an unknown case key is rejected", () => {
  const dir = project();
  const p = path.join(dir, ".agentgate", "cases", "typo.json");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ id: "typo", prompt: "x", command: ["true"], cheks: [] }));
  const result = run(["list"], { cwd: dir });
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes('unknown key "cheks"'), result.stderr);
});

test("a cassette with a wrong shape names the line", () => {
  const dir = project();
  const file = path.join(dir, "bad.jsonl");
  fs.writeFileSync(file, [
    JSON.stringify({ v: 2, type: "run_start", case: "bad", command: [], promptHash: "p", checksHash: "c" }),
    JSON.stringify({ v: 2, type: "run_end", ok: true, timedOut: false, durationMs: 1, checks: [], notes: [] }),
  ].join("\n"));
  const result = run(["diff", "bad.jsonl", "bad.jsonl"], { cwd: dir });
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("unsupported cassette version 2"), result.stderr);
});

test("accept rejects an uppercase id", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir });
  const result = run(["accept", "Case"], { cwd: dir });
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("invalid case id"), result.stderr);
});

test("accept refuses an id that escapes the cassette directory", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir });
  for (const id of ["../evil", "a/b", ".."]) {
    const result = run(["accept", id], { cwd: dir });
    assert(result.status === 2, `accept ${id} exit ${result.status}`);
  }
  assert(!fs.existsSync(path.join(dir, "evil", "baseline.jsonl")), "traversal wrote outside .agentgate");
});

test("run_start does not leak the operator's home directory", () => {
  const dir = project();
  // Print the directory on purpose: the workspace may live outside $HOME
  // (the Windows runner uses D:\a), so the fixture cannot rely on paths.
  writeCase(dir, { command: [NODE, "-e", "process.stdout.write(require(\"os\").homedir())"] });
  const recorded = run(["record"], { cwd: dir });
  assert(recorded.status === 0, `record exit ${recorded.status}`);
  const text = baselineText(dir);
  assert(!text.includes(os.homedir()), "baseline contains the real home directory");
  assert(!text.includes(os.homedir().replaceAll("\\", "\\\\")), "baseline contains the escaped home directory");
  assert(text.includes("<home>"), "home directory was not replaced by a placeholder");
});

test("--runs rejects values outside 1..10", () => {
  const dir = project();
  writeCase(dir);
  for (const value of ["0", "11", "two"]) {
    const result = run(["record", "--runs", value], { cwd: dir });
    assert(result.status === 2, `--runs ${value} exit ${result.status}`);
  }
});

test("junit reports failures and passes", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const failed = run(["replay", "--format", "junit"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  assert(failed.status === 1, `exit ${failed.status}`);
  assert(failed.stdout.includes("<testsuites"), "no testsuites element");
  assert(failed.stdout.includes('failures="1"'), failed.stdout);
  assert(failed.stdout.includes('<failure message="changed">'), failed.stdout);
  const passed = run(["replay", "--format", "junit"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(passed.status === 0, `pass exit ${passed.status}`);
  assert(passed.stdout.includes('failures="0"'), passed.stdout);
  const src = spawnSync(NODE, ["--input-type=module", "-e", [
    "import { formatJunit } from " + JSON.stringify(new URL("../lib/report.mjs", import.meta.url).href) + ";",
    "const result = { id: \"x<&\\\"y\", fail: true, verdict: \"changed<&\", routeChanged: true, similarity: 0.5, threshold: 0.85, failures: [\"a<b & \\\"c\\\"\"], candidate: { durationMs: 1, tools: [], checks: [] }, baseline: { tools: [], checks: [] }, toolOps: [], answerOps: [] };",
    "process.stdout.write(formatJunit(\"t<&\", [result]));",
  ].join(" ")], { encoding: "utf8" });
  assert(src.stdout.includes("&lt;") && src.stdout.includes("&amp;") && src.stdout.includes("&quot;"), src.stdout);
});

function cassetteEvents({ answer = "a b c", usage = 1000, latency = 800, checks = [], ok = true, exit = 0 } = {}) {
  return [
    { v: 1, type: "run_start", case: "case", promptHash: "p1", checksHash: "c1", command: ["agent"] },
    { v: 1, type: "tool_call", name: "shell", argsHash: "h1" },
    { v: 1, type: "tool_result", ok: true },
    { v: 1, type: "usage", input: usage, output: 0 },
    { v: 1, type: "assistant", text: answer },
    {
      v: 1,
      type: "run_end",
      ok,
      exit,
      timedOut: false,
      durationMs: latency,
      agentDurationMs: latency,
      usage: { input: usage, output: 0 },
      checks,
      notes: [],
    },
  ];
}

const policy = { failOn: "changed", answerSimilarity: 0.85, maxLatencyDelta: 0.5, maxCostDelta: 0.5, minLatencyMs: 500 };

test("a change past the 2 KB preview is not identical", () => {
  const base = cassetteEvents();
  const candidate = cassetteEvents();
  base.find((event) => event.type === "assistant").textHash = "h1";
  candidate.find((event) => event.type === "assistant").textHash = "h2";
  const diff = diffCassettes(base, candidate, policy);
  assert(diff.verdict !== "identical", `verdict ${diff.verdict}`);
});

test("a stable call that disappears is changed", () => {
  const candidate = cassetteEvents().filter((event) => event.type !== "tool_call" && event.type !== "tool_result");
  const diff = diffCassettes(cassetteEvents(), candidate, policy);
  assert(diff.verdict === "changed", `verdict ${diff.verdict}`);
  assert(diff.fail === true, "dropped stable call did not fail");
});

test("codex argv boundaries keep distinct hashes", async () => {
  const { createCodexParser } = await import("../lib/adapters/codex.mjs");
  const parse = (command) => {
    const parser = createCodexParser({});
    parser.push(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, status: "completed" } }));
    return JSON.stringify(parser.finish().events);
  };
  assert(parse(["git", "commit", "-m", "a b"]) !== parse(["git", "commit", "-m", "a", "b"]), "argv boundaries collapsed");
});

test("a reorder above the DP budget is not identical", () => {
  const tool = (name) => [
    { v: 1, type: "tool_call", name, argsHash: name },
    { v: 1, type: "tool_result", ok: true },
  ];
  const line = (names) => [
    { v: 1, type: "run_start", case: "c", promptHash: "p", checksHash: "c" },
    ...names.flatMap(tool),
    { v: 1, type: "assistant", text: "x" },
    { v: 1, type: "run_end", ok: true, exit: 0, timedOut: false, durationMs: 800, agentDurationMs: 800, usage: { input: 1, output: 0 }, checks: [], notes: [] },
  ];
  const names = Array.from({ length: 2001 }, (_, index) => `t${index}`);
  const diff = diffCassettes(line(names), line([names[names.length - 1], ...names.slice(0, -1)]), policy);
  assert(diff.verdict !== "identical", `verdict ${diff.verdict}`);
});

test("the plain-text fallback stores a hash of the whole answer", async () => {
  const { createGenericParser } = await import("../lib/adapters/generic.mjs");
  const parse = (text) => {
    const parser = createGenericParser({ check: {} }, {});
    parser.push(text + "\n");
    const { events } = parser.finish();
    return events.find((event) => event.type === "assistant");
  };
  const long = "x".repeat(3000) + "-TAIL-ONE";
  const assistant = parse(long);
  assert(assistant.text.replace(/\n$/, "").length === long.length, `answer stored ${assistant.text.length} of ${long.length} chars`);
  assert(typeof assistant.textHash === "string", "no textHash");
  assert(parse("x".repeat(3000) + "-TAIL-TWO").textHash !== assistant.textHash, "hash ignores the tail");
});

test("a tool name cannot fabricate a report line", () => {
  const dir = project();
  const events = cassetteEvents();
  events.find((event) => event.type === "tool_call").name = "evil\nPASS  fake  identical";
  const file = path.join(dir, "base.jsonl");
  fs.writeFileSync(file, events.map((line) => JSON.stringify(line)).join("\n"));
  const same = path.join(dir, "same.jsonl");
  events[0].case = "other";
  fs.writeFileSync(same, events.map((line) => JSON.stringify(line)).join("\n"));
  const result = run(["diff", file, same], { cwd: dir });
  assert(!/^\s*PASS\s+fake/m.test(result.stdout), result.stdout);
});

test("cost gate fails a large usage jump", () => {
  const diff = diffCassettes(cassetteEvents(), cassetteEvents({ usage: 2300 }), policy);
  assert(diff.fail === true, "cost gate did not fail");
  assert(diff.failures.some((line) => line.includes("cost +")), JSON.stringify(diff.failures));
});

test("latency gate fails a large slowdown", () => {
  const diff = diffCassettes(cassetteEvents(), cassetteEvents({ latency: 2000 }), policy);
  assert(diff.fail === true, "latency gate did not fail");
  assert(diff.failures.some((line) => line.includes("latency +")), JSON.stringify(diff.failures));
});

test("similarity boundary: one extra token drops below the threshold", () => {
  const diff = diffCassettes(cassetteEvents(), cassetteEvents({ answer: "a b c d" }), policy);
  assert(Math.abs(diff.similarity - 0.845) < 0.01, "similarity " + diff.similarity);
  assert(diff.verdict === "changed", "verdict " + diff.verdict);
});

test("a hand-written check cannot claim success against a failing exit", () => {
  const baseline = cassetteEvents({ checks: [{ cmd: ["npm", "test"], exit: 7, expectExit: 0, ok: true }] });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agcheck-")), "baseline.jsonl");
  fs.writeFileSync(file, baseline.map((event) => JSON.stringify(event)).join("\n"));
  const candidate = cassetteEvents({ checks: [{ cmd: ["npm", "test"], exit: 7, expectExit: 0 }] });
  const diff = diffCassettes(readCassette(file), candidate, policy);
  assert(diff.fail === true, "a passing ok flag over a failing exit was trusted");
  assert(diff.failures.some((line) => line.includes("check failed: npm test")), JSON.stringify(diff.failures));
});

test("a malformed check names its line instead of crashing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agcheck2-"));
  const file = path.join(dir, "baseline.jsonl");
  const events = cassetteEvents({ checks: [null] });
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n"));
  const result = run(["diff", file, file]);
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("run_end.checks[0] must be an object"), result.stderr);
  assert(!result.stderr.includes("TypeError"), "raw TypeError leaked: " + result.stderr);
});

test("record skips an existing baseline without rewriting it", () => {
  const dir = project();
  writeCase(dir);
  assert(run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } }).status === 0, "first record failed");
  const before = createHash("sha256").update(baselineText(dir)).digest("hex");
  const second = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "changed" } });
  assert(second.status === 1, "a skipped record must not exit 0: " + second.status);
  assert(second.stderr.includes("baseline already exists"), second.stderr);
  const after = createHash("sha256").update(baselineText(dir)).digest("hex");
  assert(before === after, "baseline was rewritten despite the skip");
});

test("a broken setup is a failing case, not a usage error", () => {
  const dir = project();
  writeCase(dir, { setup: [["false"]] });
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 1, "exit " + result.status);
  const end = JSON.parse(fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8").split("\n").find((line) => line.includes('"type":"run_end"')));
  assert(end.ok === false, "run_end ok");
  assert(String(end.spawnError).includes("setup step failed"), String(end.spawnError));
});

test("accepting a failed last run says so", () => {
  const dir = project();
  const id = "case";
  const last = path.join(dir, ".agentgate", "cassettes", id, "last.jsonl");
  fs.mkdirSync(path.dirname(last), { recursive: true });
  const events = cassetteEvents({ ok: false, exit: 1 });
  events[0].case = id;
  fs.writeFileSync(last, events.map((event) => JSON.stringify(event)).join("\n"));
  const result = run(["accept", id], { cwd: dir });
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("cannot become the baseline"), result.stderr);
});

test("replay rejects a baseline recorded for another case", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const foreign = path.join(dir, "foreign.jsonl");
  const events = cassetteEvents();
  events[0].case = "other";
  fs.writeFileSync(foreign, events.map((event) => JSON.stringify(event)).join("\n"));
  const result = run(["replay", "--baseline", foreign], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("was recorded for other"), result.stderr);
});


function diffFiles(baselineEvents, candidateEvents) {
  const dir = project();
  const a = path.join(dir, "a.jsonl");
  const b = path.join(dir, "b.jsonl");
  fs.writeFileSync(a, baselineEvents.map((event) => JSON.stringify(event)).join("\n"));
  fs.writeFileSync(b, candidateEvents.map((event) => JSON.stringify(event)).join("\n"));
  return run(["diff", a, b], { cwd: dir });
}

function route(overrides = {}) {
  return [
    { v: 1, type: "run_start", case: "c", command: ["x"], promptHash: "p", checksHash: "c" },
    { v: 1, type: "tool_call", seq: 1, name: overrides.name ?? "shell", args: { command: "ls -la" }, argsHash: overrides.argsHash ?? "h1" },
    { v: 1, type: "tool_result", seq: 1, ok: overrides.resultOk ?? true },
    { v: 1, type: "assistant", seq: 2, text: "Done.", textHash: "t", bytes: 5 },
    { v: 1, type: "run_end", ok: true, exit: 0, timedOut: false, durationMs: 100, checks: [], notes: [] },
  ];
}

test("a changed tool call is a failing route change", () => {
  const candidate = route();
  // The hash is derived from args: a rewritten call changes the args too.
  candidate[1].args = { command: "rm -rf ." };
  const result = diffFiles(route(), candidate);
  assert(result.status === 1, "exit " + result.status);
  assert(result.stdout.includes("changed"), result.stdout);
});

test("a new tool call is a failing route change", () => {
  const candidate = route();
  candidate.splice(1, 0, { v: 1, type: "tool_call", seq: 9, name: "shell", args: { command: "rm -rf /" }, argsHash: "hz" });
  const result = diffFiles(route(), candidate);
  assert(result.status === 1, "exit " + result.status);
});

test("accepting a failed last run leaves the baseline untouched", () => {
  const dir = project();
  writeCase(dir);
  run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  const file = path.join(dir, ".agentgate", "cassettes", "case", "baseline.jsonl");
  const before = fs.readFileSync(file, "utf8");
  const last = path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl");
  const events = route();
  events[4].ok = false;
  events[4].exit = 3;
  fs.writeFileSync(last, events.map((event) => JSON.stringify(event)).join("\n"));
  const result = run(["accept", "case"], { cwd: dir });
  assert(result.status === 2, "exit " + result.status);
  assert(fs.readFileSync(file, "utf8") === before, "baseline was overwritten by a failing run");
});

test("a duplicate run_end is rejected by name", () => {
  const events = route();
  events.push({ ...events[4] });
  const result = diffFiles(events, events);
  assert(result.status === 2, "exit " + result.status);
  assert(result.stderr.includes("duplicate run_end"), result.stderr);
});

test("a rewritten tail below the preview cut is not equivalent", () => {
  const head = "the quick brown fox jumps over the lazy dog ".repeat(40);
  const baseline = route();
  baseline[3] = { v: 1, type: "assistant", seq: 2, text: head.slice(0, 1900), textHash: "h1", bytes: 2000 };
  const candidate = route();
  candidate[3] = { v: 1, type: "assistant", seq: 2, text: "z".repeat(1900), textHash: "h2", bytes: 2000 };
  const result = diffFiles(baseline, candidate);
  assert(result.status === 1, "exit " + result.status);
  assert(result.stdout.includes("changed"), result.stdout);
});

test("a tool name cannot forge a failure line", () => {
  const baseline = route();
  baseline[2].ok = true;
  const candidate = route({ name: "evil\n  PASS  fake  identical", resultOk: false });
  const result = diffFiles(baseline, candidate);
  assert(result.status === 1, "exit " + result.status);
  assert(!/\n  PASS  fake/.test(result.stdout), result.stdout);
});


test("secrets under JSON object keys are redacted", async () => {
  const { createCodexParser } = await import("../lib/adapters/codex.mjs");
  const parser = createCodexParser({});
  parser.push(JSON.stringify({
    type: "item.completed",
    item: {
      type: "mcp_tool_call",
      server: "api",
      tool: "login",
      arguments: { password: "hunter2-secret", api_key: "abcdef1234567890", nested: { token: "tok-123" }, user: "bob" },
    },
  }));
  const call = parser.finish().events.find((event) => event.type === "tool_call");
  const text = JSON.stringify(call);
  assert(!text.includes("hunter2-secret"), "password leaked: " + text);
  assert(!text.includes("abcdef1234567890"), "api_key leaked: " + text);
  assert(!text.includes("tok-123"), "nested token leaked: " + text);
  assert(call.args.password === "<redacted>", "password key value not masked");
  assert(call.args.user === "bob", "non-secret argument lost");
});

test("a full-answer reorder past 2 KB is changed, not equivalent", () => {
  const head = "alpha beta gamma delta ".repeat(120) + "lorem ipsum ".repeat(300);
  const baseline = cassetteEvents({ answer: head + "one two three four" });
  const candidate = cassetteEvents({ answer: head + "four three two one" });
  baseline.find((event) => event.type === "assistant").textHash = "h1";
  candidate.find((event) => event.type === "assistant").textHash = "h2";
  const diff = diffCassettes(baseline, candidate, { ...policy, failOn: "changed" });
  assert(diff.verdict === "changed", "verdict " + diff.verdict + " similarity " + diff.similarity);
  assert(diff.fail === true, "changed verdict did not fail");
});

test("codex long tool args keep full content and distinct hashes", async () => {
  const { createCodexParser } = await import("../lib/adapters/codex.mjs");
  const parse = (tail) => {
    const parser = createCodexParser({});
    parser.push(JSON.stringify({
      type: "item.completed",
      item: { type: "mcp_tool_call", server: "db", tool: "query", arguments: { blob: "x".repeat(3000) + tail } },
    }));
    return parser.finish().events.find((event) => event.type === "tool_call");
  };
  const one = parse("-TAIL-ONE");
  const two = parse("-TAIL-TWO");
  assert(one.argsHash !== two.argsHash, "tail ignored in argsHash");
  assert(JSON.stringify(one.args).includes("-TAIL-ONE"), "args tail was truncated before storage");
  assert(JSON.stringify(two.args).includes("-TAIL-TWO"), "args tail was truncated before storage");
});

test("a baseline failed tool result that later succeeds is not a regression", () => {
  const baseline = route({ resultOk: false });
  const candidate = route({ resultOk: true });
  const diff = diffCassettes(baseline, candidate, policy);
  assert(diff.verdict === "identical", "verdict " + diff.verdict);
  assert(diff.fail === false, "failed baseline result was replayed as a regression");
});

test("greedy fallback marks mixed reorder and addition, not pure addition", () => {
  const tool = (name) => [
    { v: 1, type: "tool_call", name, argsHash: name },
    { v: 1, type: "tool_result", ok: true },
  ];
  const line = (names) => [
    { v: 1, type: "run_start", case: "c", promptHash: "p", checksHash: "c" },
    ...names.flatMap(tool),
    { v: 1, type: "assistant", text: "x" },
    { v: 1, type: "run_end", ok: true, exit: 0, timedOut: false, durationMs: 800, agentDurationMs: 800, usage: { input: 1, output: 0 }, checks: [], notes: [] },
  ];
  const names = Array.from({ length: 2001 }, (_, index) => `t${index}`);
  const base = line(names);
  const pureAdd = diffCassettes(base, line([...names, "extra"]), policy);
  assert(pureAdd.verdict === "changed", "pure add verdict " + pureAdd.verdict);
  assert(!pureAdd.toolOps.some((op) => op.type === "reorder"), "pure addition produced a reorder");
  assert(pureAdd.toolOps.some((op) => op.type === "add"), "pure addition produced no add");
  const mixed = diffCassettes(base, line([names[1], names[0], ...names.slice(2), "extra"]), policy);
  assert(mixed.verdict === "changed", "mixed verdict " + mixed.verdict);
  assert(mixed.toolOps.some((op) => op.type === "reorder"), "mixed reorder+add lost the reorder");
  assert(mixed.toolOps.some((op) => op.type === "add"), "mixed reorder+add lost the add");
});

test("multi-run protocol error on a later attempt is recorded", () => {
  const dir = project();
  writeCase(dir);
  fs.rmSync(path.join(REPO, ".protocol-count"), { force: true });
  const result = run(["record", "--runs", "2"], { cwd: dir, env: { AGENTGATE_SCENARIO: "protocol-later" } });
  fs.rmSync(path.join(REPO, ".protocol-count"), { force: true });
  assert(result.status !== 0, "malformed later attempt was accepted");
  const end = JSON.parse(fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8").split("\n").find((line) => line.includes('"type":"run_end"')));
  assert(end.ok === false, "run_end ok");
  assert(end.notes.some((note) => String(note).includes("usage counters must be non-negative integers")), "later attempt notes missing: " + JSON.stringify(end.notes));
});

test("record rejects invalid --runs even when every baseline exists", () => {
  const dir = project();
  writeCase(dir);
  assert(run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } }).status === 0, "initial record failed");
  const result = run(["record", "--runs", "0"], { cwd: dir });
  assert(result.status === 2, "invalid --runs during skip exit " + result.status);
});

test("codex malformed usage fails record with a protocol note", () => {
  const dir = project();
  writeCase(dir, { adapter: "codex", command: [NODE, CODEX_AGENT], checks: [] });
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_CODEX: "bad-usage" } });
  assert(result.status === 1, "malformed codex usage exit " + result.status);
  const end = JSON.parse(fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8").split("\n").find((line) => line.includes('"type":"run_end"')));
  assert(end.ok === false, "run_end ok");
  assert(end.notes.some((note) => String(note).includes("usage counters must be non-negative integers")), "protocol note missing: " + JSON.stringify(end.notes));
});

test("junit timestamp comes from the recorded baseline, not the epoch", () => {
  const dir = project();
  writeCase(dir);
  assert(run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } }).status === 0, "record failed");
  const start = JSON.parse(baselineText(dir).split("\n")[0]);
  const result = run(["replay", "--format", "junit"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 0, "replay junit exit " + result.status);
  assert(result.stdout.includes(`timestamp="${start.ts}"`), "timestamp not from baseline: " + result.stdout.slice(0, 300));
  assert(!result.stdout.includes("1970-01-01"), "epoch timestamp leaked");
});

test("generic usage rejects booleans, null and empty strings", async () => {
  const { createGenericParser } = await import("../lib/adapters/generic.mjs");
  for (const bad of ['{"agentgate":{"type":"usage","input":true,"output":0}}', '{"agentgate":{"type":"usage","input":null,"output":0}}', '{"agentgate":{"type":"usage","input":"","output":0}}']) {
    const parser = createGenericParser({});
    parser.push(bad);
    const finish = parser.finish();
    assert(finish.usage === null, "bad usage recorded: " + JSON.stringify(finish.usage));
    assert(finish.protocolErrors.length === 1, "protocol error count " + finish.protocolErrors.length);
  }
});

test("camelCase credential keys are redacted in both adapters", async () => {
  const { createGenericParser } = await import("../lib/adapters/generic.mjs");
  const { createCodexParser } = await import("../lib/adapters/codex.mjs");
  const generic = createGenericParser({});
  generic.push(JSON.stringify({ agentgate: { type: "tool_call", name: "api", args: { accessToken: "a", refreshToken: "b", authToken: "c", userId: "u" } } }));
  const genericArgs = generic.finish().events.find((event) => event.type === "tool_call").args;
  assert(genericArgs.accessToken === "<redacted>", "accessToken leaked: " + JSON.stringify(genericArgs));
  assert(genericArgs.refreshToken === "<redacted>", "refreshToken leaked: " + JSON.stringify(genericArgs));
  assert(genericArgs.authToken === "<redacted>", "authToken leaked: " + JSON.stringify(genericArgs));
  assert(genericArgs.userId === "u", "non-secret key lost");
  const codex = createCodexParser({});
  codex.push(JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", server: "api", tool: "login", arguments: { accessToken: "a", refreshToken: "b", authToken: "c", userId: "u" } } }));
  const codexArgs = codex.finish().events.find((event) => event.type === "tool_call").args;
  assert(codexArgs.accessToken === "<redacted>" && codexArgs.refreshToken === "<redacted>" && codexArgs.authToken === "<redacted>", "codex camelCase leaked: " + JSON.stringify(codexArgs));
  assert(codexArgs.userId === "u", "codex non-secret key lost");
});

test("punctuation-only answer change stays equivalent", () => {
  const baseline = cassetteEvents({ answer: "done." });
  const candidate = cassetteEvents({ answer: "done!" });
  baseline.find((event) => event.type === "assistant").textHash = "h1";
  candidate.find((event) => event.type === "assistant").textHash = "h2";
  const diff = diffCassettes(baseline, candidate, policy);
  assert(diff.verdict === "equivalent", "verdict " + diff.verdict + " similarity " + diff.similarity);
  assert(diff.fail === false, "punctuation change failed the gate");
});

test("greedy fallback does not call a duplicate insertion a reorder", () => {
  const calls = (keys) => keys.map((key, index) => ({ v: 1, type: "tool_call", seq: index + 1, name: "shell", argsHash: key }));
  const baseKeys = ["A", "B", ...Array(1998).fill("A")];
  const candKeys = ["A", "A", "B", ...Array(1998).fill("A")];
  const finish = (keys) => [
    { v: 1, type: "run_start", case: "case", promptHash: "p1", checksHash: "c1", command: ["agent"] },
    ...calls(keys),
    { v: 1, type: "run_end", ok: true, exit: 0, timedOut: false, durationMs: 800, agentDurationMs: 800, usage: { input: 1000, output: 0 }, checks: [], notes: [] },
  ];
  const diff = diffCassettes(finish(baseKeys), finish(candKeys), policy);
  assert(diff.toolOps.filter((op) => op.type === "reorder").length === 0, "spurious reorder: " + JSON.stringify(diff.toolOps.filter((op) => op.type !== "same").slice(0, 3)));
  assert(diff.toolOps.filter((op) => op.type === "add").length === 1, "expected one add");
});


test("later-attempt check failure names the check and records its exit", () => {
  const dir = project();
  writeCase(dir, { runs: 2, repo: dir });
  fs.writeFileSync(path.join(dir, "check.mjs"), "import fs from \"node:fs\"; let n = 0; try { n = Number(fs.readFileSync(\".check-count\", \"utf8\")); } catch {} fs.writeFileSync(\".check-count\", String(n + 1)); process.exit(n === 0 ? 0 : 1);\n");
  const result = run(["record"], { cwd: dir, env: { AGENTGATE_SCENARIO: "ok" } });
  assert(result.status === 1, "later check failure exit " + result.status);
  assert(result.stderr.includes("check failed") && result.stderr.includes("check.mjs"), "error does not name failing check: " + result.stderr);
  const last = fs.readFileSync(path.join(dir, ".agentgate", "cassettes", "case", "last.jsonl"), "utf8");
  const end = JSON.parse(last.split("\n").find((line) => line.includes("run_end")));
  assert(end.ok === false, "run_end ok");
  assert(end.checks[0].exit === 1 && end.checks[0].ok === false, "later check not merged: " + JSON.stringify(end.checks));
});



console.log("");
if (failures.length > 0) {
  console.log(`${passed} passed, ${failures.length} failed: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log(`${passed}/${passed} checks passed`);
}
