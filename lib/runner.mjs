import { spawn, spawnSync } from "node:child_process";

const active = new Set();

// SIGINT/SIGTERM must not leave a detached agent running: the gate process is
// gone, but its child would keep calling tools and spending money.
export function killActive(signal = "SIGTERM") {
  for (const child of active) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}
import readline from "node:readline";
import path from "node:path";
import { createParser } from "./adapters/index.mjs";
import { UserError } from "./errors.mjs";
import { hashValue, normalizeText, preview } from "./normalize.mjs";
import { CASSETTE_VERSION } from "./cassette.mjs";

export function resolveRepo(projectDir, kase) {
  return path.isAbsolute(kase.repo) ? kase.repo : path.resolve(projectDir, kase.repo);
}

function killTree(child) {
  // No early return on exit: the direct child may be gone while a detached
  // grandchild still owns the inherited pipes.
  if (!child || child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10000 });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // process already gone
    }
  }
  // A setsid grandchild leaves the group: walk the process table too.
  try {
    const table = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 5000 }).stdout ?? "";
    const children = new Map();
    for (const line of table.split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    const queue = [...(children.get(child.pid) ?? [])];
    while (queue.length > 0) {
      const pid = queue.shift();
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
      queue.push(...(children.get(pid) ?? []));
    }
  } catch {
    // ps is optional: the group kill already covers the common case
  }
}

async function runOnce(projectDir, kase, version, attempt = 1) {
  const repoDir = resolveRepo(projectDir, kase);
  const ctx = { projectDir, repoDir };
  const startedAt = Date.now();

  for (const step of kase.setup) {
    const result = spawnSync(step[0], step.slice(1), {
      cwd: repoDir,
      env: { ...process.env, ...kase.env },
      stdio: "ignore",
      timeout: Math.min(kase.timeoutMs, 120_000),
    });
    if (result.error || result.status !== 0) {
      const reason = result.error ? result.error.message : `exit ${result.status}`;
      const message = `setup step failed: ${JSON.stringify(step)} (${reason})`;
      // A broken setup is a failing case, not a usage mistake: the run produced
      // no agent output, and the baseline/report must say that.
      const runStart = {
        v: CASSETTE_VERSION,
        type: "run_start",
        agentgate: version,
        case: kase.id,
        adapter: kase.adapter,
        command: kase.command.map((part) => normalizeText(part, ctx)),
        promptHash: hashValue(normalizeText(kase.prompt, ctx)),
        envKeys: Object.keys(kase.env).sort(),
        checksHash: hashValue(
          kase.checks.map((check) => ({
            cmd: check.cmd.map((part) => normalizeText(part, ctx)),
            expectExit: check.expectExit ?? 0,
          })),
        ),
    checksCount: kase.checks.length,
        ts: new Date(startedAt).toISOString(),
      };
      const runEnd = {
        v: CASSETTE_VERSION,
        type: "run_end",
        ok: false,
        exit: null,
        signal: null,
        timedOut: false,
        spawnError: normalizeText(message, ctx),
        durationMs: Date.now() - startedAt,
        agentDurationMs: 0,
        usage: null,
        checks: [],
        stderrPreview: "",
        notes: [message],
      };
      return {
        events: [runStart, runEnd],
        ok: false,
        timedOut: false,
        exit: null,
        attempt,
        notes: [message],
        stderrPreview: "",
        signal: null,
        durationMs: Date.now() - startedAt,
        agentDurationMs: 0,
        checks: [],
        spawnError: message,
      };
    }
  }

  const parser = createParser(kase.adapter, ctx);
  const spawnAt = Date.now();
  const child = spawn(kase.command[0], kase.command.slice(1), {
    cwd: repoDir,
    env: { ...process.env, ...kase.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  active.add(child);
  child.once("close", () => active.delete(child));

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 65536) stderr += chunk;
  });
  child.stdin.on("error", () => {
    // agent may exit before reading the prompt; the close handler reports it
  });
  child.stdin.end(kase.prompt);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, kase.timeoutMs);

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const consuming = (async () => {
    for await (const line of lines) parser.push(line);
  })();

  const closed = await new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.on("error", (error) => settle({ code: null, signal: null, spawnError: error.message }));
    // "exit" fires even while a grandchild keeps the pipes open; "close" may
    // never come, and the audit would hang on inherited descriptors.
    child.on("exit", (code, signal) => {
      settle({ code, signal });
      // Give the parser a moment to drain, then cut the pipes ourselves.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 250).unref();
    });
    child.on("close", (code, signal) => settle({ code, signal }));
  });
  const agentDurationMs = Date.now() - spawnAt;
  clearTimeout(timer);
  // Do not tax every invocation with a fixed 2 s wait: clear the fallback as
  // soon as the parser drains, and never keep the loop alive for it.
  let drainTimer;
  const drainFallback = new Promise((resolve) => {
    drainTimer = setTimeout(resolve, 2_000);
    drainTimer.unref?.();
  });
  await Promise.race([consuming, drainFallback]);
  clearTimeout(drainTimer);

  const { events, usage, notes, protocolErrors = [], failed: agentFailed = false } = parser.finish();
  const checks = [];
  for (const check of kase.checks) {
    const result = spawnSync(check.cmd[0], check.cmd.slice(1), {
      cwd: repoDir,
      env: { ...process.env, ...kase.env },
      stdio: "ignore",
      timeout: Math.min(kase.timeoutMs, 120000),
    });
    const exit = result.status ?? -1;
    const expectExit = check.expectExit ?? 0;
    checks.push({
      cmd: check.cmd.map((part) => normalizeText(part, ctx)),
      exit,
      expectExit,
      ok: !result.error && exit === expectExit,
    });
  }

  const exit = closed.code ?? null;
  const ok = !timedOut && !closed.spawnError && exit === 0 && checks.every((check) => check.ok) && protocolErrors.length === 0 && agentFailed !== true;
  const durationMs = Date.now() - startedAt;
  const normalizedStderr = normalizeText(stderr, ctx);

  const runStart = {
    v: CASSETTE_VERSION,
    type: "run_start",
    agentgate: version,
    case: kase.id,
    adapter: kase.adapter,
    command: kase.command.map((part) => normalizeText(part, ctx)),
    promptHash: hashValue(normalizeText(kase.prompt, ctx)),
    envKeys: Object.keys(kase.env).sort(),
    // expectExit is part of the contract: changing only the expected code while
    // the observed exit still matches must not look identical.
    checksHash: hashValue(
      kase.checks.map((check) => ({
        cmd: check.cmd.map((part) => normalizeText(part, ctx)),
        expectExit: check.expectExit ?? 0,
      })),
    ),
    checksCount: kase.checks.length,
    ts: new Date(startedAt).toISOString(),
  };
  const allNotes = [...(notes ?? []), ...protocolErrors].map((note) => normalizeText(String(note), ctx));
  const runEnd = {
    v: CASSETTE_VERSION,
    type: "run_end",
    ok,
    exit,
    signal: closed.signal ?? null,
    timedOut,
    spawnError: closed.spawnError ? normalizeText(closed.spawnError, ctx) : null,
    durationMs,
    agentDurationMs,
    usage: usage ?? null,
    checks,
    stderrPreview: preview(normalizedStderr, 1024),
    notes: allNotes,
  };

  return {
    events: [runStart, ...events, runEnd],
    ok,
    timedOut,
    exit,
    attempt,
    notes: allNotes,
    stderrPreview: preview(normalizedStderr, 1024),
    signal: closed.signal ?? null,
    durationMs,
    agentDurationMs,
    checks,
    spawnError: closed.spawnError ?? null,
    protocolErrors: protocolErrors.map((note) => normalizeText(String(note), ctx)),
  };
}

