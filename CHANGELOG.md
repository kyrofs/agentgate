# Changelog

## 0.4.6 — 2026-12-15

- `test/run.mjs`: duplicate tests that ran after the summary footer are gone; a full run now registers
  all 78 checks before printing, so a late failure cannot be hidden behind exit code 0.
- Later-attempt check failures are merged into the recorded `run_end` and the error names the failing
  check instead of `(failed)`.

## 0.4.5 — 2026-12-15

- Invalid usage counters (`true`, `false`, `null`, `""`) are protocol errors in both adapters instead of
  zero, so a broken adapter cannot pass the cost gate.
- CamelCase credential keys (`accessToken`, `refreshToken`, `authToken`) are redacted in generic and Codex
  arguments; punctuation-only answer changes stay equivalent while a same-token reorder is changed.
- Greedy matching no longer reports a reorder when the candidate only inserts a duplicate of a stable call;
  a later-attempt protocol failure now reaches the `record` error message.
- Regression tests added (77 checks).

## 0.4.4 — 2026-12-15

- Codex adapter: long tool arguments are stored whole and hashed from the full object; a tool result that
  failed in the baseline no longer makes a later passing replay look regressed.
- Secrets in JSON object keys are redacted in generic and Codex arguments; malformed Codex usage counters fail
  the run with a protocol note instead of being clamped to zero.
- Multi-run failures keep the later attempt protocol errors in `run_end.notes`; `record --runs 0` fails before
  skipping baselines; the JUnit timestamp comes from the baseline run; greedy matching reports mixed
  reorder+add without inventing a reorder for a pure addition.
- Regression tests added for each of the above (73 checks).

## 0.4.3 — 2026-12-15

- Long tool arguments and answers no longer pass as unchanged: the Codex adapter stores the whole argument
  object and the diff refuses to call two different full answers equivalent even when their 2 KB previews match.
- Secrets in JSON object keys are redacted like inline tokens; codex metadata objects keep null prototypes and
  normalized keys. A failed tool result in the baseline no longer makes a later passing replay look regressed.
- Greedy tool matching reports `reorder` only for a true permutation; a pure addition is reported as a change.
- Multi-run failures carry their notes into `run_end`, `record --runs 0` fails before any baseline is skipped,
  the JUnit timestamp comes from the baseline run, and the format documentation matches what is stored.

## 0.4.2 — 2026-12-15

- Cassettes keep whole answers and whole tool arguments: hashes and sketches are computed from them,
  never from a preview, so a rewritten tail or re-hashed truncated argument cannot pass as identical.
- Validation derives `textHash`/`argsHash`/`answerSketch` from the stored text so a hand-written digest cannot disagree, refuses
  dangling, hardlinked or symlinked cassette targets, and requires every check to be accounted for
  when a run claims success.
- Diff fails on a candidate that deletes the result of a failed call, forges a check count, records a
  `spawnError` with no baseline, or contradicts its own `ok`; `run_start.command` changes are reported.
- Recording the same case twice without `--force` is refused; `accept` rejects a run whose agent never
  started; SIGINT/SIGTERM escalate to SIGKILL after two seconds.
- Secrets in arguments, results and stderr are redacted before they reach a cassette; JUnit strips the
  whole noncharacter range and timestamps come from the run start, not from the compiler clock.

## 0.4.1 — 2026-12-15

- A candidate run that reports `ok:false` or protocol notes fails the gate instead of passing as
  `identical`; the candidate's own `stability` cannot hide a call it added, and an unstable candidate
  route is reported as `changed`.
- Answer sketches bucket every token by hash instead of keeping the first 64 sorted tokens, and a
  multi-event answer merges its per-event sketches, so a rewritten tail is no longer scored 1.
- A change past the 2 KB preview whose sketch also matches is `changed` at similarity 0.5 instead of
  `equivalent`.
