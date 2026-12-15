// \p{L} keeps non-Latin answers comparable: a Cyrillic-only token stream used
// to collapse to an empty set and report every answer as identical.
import { answerSketch as sketchOf, mergeSketches } from "./normalize.mjs";

const TOKEN = /[\p{L}\p{N}_]+/gu;

function tokenList(text) {
  return String(text ?? "").toLowerCase().match(TOKEN) ?? [];
}

// Same words in a different order are a reorder, not a paraphrase: the answer
// changed beyond punctuation and the documented similarity score cannot hide it.
function sameTokenMultiset(a, b) {
  const left = tokenList(a);
  const right = tokenList(b);
  if (left.length !== right.length) return false;
  const counts = new Map();
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const token of right) {
    const count = counts.get(token) ?? 0;
    if (count === 0) return false;
    counts.set(token, count - 1);
  }
  return true;
}

export function summarize(events) {
  const tools = [];
  const answers = [];
  const answerHashes = [];
  const answerSketches = [];
  let runEnd = null;
  let runStart = null;
  for (const event of events) {
    if (event.type === "tool_call") {
      tools.push({
        seq: event.seq,
        name: event.name,
        args: event.args,
        key: `${event.name}|${event.argsHash}`,
        resultOk: undefined,
      });
    } else if (event.type === "tool_result") {
      const target = [...tools].reverse().find((tool) => tool.seq === event.seq) ?? tools[tools.length - 1];
      if (target) target.resultOk = event.ok;
    } else if (event.type === "assistant") {
      answers.push(event.text ?? "");
      if (event.textHash) answerHashes.push(event.textHash);
      if (event.answerSketch) answerSketches.push(event.answerSketch);
    } else if (event.type === "run_start") {
      runStart = event;
    } else if (event.type === "run_end") {
      runEnd = event;
    }
  }
  return {
    tools,
    answer: answers.join("\n"),
    hasAnswer: answers.length > 0,
    answerHash: answerHashes.length === 1 ? answerHashes[0] : answerHashes.join("|"),
    answerSketch:
      answers.length > 1
        ? answerSketches.length > 0
          ? mergeSketches(answerSketches)
          : sketchOf(answers.join("\n"))
        : answerSketches[0] ?? null,
    runStart,
    runEnd,
    checks: runEnd?.checks ?? [],
    usage: runEnd?.usage ?? null,
    durationMs: runEnd?.durationMs ?? 0,
    timedOut: Boolean(runEnd?.timedOut),
  };
}

export function answerSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  // Unigrams alone treat a reordered sentence as the same answer. Pairing each
  // token with its successor keeps word order in the score while staying cheap.
  const features = (text) => {
    const tokens = text.toLowerCase().match(TOKEN) ?? [];
    const counts = new Map();
    const add = (feature) => counts.set(feature, (counts.get(feature) ?? 0) + 1);
    for (const token of tokens) add("t:" + token);
    for (let i = 0; i + 1 < tokens.length; i += 1) add("b:" + tokens[i] + " " + tokens[i + 1]);
    return counts;
  };
  const left = features(a);
  const right = features(b);
  if (left.size === 0 && right.size === 0) return a === b ? 1 : 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (const [feature, weight] of left) {
    leftNorm += weight * weight;
    const other = right.get(feature);
    if (other) dot += weight * other;
  }
  for (const weight of right.values()) rightNorm += weight * weight;
  if (dot === 0) return 0;
  const cosine = dot / Math.sqrt(leftNorm * rightNorm);
  return Math.round(cosine * 1000) / 1000;
}

