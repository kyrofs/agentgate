# agentgate

Record an agent run once, then prove that a model, prompt, skill or harness change did not silently move it off the rails.

An agent is a sequence of decisions: which tool to call, with what arguments, and what to say at the end. `agentgate` captures that sequence as a **cassette** (line-delimited JSON), replays the same case against the current configuration, and reports a **structural diff** instead of a vague "looks fine".

## Quickstart

```sh
agentgate init
# write .agentgate/cases/fix-null-deref.json (see below)
agentgate record fix-null-deref
agentgate replay fix-null-deref          # exit 0: identical
# switch the model / prompt / skills, then:
agentgate replay --all --format json
```

A case that fails the policy exits with `1`, so it drops straight into CI.

## Case

```json
{
  "id": "fix-null-deref",
  "prompt": "The test fails with a TypeError in src/cart.js. Fix it without changing behaviour.",
  "repo": "fixtures/repo",
  "setup": [["git", "checkout", "-f", "--", "."]],
  "command": ["node", "fixtures/agent.mjs"],
  "timeoutMs": 300000,
  "checks": [{ "cmd": ["node", "check.mjs"], "expectExit": 0 }],
  "env": { "NO_COLOR": "1" }
}
```

| field | meaning |
|---|---|
| `id` | filename in `.agentgate/cases/<id>.json`, `[a-z0-9][a-z0-9._-]*` |
| `prompt` | written to the agent's stdin |
| `repo` | working directory for setup, the agent and checks (relative to the project) |
| `setup` | argv arrays run before the agent; a failure aborts the run |
| `command` | argv of the agent; no shell is involved |
| `timeoutMs` | hard limit; on expiry the whole process tree is killed |
| `checks` | argv arrays run after the agent; `expectExit` defaults to `0` |
| `env` | extra environment for the agent and checks |
| `adapter` | event parser: `generic` (default) or `codex` for `codex exec --json` |
| `runs` | baseline runs per case, `1`–`10`, default `1` — see `--runs` |

Setup commands must restore the sandbox to a known state — `git checkout -f -- .` for a repo, or a throwaway copy. agentgate does not snapshot the filesystem.

## Adapters

`generic` reads the `{"agentgate": …}` protocol below. `codex` reads the native stream of `codex exec --json`:

| codex item | recorded as |
|---|---|
| `command_execution` | `shell` tool call with `{"command": "…"}` and its exit code |
| `file_change` | `apply_patch` tool call with the changed paths |
| `mcp_tool_call` | `<server>.<tool>` tool call |
| `agent_message` | the final answer |
| `turn.completed.usage` | token usage |
| `reasoning` | dropped — its wording changes between models without changing the route |

```json
{
  "id": "fix-null-deref",
  "prompt": "…",
  "repo": "fixtures/repo",
  "adapter": "codex",
  "command": ["codex", "exec", "--sandbox", "workspace-write", "--json", "-"],
  "checks": [{ "cmd": ["npm", "test"] }]
}
```

## Stability

An agent is free to pick different tools on different runs. With `--runs N` (or `"runs": N`) agentgate records N baselines and marks every call that did not repeat with the same arguments in all N of them as `unstable`. The diff ignores calls the *baseline* marked unstable, but an unstable baseline is itself reported as `changed` with a "route is unstable" reason and **does** fail the gate: a route that cannot be reproduced is not a contract. A candidate that marks its own added or reordered call unstable does not get that call hidden; an unstable candidate route is also reported as `changed`. A call that repeats in every run and then disappears fails too.

```sh
agentgate record --runs 5      # 5 baselines, unstable calls marked
agentgate replay --runs 5      # compare route without the noise
```

The baseline keeps the first run's events plus `"stability": {"runs": 5, "unstable": ["name|hash", …]}` in `run_start`.

## Cassette