- `argsHash` is derived from every stored shape, including strings and truncated previews.
- Checks fail on spawn error or timeout even when `expectExit` is `-1`; `accept` rejects a run whose
  `ok`/`exit`/`timedOut`/checks contradict each other.
- `record` rejects invalid usage before writing; a candidate that drops its usage fails the cost gate.
- Cassette writes refuse a symlinked cassette directory or baseline; JUnit strips XML noncharacters;
  duplicate seqs and results before their call are rejected; `init` writes `.agentgate/.gitignore`;
  SIGINT/SIGTERM kill the detached agent tree.

## 0.4.0 — 2026-12-15

- Multi-event answers keep a sketch of the whole text: a rewritten tail is no longer scored from previews alone.
- Only the baseline's instability fails the gate; a candidate that did not repeat a call in one recording stays `changed`, not a regression.
- Agent-supplied `run_start`/`run_end` are ignored as documented instead of becoming unknown-event protocol errors.

## 0.3.9 — 2026-12-15

- Codex `turn.failed`/`error` frames make the run fail: a refused turn is never recorded as a baseline.
- Multi-turn answers get their sketch from the joined text; a missing sketch falls back to lexical similarity instead of 0.
- Cassettes derive `argsHash`/`textHash` from the stored values and reject invalid `run_end.usage`.
- Codex tool arguments are cut at 2 KB like the generic adapter.

## [0.3.6] - 2026-12-15

### Fixed

- A failed run never becomes a baseline: record writes only the last cassette and exits 1.
- A skipped record and an accepted failing run now exit non-zero.
- The plain-text and Codex agent_message paths apply the 2 KB preview + full hash rule.
- A change past the preview is changed, not equivalent at similarity 1.
- The greedy diff emits a reorder op, so 2001-call reorders match the DP semantics.
- Tool names and case ids cannot inject report lines; markdown cells are escaped.
- Cost/latency Infinity serialises as "infinity", not null.
- Duplicate run_start/run_end are rejected; a missing baseline tool_result that fails is a regression.
- A flag consuming the next flag is a usage error; list --all is in HELP.
## [0.3.5] - 2026-12-15

### Fixed

- Assistant events store a hash of the whole answer: a change past the 2 KB preview is no longer identical.
- A stable tool call that disappears is "changed" under the default policy.
- The greedy diff above 4,000,000 pairs reports a reorder instead of matching by key only.
- The Codex adapter keeps argv boundaries (command arrays hash differently).
- A detached grandchild can no longer make record/replay exit 0 before a cassette is written (ref'd keepalive around the case).
- "list --all" is accepted and documented.

## [0.3.4] - 2026-12-15

### Fixed
- `record` honours the skip: an existing baseline is left byte-identical unless `--force`, and the test hashes the file instead of trusting stderr.
- Assistant answers and tool arguments are capped at 2 KB in the cassette (full value stays in the hash); README and `docs/events.md` say so instead of promising unbounded storage.
- `run_end.checks` entries are validated (cmd strings, numeric exit/expectExit) and `ok` is derived from `exit === expectExit`, so a hand-written cassette cannot assert a passing check over a failing exit.
- `replay --baseline` refuses a cassette recorded for another case; `accept` warns when the promoted run failed.
- A broken setup step is a failing case (exit 1, `spawnError`), not a usage error.
- Routes above 4M comparisons use a greedy match: 8000-call diff drops from 2.4 s to ~30 ms.
- Tests cover the cost gate, the latency gate, the similarity boundary, record skip, check validation and setup failure.

## [0.3.3] - 2026-12-15

### Fixed
- Answer similarity counts bigrams: a reordered answer is no longer identical, and punctuation-only answers no longer compare as 1.
- Unknown case keys are rejected instead of silently ignored; cassettes are validated (version, event shapes) with the failing line named.
- `record` skips cases that already have a baseline instead of aborting the whole run; `accept` takes lowercase ids only and checks the cassette's own case id.
- `spawnError` and notes are normalized like other recorded text, so a home path cannot leak through them.
- Infinite cost growth prints as +infinity in the terminal, matching the JSON that cannot carry it.

## 0.3.1 — 2026-12-15

Correctness pass:

- Answer similarity tokenizes Unicode letters and digits, so two different Cyrillic answers no
  longer collapse to an empty token set and report `identical`; zero-overlap sets score 0.
- `identical` now means an identical answer; a smaller answer difference is `equivalent`.
- `--runs N` keeps every attempt: a failure in run 2..N turns the recorded run `ok:false` with the
  failing exit and check results, instead of returning only the first attempt.
- `run_end.notes` and the JSON report receive the adapter's notes (the codex adapter returns them
  from `finish()`).
