# dsh-xl-build

Declarative sub-agent definitions, workflow topology, and a live run board for [DeepSeek Harness](https://www.deepseek.com) — in one standalone third-party package.

The host half (agent registry with hot reload, the workflow engine, the `/workflow` and `/sim` commands, the `xl_agent_list`/`xl_agent_run` tools, the `xlBuild` session projection, and the project-centric `xlBuildSimulation` Remote) mounts as a Cordis plugin; the Web client half (run board, Files, and Sim panel) is discovered from the `dsh.client` declaration in `package.json`.

## Requirements

- An installed `dsh` with a profile providing `tools`, `commands`, `sessionProjections`, `subagents`, and `agentPresets` (the standard `web`/desktop profiles do). The `spawn` subagent backend backs both the shared agent runner and the registered-preset delegation tool.
- Optional: Python 3.9+ with no third-party dependencies, only to compile `.py` workflow definitions (the bundled `xl_build` package; the plugin reads the compiled JSON only).
- All runtime dependencies resolve from the host dsh installation; `js-yaml` is inlined into `lib/index.js` at build time.

## Install

```sh
dsh plugin --profile web add <path-to-dsh-xl-build>
```

Or manually in your profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-xl-build": "link:<path-to-dsh-xl-build>"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-xl-build"]
    }
  }
}
```

Then restart `dsh web`.

## Configuration

Every field is overridable from `cordis.yml`; the schema defaults in `src/host/config.ts` are the single source of truth.

| Field | Default | Meaning |
| --- | --- | --- |
| `agentsDir` | `agents` | Directory holding agent definition files (`*.yml`, `*.yaml`, `*.json`), resolved against the process working directory |
| `workflowsDir` | `workflows` | Directory holding workflow definition files |
| `runsDir` | `.dsh/xl-build/runs` | Directory receiving per-run artifacts |
| `maxConcurrentNodes` | `4` | Graph nodes executing at once within one run |
| `maxConcurrentAgentTools` | `4` | Unsettled activations started through `xl_agent_run` |
| `runTimeoutMs` | `3600000` | Wall-clock budget for one run |
| `maxSteps` | `200` | Engine steps allowed per run |
| `scriptTimeoutMs` | `120000` | Wall-clock budget for one script node |
| `allowedScriptRuntimes` | `['shell', 'ptc']` | Runtimes a script node may request |
| `allowedTools` | `[]` | Host tool names a `tool` node may call; empty rejects every tool node at run start |
| `retryableToolErrors` | `[]` | Tool error codes that may be retried; empty means never |
| `pauseWhileAsking` | `true` | Hold new node starts while an ask node or agent ask round waits for the user; `false` lets independent branches keep scheduling |
| `wirePreviewBytes` | `2048` | Byte budget for one node preview in the client projection |
| `recentRuns` | `5` | Settled runs kept in the client projection alongside active runs |
| `persistRuns` | `true` | Write completed runs under `runsDir` |
| `memoryEnabled` | `true` | Distil long-term memory after a run settles |
| `memoryDir` | `.dsh/xl-build/memory` | Directory holding distilled workflow memory |
| `memoryMaxBytes` | `16000` | Byte budget for one workflow's memory file |
| `memoryCurator` | `memory-curator` | Agent spec id curating memory |
| `presetIdPrefix` | `xl-` | Namespace prepended to each agent spec id when registering it as a dsh agent preset |
| `artifactHandoff` | `off` | Node handoff mode: `off` scans links only, `reference` records each handoff file's path/size/SHA-256, `copy` also duplicates the files into the run directory |
| `artifactMaxBytes` | `8388608` (8 MiB) | Per-file byte ceiling for one handoff file; larger files degrade to references |
| `artifactMaxTotalBytes` | `67108864` (64 MiB) | Byte ceiling for one node's total copied handoff set; entries over it degrade to references |
| `artifactIndexMaxBytes` | `64000` | Byte budget for the rendered `{{artifacts.*.files}}` index injected into a task |
| `keepScratch` | `false` | Whether the run's `scratch/` directory survives settle instead of being deleted |
| `artifactAttemptHistory` | `1` | Number of historical `attempts/<round>-<attempt>/` manifests kept per node |
| `runRootProvider` | — (inherits the initiating session) | LLM adapter id that pins the route of the workflow agents a `/workflow run` starts; unset, they follow the initiating session's current route |
| `runRootModel` | — (inherits the initiating session) | Model id that pins the workflow agents' model |

## Agent definitions

One file per agent under `agentsDir`; the file body is the agent spec:

```yaml
id: reviewer
name: Reviewer
description: Reviews a diff for correctness.
prompt: You review diffs and report concrete defects.
# provider: spawn          # subagent backend name
# agentPreset: standard    # preset id granting tools/persona (spawn only)
# model: deepseek-chat
# reasoningEffort: high
# maxTokens: 4096
# cwd: /path/to/repo
# readOnly: true           # prefix the child prompt with a read-only instruction
# timeoutMs: 600000
# outputSchema: { type: object }
```

A file that fails validation is reported as `invalid` with its parse error and does not affect the other definitions; the directory is watched (150 ms debounce) so edits take effect without a restart. Definition files own tool/persona trimming through `agentPreset` — the spec has no `tools` or `skills` fields, because the host delegation request has no tool-filter channel. The creation flow, every field with its default, and the validation rules are documented in [agents/README.md](agents/README.md).

Every valid definition (except the `memoryCurator` id) is also registered as a dsh agent preset — id `presetIdPrefix` + spec id, default `xl-reviewer` for `reviewer` — and an `xl_subagent` delegation tool (`provider: spawn`) lists exactly those ids under `agent_preset`, so the model can select a role through the built-in delegation path. The preset composition carries the YAML prompt as the child's complete system prompt and enforces `readOnly` by omitting mutating tools; fields a preset cannot express (`model`, `cwd`, `outputSchema`, `timeoutMs`, a non-`spawn` `provider`) stay on the `xl_agent_run` path and are reported at registration. The mapping table and reload semantics live in [agents/README.md](agents/README.md).

## Workflows

Workflow documents live under `workflowsDir`; the `/workflow` command (`list` / `validate <file>` / `run <id> ["<single input>"] [--input k=v] [--self <nodeId>]` / `export <id> --mermaid`) drives them, and the package's own `workflow/` directory ships as a built-in catalog merged under it — a valid user document with the same id shadows the shipped one, so the bundled example runs without any `workflowsDir` configuration. The engine executes the graph with per-node state, edge payloads, joins, loops, interactive ask rounds (explicit `ask` nodes plus LLM-initiated `xl-ask` questions on any agent node), and `tool` nodes that call host tools through the tool registry under the `allowedTools` allowlist (a document-level `tools` list can only narrow it; tool nodes are pre-checked before a run starts). Settled runs are written under `runsDir` with artifacts, journal, and `dsh-resource://` links in the run board; with `artifactHandoff` on, declared node artifacts also settle into per-node and run-root manifests that downstream nodes can inject through the agent node's `inputs` field. Every run also writes its event records into the initiating session, so the chat timeline folds them into a live run card —per-node status, memory summary, final outcome— visible in the conversation that started it without opening the board; the initiating session is the run root, so the workflow agents are continuable child sessions of that conversation (open them from the top-bar agent menu), and a closed initiator never fails the run's own journal. [workflow/README.md](workflow/README.md) is the field-by-field reference: creation flow, every document/node/edge field with its default, template and condition syntax, the V1–V22 validation table, and which fields the engine does not consume yet. [doc/user-guide.md](doc/user-guide.md) covers installation, the three entry points, the Python DSL (compile with the bundled `py/xl_build` package: `python py/xl_build build <file>.py -o <out>.json`, or `python -m xl_build` with `py/` on `PYTHONPATH`; the plugin reads the compiled JSON only), memory limits of `self` nodes, the long-term memory file (read at run start, distilled by one curation activation after each settled run), and the division of labor with the built-in `workflow` tool.