```jsonl
{"v":1,"type":"run_start","case":"fix-null-deref","command":["node","fixtures/agent.mjs"],"promptHash":"sha256:…","checksHash":"sha256:…","ts":"…"}
{"v":1,"type":"tool_call","seq":1,"name":"shell","args":{"command":"npm test"},"argsHash":"sha256:…"}
{"v":1,"type":"tool_result","seq":1,"ok":false,"outputHash":"sha256:…","preview":"TypeError: …","bytes":812}
{"v":1,"type":"assistant","seq":2,"text":"The total returns undefined because …"}
{"v":1,"type":"run_end","ok":true,"exit":0,"timedOut":false,"durationMs":41230,"usage":{"input":18234,"output":912},"checks":[{"cmd":["npm","test"],"exit":0,"expectExit":0,"ok":true}],"notes":[]}
```

Stored: whole normalized answers and tool arguments plus their hashes and sketches (the JSON view prints 2 KB previews for readability), normalized paths (`<repo>`, `<project>`, `<home>`, `<tmp>`), exit codes, usage, durations. Never the full output. A baseline lives at `.agentgate/cassettes/<id>/baseline.jsonl` and is meant to be committed; `last.jsonl` is the scratch run and is git-ignored.

## Diff and verdicts

| layer | comparison |
|---|---|
| tool sequence | LCS over `name + argsHash` |
| arguments | `argsHash` after path normalization (no field-level diff) |
| final answer | cosine over unigram + ordered bigram counts |
| checks | exit codes against `expectExit` |
| cost and latency | relative delta to the baseline |

| verdict | meaning | fails the gate |
|---|---|---|
| `identical` | same route, answer similarity exactly 1 | no |
| `equivalent` | either route, answer similarity at or above `answerSimilarity` (default 0.85, so up to 15% drift) | no |
| `changed` | a stable call was added, removed or reordered, the answer drifted below `answerSimilarity` (including a change past the 2 KB preview), or the baseline/candidate route does not repeat across runs | yes |
| `regressed` | failed check, non-zero exit, timeout, cost or latency blow-up, prompt or checks edited | yes |

A baseline recorded with `--runs` keeps a `stability` block: calls that did not appear in every recorded baseline run are listed as unstable and excluded from the route comparison, and a
replay reports them instead of pretending the route is identical. Only the baseline decides which calls are free choices; a candidate's own `stability` cannot hide a call it added. `policy.failOn: "identical"`
makes `equivalent` fail too — for teams that want the route frozen.

Latency is compared only when the baseline agent span is at least `policy.minLatencyMs`
(default 500 ms), because a 150 ms case has more noise than signal.

## Policy

`.agentgate/config.json`:

```json
{
  "policy": {
    "failOn": "changed",
    "answerSimilarity": 0.85,
    "maxLatencyDelta": 0.5,
    "maxCostDelta": 0.5,
    "minLatencyMs": 500
  }
}
```

## Commands

```sh
agentgate init                     # create .agentgate/
agentgate list [--all]             # cases and baseline presence
agentgate record [case...] [--all] [--force] [--runs <n>]
agentgate replay [case...] [--all] [--format terminal|json|junit|md] [--baseline <file>] [--runs <n>]
agentgate accept <case>            # promote last run to baseline
agentgate diff <a.jsonl> <b.jsonl> [--format terminal|json|junit|md] [--dir <project>]
```

`record` refuses to overwrite an existing baseline; `--force` is the explicit way, `accept` is the reviewed way — the new baseline shows up in the git diff.

Exit codes: `0` pass, `1` gate failure, `2` usage or configuration error.

## Agent protocol

agentgate does not care which agent runs, only that it speaks the line protocol in [docs/events.md](docs/events.md): JSON lines on stdout, `{"agentgate": {"type": ...}}`. Any wrapper — Codex, dsh, a custom loop — can emit it; a plain-text agent also works, its stdout becomes the final answer.

## Limitations

- Answer comparison is lexical, not semantic. A judge is a planned option, not a dependency.
- Tool replay (feeding recorded results back to the model) is on the roadmap; today every replay executes the agent for real.
- Stability is judged by exact call repetition; two runs are enough to spot noise, five catch more.
- The agent must expose its tool calls in the protocol; otherwise only the final answer is compared.

## CI reports

`--format junit` writes JUnit XML (one `testcase` per case, failures carrying the verdict and route ops), so the gate works in Jenkins, GitLab and GitHub Actions summary steps. `--format json` stays the machine-readable form for custom tooling.

## Development

```sh
node test/run.mjs
```

Zero dependencies, Node >= 20, no build step.
