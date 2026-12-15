#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UserError } from "../lib/errors.mjs";
import { configFile, DEFAULT_POLICY, loadConfig } from "../lib/config.mjs";
import { casesDir, listCaseIds, loadCase } from "../lib/case.mjs";
import { assertWritable, cassetteFile, readCassette, writeCassette } from "../lib/cassette.mjs";
import { killActive } from "../lib/runner.mjs";
import { runCase } from "../lib/runner.mjs";
import { diffCassettes } from "../lib/diff.mjs";
import { formatJson, formatJunit, formatMarkdown, formatTerminal } from "../lib/report.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8"));
const VERSION = PACKAGE.version;

const HELP = `agentgate ${VERSION} — record agent traces as cassettes and gate behaviour changes

Usage:
  agentgate init [--dir <path>]
  agentgate list [--all] [--dir <path>]
  agentgate record [case...] [--all] [--force] [--runs <n>] [--dir <path>]
  agentgate replay [case...] [--format terminal|json|junit|md] [--baseline <file>] [--runs <n>] [--dir <path>]
  agentgate accept <case> [--dir <path>]
  agentgate diff <baseline.jsonl> <candidate.jsonl> [--format terminal|json|junit|md]
  agentgate --help | --version

Commands:
  init      create .agentgate/ with default config and cases directory
  list      show cases and whether a baseline cassette exists
  record    run cases and write baseline cassettes (refuses to overwrite without --force)
  replay    run cases again, diff against baselines, exit 1 when policy fails
  accept    promote the last replay cassette to baseline
  diff      compare two cassettes without running anything

Exit codes: 0 pass, 1 gate failure, 2 usage or configuration error.`;

const BOOLEAN_FLAGS = new Set(["force", "all", "help", "version"]);
const VALUE_FLAGS = new Set(["dir", "format", "baseline", "runs"]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-V") {
      flags.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const value = eq === -1 ? argv[index + 1] : arg.slice(eq + 1);
      if (VALUE_FLAGS.has(name)) {
        if (eq === -1 && String(value ?? "").startsWith("--")) {
          throw new UserError(`missing value for --${name}`);
        }
        if (eq === -1) index += 1;
        if (value === undefined || value === "") throw new UserError(`missing value for --${name}`);
        flags[name] = value;
      } else if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
      } else {
        throw new UserError(`unknown flag --${name}`);
      }
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function projectDirOf(flags) {
  return flags.dir ? path.resolve(flags.dir) : process.cwd();
}

function selectCases(projectDir, ids, flags) {
  const known = listCaseIds(projectDir);
  const wanted = ids.length > 0 && !flags.all ? ids : known;
  if (wanted.length === 0) {
    throw new UserError(`no cases found in ${casesDir(projectDir)}; add a case JSON or run 'agentgate init'`);
  }
  return wanted.map((id) => loadCase(projectDir, id));
}

function describeFailure(run) {
  if (run.spawnError) return `did not start: ${run.spawnError}`;
  if (run.protocolErrors?.length) return `protocol error: ${run.protocolErrors[0]}`;
  if (run.timedOut) return "timed out";
  if (run.exit !== 0) return `exit ${run.exit}`;
  const failed = run.checks.filter((check) => !check.ok);
  if (failed.length > 0) return `check failed: ${failed.map((check) => check.cmd.join(" ")).join(", ")}`;
  return "failed";
}

function print(format, title, results) {
  if (format === "json") console.log(formatJson(title, results));
  else if (format === "md") console.log(formatMarkdown(title, results));
  else if (format === "junit") console.log(formatJunit(title, results));
  else console.log(formatTerminal(title, results));
}

function checkFormat(format) {
  if (!["terminal", "json", "junit", "md"].includes(format)) {
    throw new UserError(`unknown format ${JSON.stringify(format)}; use terminal, json, junit or md`);
  }
  return format;
}