export function diffTools(baseline, candidate) {
  const n = baseline.length;
  const m = candidate.length;
  // A quadratic table is fine for a normal route and unusable for thousands of
  // calls, so large routes fall back to a greedy match with the same semantics.
  if (n * m > 4_000_000) {
    const ops = greedyTools(baseline, candidate);
    // The greedy match pairs by key, so a pure reorder produces no op at all:
    // compare the key sequences and make the order difference explicit.
    const keyList = (tools) => tools.map((tool) => tool.key);
    const counts = (keys) => {
      const map = new Map();
      for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
      return map;
    };
    // Restrict each route to the calls present in both, preserving multiplicity
    // and order: a pure addition leaves both sequences equal, while a reorder
    // (even combined with an addition) makes them differ.
    const commonOrder = (keys, other) => {
      const left = new Map(other);
      const out = [];
      for (const key of keys) {
        const remaining = left.get(key) ?? 0;
        if (remaining > 0) {
          out.push(key);
          left.set(key, remaining - 1);
        }
      }
      return out;
    };
    const baseKeys = keyList(baseline);
    const candKeys = keyList(candidate);
    const baseCommon = commonOrder(baseKeys, counts(candKeys));
    // A pure insertion of a duplicate key can keep every baseline call in the
    // same relative order; match the baseline calls as a subsequence of the
    // candidate instead of comparing canonical multisets.
    let cursor = 0;
    const preserved = baseCommon.every((key) => {
      const found = candKeys.indexOf(key, cursor);
      if (found < 0) return false;
      cursor = found + 1;
      return true;
    });
    if (!preserved) {
      // A reorder is its own op: reporting it as "change baseline t0 → candidate
      // t0" would claim two equal calls differ. The reorder op still makes the
      // route changed, exactly like the DP path's remove/add pair.
      ops.push({ type: "reorder", baseline: null, candidate: null, reordered: true });
    }
    return ops;
  }
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = baseline[i].key === candidate[j].key
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (baseline[i].key === candidate[j].key) {
      ops.push({ type: "same", baseline: baseline[i], candidate: candidate[j] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "remove", baseline: baseline[i] });
      i += 1;
    } else {
      ops.push({ type: "add", candidate: candidate[j] });
      j += 1;
    }
  }
  while (i < n) ops.push({ type: "remove", baseline: baseline[i++] });
  while (j < m) ops.push({ type: "add", candidate: candidate[j++] });

  const merged = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === "remove" && ops[k + 1]?.type === "add") {
      merged.push({ type: "change", baseline: ops[k].baseline, candidate: ops[k + 1].candidate });
      k += 2;
      continue;
    }
    merged.push(ops[k]);
    k += 1;
  }
  return merged;
}

function greedyTools(baseline, candidate) {
  const index = new Map();
  candidate.forEach((entry, position) => {
    index.set(entry.key, [...(index.get(entry.key) ?? []), position]);
  });
  const used = new Map();
  const ops = [];
  for (const entry of baseline) {
    const positions = index.get(entry.key) ?? [];
    const cursor = used.get(entry.key) ?? 0;
    if (cursor < positions.length) {
      ops.push({ type: "same", baseline: entry, candidate: candidate[positions[cursor]] });
      used.set(entry.key, cursor + 1);
    } else {
      ops.push({ type: "remove", baseline: entry });
    }
  }
  const matched = new Set([...used.entries()].flatMap(([key, count]) => (index.get(key) ?? []).slice(0, count)));
  candidate.forEach((entry, position) => {
    if (!matched.has(position)) ops.push({ type: "add", candidate: entry });
  });
  return ops;
}

function delta(before, after) {
  if (before === null || before === undefined || after === null || after === undefined) return null;
  // Growth from a zero baseline is unbounded, not "no data".
  if (before === 0) return after === 0 ? 0 : Number.POSITIVE_INFINITY;
  return Math.round(((after - before) / before) * 1000) / 1000;
}

function unstableKeys(events) {
  const runStart = events.find((event) => event.type === "run_start");
  return Array.isArray(runStart?.stability?.unstable) ? runStart.stability.unstable : [];
}