// Tool calls that do not appear with the same arguments in every recorded run
// are marked unstable: the agent is free to choose them, so a diff must not
// treat their absence as a regression.
export function stabilityOf(attempts) {
  const sequences = attempts.map((attempt) =>
    attempt.events
      .filter((event) => event.type === "tool_call")
      .map((event) => `${event.name}|${event.argsHash}`),
  );
  const counts = sequences.map((sequence) => {
    const map = new Map();
    for (const key of sequence) map.set(key, (map.get(key) ?? 0) + 1);
    return map;
  });
  const keys = new Set(sequences.flat());
  const unstable = new Set();
  for (const key of keys) {
    const seen = counts.map((map) => map.get(key) ?? 0);
    if (new Set(seen).size > 1) unstable.add(key);
  }
  // Same multiset, different order is an unstable route too.
  const sameMultiset = unstable.size === 0;
  const orderDiffers = sequences.some((sequence) => sequence.join("\n") !== sequences[0].join("\n"));
  if (sameMultiset && orderDiffers) for (const key of keys) unstable.add(key);
  return { runs: attempts.length, unstable: [...unstable].sort() };
}

export async function runCase(projectDir, kase, version, options = {}) {
  const runs = Math.max(1, Math.min(10, Number(options.runs ?? kase.runs ?? 1)));
  const attempts = [];
  // A detached grandchild that inherits stdout can drain the loop: without a
  // ref'd handle node would exit 0 before runOnce resolves and no cassette
  // would be written. The keepalive is cleared when the case is done.
  const keepalive = setInterval(() => {}, 1_000);
  try {
    for (let index = 0; index < runs; index += 1) attempts.push(await runOnce(projectDir, kase, version, index + 1));
  } finally {
    clearInterval(keepalive);
  }

  // Every attempt matters: a pass in run 1 must not hide a failure in run 2.
  const first = attempts[0];
  const failed = attempts.find((attempt) => attempt.ok === false);
  const stability = runs > 1 ? stabilityOf(attempts) : null;
  if (failed && first.ok) {
    first.ok = false;
    first.timedOut = first.timedOut || failed.timedOut;
    first.exit = failed.exit ?? first.exit;
    first.spawnError = failed.spawnError ?? first.spawnError;
    if (failed.protocolErrors?.length) {
      first.protocolErrors = [...(first.protocolErrors ?? []), ...failed.protocolErrors];
    }
    const end = [...first.events].reverse().find((event) => event.type === "run_end");
    if (end) {
      // The recorded artifact must describe the attempt that actually failed:
      // its exit code, stderr, timeout and spawn error, not the first attempt.
      end.ok = false;
      end.exit = failed.exit ?? end.exit;
      end.signal = failed.signal ?? end.signal;
      end.timedOut = failed.timedOut || end.timedOut;
      end.spawnError = failed.spawnError ?? end.spawnError;
      end.stderrPreview = failed.stderrPreview || end.stderrPreview;
      end.attempt = failed.attempt;
      const checks = Array.isArray(end.checks) ? end.checks : [];
      const mergedChecks = checks.map((check, index) => {
        const later = failed.checks[index];
        return later ? { ...check, exit: later.exit, ok: check.ok && later.ok } : check;
      });
      end.checks = mergedChecks;
      first.checks = mergedChecks;
      if (failed.notes?.length) end.notes = [...(end.notes ?? []), ...failed.notes];
    }
  }
  if (failed?.notes?.length) {
    first.notes = [...(first.notes ?? []), ...failed.notes];
  }
  if (stability) first.events[0] = { ...first.events[0], stability };
  return { ...first, stability, attempts: attempts.length };
}