- Policy validation: `minLatencyMs` is a real default and every threshold must be a finite
  non-negative number; unknown policy keys are usage errors.
- `checksHash` includes `expectExit`; `stabilityOf` counts call repetitions, not presence.
- Cassette errors are user errors (no stack traces) and a cassette must contain `run_end`.
- `accept` validates the case id shape (`[A-Za-z0-9][A-Za-z0-9._-]*`) before touching paths.
- `diff` uses the project policy from `.agentgate/config.json`; flags are bound to the commands
  that read them; `--help` lists `--all`; JUnit drops XML-invalid control characters.
- Growth from a zero baseline is treated as unbounded, not missing data.

## 0.3.0 — 2026-12-15

Correctness pass:

- A baseline whose route does not repeat across `--runs` now yields `changed` with an explicit
  "route is unstable" reason instead of a silent `identical` (it used to strip both sides to nothing).
- `promptHash` and `checksHash` are compared: editing the prompt or the checks after recording is a
  regression, not an invisible change.
- Latency policy compares the agent's own span (`agentDurationMs`) and only above
  `policy.minLatencyMs` (default 500 ms), removing false regressions on short cases.
- A detached grandchild can no longer hold the runner: waiters settle on `exit`, pipes are cut after
  250 ms, and `killTree` no longer skips a process that already exited.
- `record` and `accept` require a plain case id; `accept ../x` is a usage error (exit 2).
- Recorded command, checks and stderr go through the path normalizer, so cassettes no longer carry
  `/home/<user>`; `run_end` keeps `notes`, and the JSON report exposes `spawnError`,
  `stderrPreview` and `notes`.
- Codex adapter: `turn.failed`/`error` become visible notes, array-form `command` is joined into one
  string, and `finish()` returns the collected notes.
- Tests 24 → 27 (prompt change, accept traversal, home-directory leak).

## 0.2.0 — 2026-12-15

- Codex adapter: `"adapter": "codex"` parses `codex exec --json` (command_execution, file_change, mcp_tool_call, agent_message, turn usage; reasoning items are dropped).
- Stability sampling: `--runs N` / `"runs": N` records N baselines and marks calls that do not repeat with identical arguments as `unstable`; the diff ignores them on both sides.
- `--format junit` for CI systems, alongside terminal, json and md.
- Adapter registry in `lib/adapters/` with a factory contract documented in `docs/events.md`.
- Suite: 24 checks.

## 0.1.0 — 2026-12-15

Initial release.

- Cases: `.agentgate/cases/<id>.json` with prompt, sandbox repo, setup, agent argv, checks, env and timeout.
- Cassettes: line-delimited JSON with normalized paths, argument hashes, 2 KB output previews, usage and check results.
- Generic event protocol (`docs/events.md`) for any agent that can emit JSON lines; plain-text agents fall back to their stdout as the final answer.
- `record`, `replay`, `diff`, `accept`, `list`, `init` commands.
- Structural diff: LCS over tool calls, argument changes, answer similarity, check and cost/latency deltas.
- Verdicts `identical`, `equivalent`, `changed`, `regressed`; policy with `failOn`, `answerSimilarity`, `maxLatencyDelta`, `maxCostDelta`.
- Exit codes: 0 pass, 1 gate failure, 2 usage error.
- Suite: 18 checks on Linux, macOS and Windows.