export function diffCassettes(baselineEvents, candidateEvents, policy) {
  const baseline = summarize(baselineEvents);
  const candidate = summarize(candidateEvents);
  // A call that did not repeat across the recorded runs is a free choice of the
  // agent, not part of the route: comparing it would report noise as a change.
  const baselineUnstable = unstableKeys(baselineEvents);
  const candidateUnstable = unstableKeys(candidateEvents);
  // Only the baseline decides which calls are free choices. A candidate that
  // marks its own added or reordered call "unstable" must not hide it.
  const unstable = new Set(baselineUnstable);
  // A baseline recorded with --runs legitimately marks a free choice unstable;
  // that key may be absent from the last run and must not look forged. Only a
  // candidate's own claim is checked, because only it can hide a new call.
  const forged = candidateUnstable.filter(
    (key) => !candidate.tools.some((tool) => tool.key === key),
  );
  const stableTools = (tools) => tools.filter((tool) => !unstable.has(tool.key));
  const toolOps = diffTools(stableTools(baseline.tools), stableTools(candidate.tools));
  // A same call whose result flipped from ok to failed is a behavioural change
  // the route diff alone would not see.
  const resultFlips = toolOps.filter(
    (op) => op.type === "same" && op.candidate.resultOk === false && op.baseline.resultOk !== false,
  );
  // A stable call that disappears is a route change no similarity score may
  // excuse: it takes a capability away from the run.
  const droppedStable = toolOps.some((op) => op.type === "remove" || op.type === "reorder");
  // A new or changed call is a different route in both directions: only a
  // removal used to fail, so `ls -la` → `rm -rf .` could grade equivalent.
  const addedOrChanged = toolOps.some((op) => op.type === "add" || op.type === "change");
  const routeChanged = toolOps.some((op) => op.type !== "same") || resultFlips.length > 0;
  // The hash covers the whole answer, so a change past the 2 KB preview still
  // stops the run from being called identical.
  const answerChanged = Boolean(baseline.answerHash && candidate.answerHash && baseline.answerHash !== candidate.answerHash);
  const unstableCounts = {
    baseline: baseline.tools.filter((tool) => unstable.has(tool.key)).length,
    candidate: candidate.tools.filter((tool) => unstable.has(tool.key)).length,
  };
  const sketchDice = (a, b) => {
  const bag = (value) => new Map((value ?? "").split(",").filter(Boolean).map((part) => {
    const [key, count] = part.split(":");
    return [key, Number(count)];
  }));
  const left = bag(a);
  const right = bag(b);
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  let total = 0;
  for (const [key, count] of left) {
    total += count;
    shared += Math.min(count, right.get(key) ?? 0);
  }
  for (const count of right.values()) total += count;
  return total === 0 ? 1 : (2 * shared) / total;
};
  let similarity = answerSimilarity(baseline.answer, candidate.answer);
  // Punctuation/whitespace-only changes keep the exact token stream: score 1
  // and let the documented similarity threshold call them equivalent. Any
  // token change (including a reordered tail past the preview) cannot keep a
  // rounded score of 1, or the diff would hide it as identical/equivalent.
  if (answerChanged) {
    const sameTokens = tokenList(baseline.answer).join("\u0000") === tokenList(candidate.answer).join("\u0000");
    if (sameTokens) {
      similarity = 1;
    } else {
      const whole = baseline.answerSketch && candidate.answerSketch ? sketchDice(baseline.answerSketch, candidate.answerSketch) : similarity;
      similarity = Math.min(similarity, whole);
      if (similarity >= 1) similarity = 0.999;
    }
  }
  const checks = candidate.checks.map((check, index) => ({
    cmd: check.cmd,
    baselineExit: baseline.checks[index]?.exit ?? null,
    candidateExit: check.exit,
    expectExit: check.expectExit ?? 0,
    ok: check.ok,
    changed: baseline.checks[index]?.exit !== check.exit,
  }));
  const baselineTokens = (() => {
    if (!baseline.usage) return null;
    const input = baseline.usage.input ?? 0;
    const output = baseline.usage.output ?? 0;
    return Number.isInteger(input) && Number.isInteger(output) && input >= 0 && output >= 0 ? input + output : null;
  })();
  const candidateTokens = (() => {
    if (!candidate.usage) return null;
    const input = candidate.usage.input ?? 0;
    const output = candidate.usage.output ?? 0;
    return Number.isInteger(input) && Number.isInteger(output) && input >= 0 && output >= 0 ? input + output : null;
  })();
  const usage = (value) => {
    if (!value) return null;
    const input = value.input ?? 0;
    const output = value.output ?? 0;
    // A non-numeric usage must not turn the cost gate into NaN.
    if (!Number.isInteger(input) || !Number.isInteger(output) || input < 0 || output < 0) return null;
    return input + output;
  };
  const costDelta = delta(usage(baseline.usage), usage(candidate.usage));
  const costBlind = usage(baseline.usage) === null && usage(candidate.usage) !== null;
  const serializableDelta = (value) => (value === Infinity ? "infinity" : value === null ? null : value);
  // Latency is compared on the agent run only: setup and checks are constant
  // enough to mask a real slowdown, or to fake one on a fast case.
  const latencyDelta = delta(baseline.runEnd?.agentDurationMs ?? baseline.durationMs, candidate.runEnd?.agentDurationMs ?? candidate.durationMs);
  const latencyComparable = (baseline.runEnd?.agentDurationMs ?? baseline.durationMs) >= (policy.minLatencyMs ?? 500);

  const failures = [];
  if (candidate.timedOut) failures.push("candidate timed out");
  if (candidate.runEnd?.spawnError) failures.push(`candidate did not start: ${candidate.runEnd.spawnError}`);
  if (candidate.runEnd?.ok === false) failures.push("candidate run reported ok=false");
  if (Array.isArray(candidate.runEnd?.notes) && candidate.runEnd.notes.length > 0) {
    failures.push(`candidate run reported: ${candidate.runEnd.notes.join("; ")}`);
  }
  if (forged.length > 0) failures.push(`cassette claims unstable calls it does not contain: ${forged.join(", ")}`);
  if (!candidate.timedOut && candidate.runEnd?.exit !== 0) failures.push(`candidate exited ${candidate.runEnd?.exit}`);
  for (const check of checks) {
    if (!check.ok) failures.push(`check failed: ${check.cmd.join(" ")} (exit ${check.candidateExit}, expected ${check.expectExit})`);
  }
  if (latencyComparable && latencyDelta !== null && latencyDelta > policy.maxLatencyDelta) failures.push(`latency +${Math.round(latencyDelta * 100)}% exceeds ${Math.round(policy.maxLatencyDelta * 100)}%`);
  if (costDelta !== null && costDelta > policy.maxCostDelta) failures.push(`cost +${Math.round(costDelta * 100)}% exceeds ${Math.round(policy.maxCostDelta * 100)}%`);
  // The case itself is part of the contract: a different prompt or a different
  // check set is not "the same route with a new answer".
  if (baseline.runStart?.promptHash !== candidate.runStart?.promptHash) failures.push("prompt changed since the baseline");
  if (baseline.runStart?.checksHash !== candidate.runStart?.checksHash) failures.push("checks changed since the baseline");
  if (JSON.stringify(baseline.runStart?.command) !== JSON.stringify(candidate.runStart?.command)) failures.push("the agent command changed since the baseline");
  // ok must follow the facts in the same cassette: a hand-edited flag cannot
  // promote a run whose exit, timeout, checks or notes say otherwise.
  const derivedOk = !candidate.timedOut && !candidate.runEnd?.spawnError && candidate.runEnd?.exit === 0
    && Array.isArray(candidate.runEnd?.checks) && candidate.runEnd.checks.every((check) => check.ok === true)
    && (candidate.runEnd?.notes ?? []).length === 0;
  if (candidate.runEnd?.ok !== derivedOk && candidate.runEnd !== undefined) {
    failures.push(`cassette ok=${candidate.runEnd.ok} contradicts its own exit, timeout, checks and notes`);
  }
  if (costBlind) failures.push("baseline has no usage; the cost delta cannot be compared");
  if (baselineTokens !== null && candidateTokens === null) failures.push("candidate has no usage; the cost delta cannot be compared");
  // Deleting the result of a call whose baseline result failed used to hide the
  // regression: the route looked unchanged and nothing said the outcome moved.
  for (const op of toolOps) {
    if (op.type === "same" && op.baseline.resultOk !== undefined && op.candidate.resultOk === undefined) {
      failures.push(`tool result disappeared: ${op.candidate.name}`);
    }
  }
  for (const op of resultFlips) failures.push(`tool result failed: ${op.candidate.name}`);
  // Only the baseline decides the gate: the candidate's own non-repetition is
  // noise in the recording, not evidence that the agent's behaviour changed.
  // The baseline decides the gate; a candidate that does not repeat its own
  // route is nondeterministic and cannot be called identical either.
  const unstableNote =
    baselineUnstable.length > 0
      ? `route is unstable across runs: ${baselineUnstable.length} call(s) did not repeat, record more runs`
      : candidateUnstable.length > 0
        ? `candidate route is unstable across runs: ${candidateUnstable.length} call(s) did not repeat`
        : null;

  let verdict;
  if (failures.length > 0) verdict = "regressed";
  else if (unstableNote) verdict = "changed";
  // "identical" is literal: any answer difference, however small, is equivalent at best.
  else if (!routeChanged && similarity === 1 && !answerChanged) verdict = "identical";
  else if (answerChanged && similarity === 0) verdict = "changed";
  else if (answerChanged && tokenList(baseline.answer).join("\u0000") !== tokenList(candidate.answer).join("\u0000") && sameTokenMultiset(baseline.answer, candidate.answer)) verdict = "changed";
  else if (droppedStable || addedOrChanged) verdict = "changed";
  // Two different full answers never pass as equivalent on a rounded score of 1
  // that cannot see an order change past the 2 KB preview.
  else if (similarity >= policy.answerSimilarity) verdict = "equivalent";
  else verdict = "changed";

  // The instability itself must appear among the reasons the gate failed.
  if (unstableNote) failures.push(unstableNote);

  const fail = verdict === "regressed" || verdict === "changed" || (policy.failOn === "identical" && verdict === "equivalent");

  return {
    verdict,
    fail,
    routeChanged,
    similarity,
    threshold: policy.answerSimilarity,
    toolOps,
    unstable: [...unstable],
    candidateUnstable,
    unstableCounts,
    unstableNote,
    checks,
    costDelta: serializableDelta(costDelta),
    latencyDelta: serializableDelta(latencyDelta),
    failures,
    baseline,
    candidate,
  };
}
