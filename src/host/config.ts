/**
 * Deployment-tunable settings for the xl-build plugin. Every value is
 * overridable from `cordis.yml`; the plugin keeps no `DEFAULT_*` constants of
 * its own, and the schema defaults below are the single source of truth.
 */
import Schema from '@deepseek-ai/schemastery'

/** Script runtimes an agent node may execute (see the topology `script` node). */
export type ScriptRuntime = 'shell' | 'ptc'

/** How node handoff artifacts are recorded and delivered downstream. */
export type ArtifactHandoffMode = 'off' | 'reference' | 'copy'

/** Validated plugin configuration. */
export interface Config {
  /** Directory holding agent definition files (`*.yml`, `*.yaml`, `*.json`). */
  agentsDir: string
  /** Directory holding workflow definition files. */
  workflowsDir: string
  /** Directory receiving per-run artifacts (`persistRuns` only). */
  runsDir: string
  /** Maximum number of graph nodes executing at the same time within one run. */
  maxConcurrentNodes: number
  /**
   * Maximum number of unsettled activations started through `xl_agent_run`.
   * Distinct from {@link Config.maxConcurrentNodes}: this gates the
   * conversation-level tool path, not graph execution.
   */
  maxConcurrentAgentTools: number
  /**
   * Wall-clock budget for one run, in milliseconds. The default (one hour)
   * admits one full retry of a 30-minute agent node before the run is cut.
   */
  runTimeoutMs: number
  /** Maximum number of engine steps one run may take. */
  maxSteps: number
  /** Wall-clock budget for one script node, in milliseconds. */
  scriptTimeoutMs: number
  /** Runtimes a script node is allowed to request. */
  allowedScriptRuntimes: ScriptRuntime[]
  /**
   * Host tool names `tool` nodes may call. Empty (the default) forbids every
   * tool call. A document may narrow this per workflow with its own `tools`
   * list; it can never widen it.
   */
  allowedTools: string[]
  /**
   * Tool error codes that may be retried. An empty array (the default) means
   * tool errors are never retried; retryable codes are opted into explicitly.
   */
  retryableToolErrors: string[]
  /**
   * While any ask node (or an agent ask round) waits for the user, the run
   * starts no new nodes — an interrupt. Set false to let independent branches
   * keep scheduling while a question is open.
   */
  pauseWhileAsking: boolean
  /** Byte budget for one node's output preview in the client projection. */
  wirePreviewBytes: number
  /** Number of settled runs kept in the client projection. */
  recentRuns: number
  /** Whether completed runs are written under {@link Config.runsDir}. */
  persistRuns: boolean
  /** Master switch for long-term memory distillation after a run settles. */
  memoryEnabled: boolean
  /** Directory holding distilled workflow memory. */
  memoryDir: string
  /** Byte budget for one workflow's memory file. */
  memoryMaxBytes: number
  /** Agent spec id used to curate memory at the end of a run. */
  memoryCurator: string
  /**
   * LLM adapter id that pins the route of the workflow agents a `/workflow run`
   * starts. The value must be a real adapter id — never a subagent backend name
   * such as `spawn`. Default: the agents follow the initiating session's current
   * route (the initiating session is the run root).
   */
  runRootProvider?: string
  /** Model id that pins the workflow agents' model. Default: the initiating session's current model. */
  runRootModel?: string
  /**
   * Namespace prepended to each agent spec id to form the registered dsh agent
   * preset id (`xl-reviewer` for the default). Preset ids are process-global,
   * so the prefix isolates this plugin's registrations from other presets.
   */
  presetIdPrefix: string
  /**
   * Node handoff mode. `off` (the default) keeps the current scan-only
   * behavior: no manifest, no digest, no template index, and V19 never fires.
   * `reference` records each handoff file's path, byte size, and SHA-256 while
   * downstream reads the origin file; `copy` duplicates the files into the run
   * directory so the digest stays valid.
   */
  artifactHandoff: ArtifactHandoffMode
  /** Per-file byte ceiling for one handoff file; larger files degrade to references. */
  artifactMaxBytes: number
  /** Byte ceiling for one node's total copied handoff set. */
  artifactMaxTotalBytes: number
  /** Byte budget for the rendered `{{artifacts.*}}` index injected into a task. */
  artifactIndexMaxBytes: number
  /** Whether the run's `scratch/` directory survives settle instead of being deleted. */
  keepScratch: boolean
  /** Number of historical `attempts/<round>-<attempt>/` manifests kept per node. */
  artifactAttemptHistory: number
  /** Largest file, in UTF-8 bytes, the file viewer's edit mode may save through the Host write route. */
  fileViewWriteMaxBytes: number
  /** Whether simulation commands and background execution are enabled. */
  simEnabled: boolean
  /** Python interpreter used to launch `xl_sim`; candidates are probed before first use. */
  simPython: string
  /** Verilog compiler executable or PATH name. */
  simVerilogCommand: string
  /** C++ compiler executable or PATH name. */
  simCppCompiler: string
  /** SystemC CMake executable or PATH name. */
  simSystemcCommand: string
  /** Optional SystemC installation prefix; empty delegates discovery to xl_sim. */
  simSystemcHome: string
  /** GTKWave executable or PATH name; an absolute Windows path also supplies its runtime data directory. */
  simGtkWaveCommand: string
  /** Wall-clock budget for one simulation or check, capped by the shell executor. */
  simTimeoutMs: number
  /** Session-workspace-relative directory containing project and job records. */
  simDir: string
  /** Maximum log lines the Client previews through `workspaceFiles.read`. */
  simLogPreviewLines: number
  /** Number of settled jobs retained in the wire view and on disk. */
  simRecentJobs: number
  /** Maximum file-check entries in the wire view. */
  simMaxChecks: number
  /** Maximum imported projects in the wire view. */
  simMaxProjects: number
  /** Maximum diagnostics emitted per job or check in the wire view. */
  simDiagnosticsMax: number
}

