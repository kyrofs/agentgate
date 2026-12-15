# Generic event protocol

`agentgate` treats the agent as a black box that prints **line-delimited JSON** on stdout. Each protocol line is an object with a single `agentgate` key:

```json
{"agentgate":{"type":"tool_call","name":"shell","args":{"command":"npm test"}}}
```

Every other line is either plain output (kept as the final answer when the agent emits no `assistant` event) or ignored noise when explicit assistant events exist. Diagnostics belong on stderr; the first 1024 characters of stderr is stored in `run_end.stderrPreview`.

## Events

### `tool_call`

```json
{"agentgate":{"type":"tool_call","name":"shell","args":{"command":"npm test"},"id":"call-1"}}
```

| field | required | meaning |
|---|---|---|
| `name` | yes | tool name, defaults to `unknown` |
| `args` | no | arguments; paths are normalized, the stable hash goes into the cassette |
| `id` | no | caller identifier, copied verbatim |

### `tool_result`

```json
{"agentgate":{"type":"tool_result","seq":1,"ok":false,"output":"TypeError: …"}}
```

| field | required | meaning |
|---|---|---|
| `seq` | no | matches a `tool_call`; defaults to the most recent call |
| `ok` | no | `false` marks a failed tool call; defaults to `true` |
| `output` | no | string or JSON value; hashed, previewed to 2 KB, never stored whole |

### `assistant`

```json
{"agentgate":{"type":"assistant","text":"The total returns undefined because …"}}
```

Multiple assistant events are joined with newlines when compared.

### `usage`

```json
{"agentgate":{"type":"usage","input":18234,"output":912}}
```

Feeds the cost delta in `run_end.usage`. The last `usage` event wins.

### `note`

```json
{"agentgate":{"type":"note","text":"retrying after a 429"}}
```

Stored as a timeline marker; ignored by the diff.

`run_start` and `run_end` are written by agentgate, not by the agent. An agent-side `run_end` is ignored.

## Minimal agent

```js
process.stdin.setEncoding("utf8");
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const emit = (event) => process.stdout.write(`${JSON.stringify({ agentgate: event })}\n`);

emit({ type: "tool_call", name: "shell", args: { command: "npm test" } });
emit({ type: "tool_result", ok: false, output: "1 failing" });
emit({ type: "assistant", text: `Fixing ${prompt.trim()} now.` });
```

A wrapper around a real CLI parses its output and re-emits these events; the adapter layer in `lib/adapters/` is where that translation belongs. The bundled `codex` adapter (`lib/adapters/codex.mjs`) does this for `codex exec --json`; the item mapping is in the README.

Each adapter is a factory returning `{ push(line), finish() }`: `push` receives one stdout line and records events, `finish` returns `{ events, usage }`. Register a new one in `lib/adapters/index.mjs` and it becomes a valid case `adapter` value.