## Model Experience

`xl_agent_list` returns each agent's `id`, `name`, and `description` (never the prompt) plus any invalid definition files with their errors, so a model can pick an executor without leaking another agent's instructions into its context.

## Simulation projects

The **Files** and **Sim** tabs are project-centric and do not require a chat Session. Open a folder through the directory picker or path input, inspect manifest sources, choose a top module, run Icarus Verilog, C++, or SystemC simulations, and open VCD artifacts in GTKWave. Projects and jobs are keyed by `projectId`/`jobId`; switching or stopping a chat Session does not cancel simulation work. See [doc/sim-project-centric.md](doc/sim-project-centric.md) and [doc/user-guide.md](doc/user-guide.md).

## Known limitations

- **Memory is per workflow.** Long-term memory is one `<workflowId>.md` file, read only by workflow runs and distilled by one curation activation after each settled run; the `xl_agent_run` tool and @-mention paths never read or write memory (`doc/user-guide.md` covers the mechanism and its cost).
- **No resume.** A run interrupted mid-graph does not restart from its journal yet.
- **No PTC export.** The one-way compile of pure-agent topologies to the built-in `workflow` engine is not provided; the plugin never registers `ctx.workflowEngine`.
- **Live-run acceptance is manual.** `dsh plugin add`, a real `/workflow run`, and board observation need an installed dsh with a model; the mechanical surface (build, unit tests, the Python compile path) runs in `npm run build`.
- `lib/` is build output; a fresh clone must run `npm install` before `npm run build`.

## Building

`src/` is the source of truth; `lib/` is generated.

```sh
npm install    # once
npm run build  # clean -> host tsc -> Typert -> client tsc -> bundles -> tests
npm test       # tests only
npm run test:spec -- <name>   # one spec by filename filter
```

Notes:

- `tools/build.mjs` runs tsc and tsdown through their library APIs. Between the Host and Client faces it runs `tools/generate-typert.mjs`, which stages a temporary workspace and emits `lib/typert.host.*` and `lib/typert.remote-client.*`; generated descriptors are committed build artifacts and are also shipped in the package.
- Typert Remote: `xlBuildSimulation` serves the Session-independent Files/Sim pages. The browser entry mounts `dsh-xl-build/remote` before mounting the panel. The existing Runs/Catalog board continues to use the `xlBuild` projection `wire.view`.

## Layout

```
package.json        # dsh.bundle + dsh.client manifest, exports map
cordis.patch.yml    # composition: insert the host entry (client discovered via dsh.client)
lib/index.js        # host bundle (registry, projection, tool)
lib/client.js       # browser bundle (run board panel)
lib/typert.*        # generated Host/Client Remote descriptors
lib/types/          # tsc emit (host at root, client under client/)
src/host            # TypeScript host sources
src/client          # TypeScript client sources
py/                 # bundled Python DSL package (xl_build); ships in npm files
tools/              # build pipeline: clean-build, build, run-tests
test/               # node:test contracts (*.test.js) + vitest specs (*.spec.ts)
doc/user-guide.md   # usage guide: install, entry points, artifacts, Config table
```