export const Config: Schema<Config> = Schema.object({
  agentsDir: Schema.string().default('agents'),
  workflowsDir: Schema.string().default('workflows'),
  runsDir: Schema.string().default('.dsh/xl-build/runs'),
  maxConcurrentNodes: Schema.natural().default(4),
  maxConcurrentAgentTools: Schema.natural().default(4),
  runTimeoutMs: Schema.natural().default(3_600_000),
  maxSteps: Schema.natural().default(200),
  scriptTimeoutMs: Schema.natural().default(120_000),
  allowedScriptRuntimes: Schema.array(Schema.union(['shell', 'ptc'])).default(['shell', 'ptc']),
  allowedTools: Schema.array(Schema.string()).default([]),
  retryableToolErrors: Schema.array(Schema.string()).default([]),
  /**
   * While any ask node (or an agent ask round) waits for the user, the run
   * starts no new nodes — an interrupt. Set false to let independent branches
   * keep scheduling while a question is open.
   */
  pauseWhileAsking: Schema.boolean().default(true),
  wirePreviewBytes: Schema.natural().default(2_048),
  recentRuns: Schema.natural().default(5),
  persistRuns: Schema.boolean().default(true),
  memoryEnabled: Schema.boolean().default(true),
  memoryDir: Schema.string().default('.dsh/xl-build/memory'),
  memoryMaxBytes: Schema.natural().default(16_000),
  memoryCurator: Schema.string().default('memory-curator'),
  runRootProvider: Schema.string(),
  runRootModel: Schema.string(),
  presetIdPrefix: Schema.string().default('xl-'),
  artifactHandoff: Schema.union(['off', 'reference', 'copy']).default('off'),
  artifactMaxBytes: Schema.natural().default(8_388_608),
  artifactMaxTotalBytes: Schema.natural().default(67_108_864),
  artifactIndexMaxBytes: Schema.natural().default(64_000),
  keepScratch: Schema.boolean().default(false),
  artifactAttemptHistory: Schema.natural().default(1),
  fileViewWriteMaxBytes: Schema.natural().default(8_388_608),
  simEnabled: Schema.boolean().default(false),
  simPython: Schema.string().default('python'),
  simVerilogCommand: Schema.string().default('iverilog'),
  simCppCompiler: Schema.string().default('g++'),
  simSystemcCommand: Schema.string().default('cmake'),
  simSystemcHome: Schema.string().default(''),
  simGtkWaveCommand: Schema.string().default('gtkwave'),
  simTimeoutMs: Schema.natural().default(600_000),
  simDir: Schema.string().default('.dsh/xl-build/sim'),
  simLogPreviewLines: Schema.natural().min(1).max(5000).default(500),
  simRecentJobs: Schema.natural().default(5),
  simMaxChecks: Schema.natural().default(200),
  simMaxProjects: Schema.natural().default(20),
  simDiagnosticsMax: Schema.natural().default(100),
})