function runOptions(flags) {
  if (flags.runs === undefined) return {};
  const runs = Number(flags.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new UserError("--runs must be an integer between 1 and 10");
  return { runs };
}

function cmdInit(projectDir) {
  fs.mkdirSync(casesDir(projectDir), { recursive: true });
  fs.mkdirSync(path.join(projectDir, ".agentgate", "cassettes"), { recursive: true });
  if (!fs.existsSync(configFile(projectDir))) {
    fs.writeFileSync(configFile(projectDir), `${JSON.stringify({ policy: DEFAULT_POLICY }, null, 2)}\n`);
  }
  // last.jsonl is a scratch artifact: keep it out of version control as the
  // README promises, without touching the user's root .gitignore.
  const ignore = path.join(projectDir, ".agentgate", ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "last.jsonl\ncases/*.last.jsonl\n");
  console.log(`initialized ${path.join(projectDir, ".agentgate")}`);
}

function cmdList(projectDir) {
  loadConfig(projectDir);
  const ids = listCaseIds(projectDir);
  if (ids.length === 0) {
    console.log("no cases");
    return;
  }
  for (const id of ids) {
    // list is a validation surface too: a case whose internal id disagrees with
    // its file name must not appear as a healthy baseline.
    loadCase(projectDir, id);
    const baseline = fs.existsSync(cassetteFile(projectDir, id, "baseline"));
    const last = fs.existsSync(cassetteFile(projectDir, id, "last"));
    console.log(`${id}  baseline=${baseline ? "yes" : "no"}  last=${last ? "yes" : "no"}`);
  }
}

async function cmdRecord(projectDir, ids, flags) {
  // Two positional arguments for one case would record it, then overwrite the
  // baseline silently while the second copy was never compared.
  if (new Set(ids).size !== ids.length) throw new UserError("the same case id was given more than once");
  const selected = selectCases(projectDir, ids, flags);
  const options = runOptions(flags);
  const cases = [];
  let failed = 0;
  for (const kase of selected) {
    if (fs.existsSync(cassetteFile(projectDir, kase.id, "baseline")) && !flags.force) {
      console.error(`skip ${kase.id}: baseline already exists (use --force to overwrite)`);
      failed += 1;
      continue;
    }
    cases.push(kase);
  }
  for (const kase of cases) {
    const run = await runCase(projectDir, kase, VERSION, runOptions(flags));
    const baseline = cassetteFile(projectDir, kase.id, "baseline");
    // A failed run must never become the reference: replay would compare the
    // next candidate against a crash and call a healthy run "identical".
    writeCassette(cassetteFile(projectDir, kase.id, "last"), run.events, projectDir);
    if (!run.ok) {
      failed += 1;
      console.error(`record ${kase.id}: the run failed (${describeFailure(run)}); no baseline written`);
      continue;
    }
    writeCassette(baseline, run.events, projectDir);
    console.log(`recorded ${kase.id}: ${run.events.length} events, ${run.durationMs}ms -> ${path.relative(projectDir, baseline)}`);
  }
  return failed > 0 ? 1 : 0;
}

async function cmdReplay(projectDir, ids, flags) {
  const format = checkFormat(flags.format ?? "terminal");
  const config = loadConfig(projectDir);
  const cases = selectCases(projectDir, ids, flags);
  const results = [];
  for (const kase of cases) {
    const baselineFile = flags.baseline ? path.resolve(projectDir, flags.baseline) : cassetteFile(projectDir, kase.id, "baseline");
    if (!fs.existsSync(baselineFile)) {
      throw new UserError(`no baseline for ${kase.id} at ${baselineFile}; run 'agentgate record ${kase.id}' first`);
    }
    const baselineEvents = readCassette(baselineFile);
    const started = baselineEvents.find((event) => event.type === "run_start");
    if (started?.case !== kase.id) {
      throw new UserError(`baseline ${baselineFile} was recorded for ${started?.case ?? "?"}, not ${kase.id}`);
    }
    const run = await runCase(projectDir, kase, VERSION, runOptions(flags));
    writeCassette(cassetteFile(projectDir, kase.id, "last"), run.events, projectDir);
    const diff = diffCassettes(baselineEvents, run.events, config.policy);
    results.push({ id: kase.id, ...diff });
  }
  print(format, "agentgate replay", results);
  return results.some((result) => result.fail) ? 1 : 0;
}

const CASE_ID = /^[a-z0-9][a-z0-9._-]*$/;

function cmdAccept(projectDir, id) {
  if (!id) throw new UserError("usage: agentgate accept <case>");
  // A case id becomes a directory component: path characters would let
  // "accept ../../../x" write outside .agentgate.
  if (!CASE_ID.test(id)) throw new UserError(`invalid case id ${JSON.stringify(id)}: use letters, digits, ".", "_" or "-"`);
  const last = cassetteFile(projectDir, id, "last");
  if (!fs.existsSync(last)) throw new UserError(`no last run for ${id}; run 'agentgate replay ${id}' first`);
  const events = readCassette(last);
  const started = events.find((event) => event.type === "run_start");
  if (started?.case !== id) throw new UserError(`cassette for ${started?.case ?? "?"} cannot be accepted as ${id}`);
  const baseline = cassetteFile(projectDir, id, "baseline");
  const end = events.find((event) => event.type === "run_end");
  if (end?.ok === false || end?.spawnError) {
    throw new UserError(`last run for ${id} failed; a failing run cannot become the baseline`);
  }
  // A cassette whose ok flag contradicts its own exit code or checks is
  // hand-edited: promoting it would bless a lie.
  const checksOk = Array.isArray(end?.checks) && end.checks.every((check) => check.ok === true);
  if (end?.exit !== 0 || end?.timedOut !== false || !checksOk) {
    throw new UserError(`last run for ${id} is inconsistent (exit ${end?.exit}, timedOut ${end?.timedOut}, checks ${checksOk ? "ok" : "failed"}); refusing to accept it`);
  }
  assertWritable(projectDir, baseline);
  fs.copyFileSync(last, baseline);
  console.log(`accepted last run as baseline for ${id}`);
}

function cmdDiff(projectDir, files, flags) {
  if (files.length !== 2) throw new UserError("usage: agentgate diff <baseline.jsonl> <candidate.jsonl>");
  const format = checkFormat(flags.format ?? "terminal");
  const [baselineFile, candidateFile] = files.map((file) => path.resolve(file));
  const { policy } = loadConfig(projectDir);
  const diff = diffCassettes(readCassette(baselineFile), readCassette(candidateFile), policy);
  const results = [{ id: `${path.basename(baselineFile)} -> ${path.basename(candidateFile)}`, ...diff }];
  print(format, "agentgate diff", results);
  return diff.fail ? 1 : 0;
}

const ALLOWED_FLAGS = {
  init: new Set(["dir"]),
  list: new Set(["dir", "all"]),
  record: new Set(["dir", "force", "runs", "all"]),
  replay: new Set(["dir", "format", "baseline", "runs", "all"]),
  accept: new Set(["dir"]),
  diff: new Set(["format", "dir"]),
};

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(VERSION);
    return 0;
  }
  if (flags.help || positionals.length === 0 || positionals[0] === "help") {
    console.log(HELP);
    return 0;
  }
  const [command, ...rest] = positionals;
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) throw new UserError(`unknown command ${JSON.stringify(command)}; run 'agentgate --help'`);
  for (const name of Object.keys(flags)) {
    // A flag that the command does not read would be accepted and ignored.
    if (!allowed.has(name)) throw new UserError(`--${name} is not valid for ${command}`);
  }
  const projectDir = projectDirOf(flags);
  if (command === "init") {
    cmdInit(projectDir);
    return 0;
  }
  if (command === "list") {
    cmdList(projectDir);
    return 0;
  }
  if (command === "record") return cmdRecord(projectDir, rest, flags);
  if (command === "replay") return cmdReplay(projectDir, rest, flags);
  if (command === "accept") {
    cmdAccept(projectDir, rest[0]);
    return 0;
  }
  return cmdDiff(projectDir, rest, flags);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    // SIGTERM is a request, not a guarantee: an agent that ignores it must not
    // survive as an orphan that keeps spending money.
    killActive(signal);
    const code = 128 + (signal === "SIGINT" ? 2 : 15);
    setTimeout(() => {
      killActive("SIGKILL");
      process.exit(code);
    }, 2000).unref();
  });
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    if (error instanceof UserError) {
      console.error(`agentgate: ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      console.error(error?.stack ?? String(error));
      process.exitCode = 2;
    }
  });
