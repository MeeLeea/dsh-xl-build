/**
 * Host-bound run executor tests: a stub agent runner drives a three-node
 * chain, the run journals durable records, writes artifacts, and settles the
 * summary the command runtime forwards to the initiating session.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { AgentExecution, AgentRunInput, AgentRunner } from '../src/host/agents/run.ts'
import { AgentSpecSchema } from '../src/host/agents/spec.ts'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'
import type { WorkflowDocument } from '../src/host/workflow/domain.ts'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'
import type { RunArtifactStore, WorkflowRecordSink, WorkflowRunLimits, WorkflowRunServices, WorkflowResumeSeed } from '../src/host/workflow/contracts.ts'
import { runNoticeText } from '../src/host/workflow/notice.ts'
import { startWorkflowRun } from '../src/host/workflow/run.ts'
import { XL_EVENTS, type HandoffFile, type NodeUsage, type XlEventType } from '../src/host/events.ts'

/** The completed result a stub child ends with. */
function completedResult(text: string): SubagentResult {
  return { output: [{ type: 'text', text }], stopReason: 'completed' }
}

/** A truncated turn whose partial text must not be treated as the node output. */
function maxTokensResult(text: string): SubagentResult {
  return { output: [{ type: 'text', text }], stopReason: 'max-tokens' }
}

/** Complete cumulative usage returned by the host's node-usage projection. */
function outputUsage(outputTokens: number): NodeUsage {
  return { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens }
}

/** One-shot runner: every activation resolves with the given result. */
function stubRunner(result: SubagentResult, started: AgentRunInput<Agent>[] = []): AgentRunner<Agent> {
  return {
    start: async (input) => {
      started.push(input)
      return { childId: 'child-1', result: Promise.resolve(result), dispose: async () => {} }
    },
    disposeAll: async () => {},
  }
}

/** A run fixture: input `topic` feeds a researcher agent, then an output node. */
const CHAIN = parseWorkflowDocument({
  schemaVersion: 1,
  id: 'chain',
  name: 'Chain',
  entry: 'start',
  nodes: [
    { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
    { kind: 'agent', id: 'research', agent: 'researcher', task: 'Research {{input.topic}}' },
    { kind: 'output', id: 'done', value: '{{nodes.research}}' },
  ],
  outputs: { result: '{{nodes.done}}' },
  edges: [
    { id: 'e1', from: 'start', to: 'research', kind: 'flow' },
    { id: 'e2', from: 'research', to: 'done', kind: 'flow' },
  ],
})

/** The standard chain with selected defaults overridden. */
function chainWithDefaults(defaults: Partial<WorkflowDocument['defaults']>): WorkflowDocument {
  return parseWorkflowDocument({
    schemaVersion: 1,
    id: CHAIN.id,
    name: CHAIN.name,
    entry: CHAIN.entry,
    nodes: CHAIN.nodes,
    edges: CHAIN.edges,
    outputs: CHAIN.outputs,
    defaults: { ...CHAIN.defaults, ...defaults },
  })
}

/** A valid stub agent, optionally with model or structured-output settings. */
function agentSpec(id: string, overrides: Record<string, unknown> = {}) {
  return AgentSpecSchema.parse({
    id,
    name: id,
    description: `stub ${id} agent`,
    prompt: 'You are a stub.',
    ...overrides,
  })
}

const LIMITS: WorkflowRunLimits = {
  maxConcurrentNodes: 2,
  maxSteps: 20,
  runTimeoutMs: 5000,
  scriptTimeoutMs: 1000,
  allowedScriptRuntimes: ['shell'],
}

/**
 * A parent graph with one `subworkflow` node over a child that declares a
 * handoff file. The child agent node writes `doc/child.md` when it runs.
 */
function handoffSubworkflowDocs(): { readonly parent: WorkflowDocument, readonly child: WorkflowDocument } {
  const child = parseWorkflowDocument({
    schemaVersion: 1,
    id: 'child-handoff',
    name: 'Child handoff',
    entry: 'cin',
    nodes: [
      { kind: 'input', id: 'cin', params: [] },
      { kind: 'agent', id: 'cwork', agent: 'researcher', task: 'child work', artifacts: ['doc/*.md'] },
      { kind: 'output', id: 'cout', value: '{{nodes.cwork}}' },
    ],
    edges: [
      { id: 'ce1', from: 'cin', to: 'cwork', kind: 'flow' },
      { id: 'ce2', from: 'cwork', to: 'cout', kind: 'flow' },
    ],
    outputs: { childResult: '{{nodes.cout}}' },
  })
  const parent = parseWorkflowDocument({
    schemaVersion: 1,
    id: 'parent-handoff',
    name: 'Parent handoff',
    entry: 'pin',
    nodes: [
      { kind: 'input', id: 'pin', params: [] },
      { kind: 'subworkflow', id: 'sub', workflow: 'child-handoff', inputs: {} },
      { kind: 'output', id: 'pout', value: '{{nodes.sub}}' },
    ],
    edges: [
      { id: 'pe1', from: 'pin', to: 'sub', kind: 'flow' },
      { id: 'pe2', from: 'sub', to: 'pout', kind: 'flow' },
    ],
    outputs: { result: '{{nodes.pout}}' },
  })
  return { parent, child }
}

/** One journal record as the sink captured it. */
interface JournalRecord {
  readonly name: XlEventType
  readonly payload: unknown
}

/** Store policy a handoff-aware test harness applies. */
interface StoreTestOptions {
  readonly handoff?: 'off' | 'reference' | 'copy'
  readonly artifactMaxBytes?: number
  readonly artifactMaxTotalBytes?: number
  readonly artifactAttemptHistory?: number
  readonly indexMaxBytes?: number
  readonly scratchDir?: string
  readonly keepScratch?: boolean
}

/**
 * Services over a temp runs directory: agents resolve through the schema,
 * records land in the array, and the fake parents are minimal agents.
 */
function testHarness(
  runner: AgentRunner<Agent>,
  runId: string,
  runsDir: string,
  cwd: string = process.cwd(),
  store: StoreTestOptions = {},
  children: Readonly<Record<string, WorkflowDocument>> = {},
): {
  readonly services: WorkflowRunServices<Agent>
  readonly records: JournalRecord[]
} {
  const records: JournalRecord[] = []
  const storeOptions = {
    runsDir,
    runId,
    persistRuns: true,
    sessionId: 'run-root-session',
    cwd,
    ...(store.handoff !== undefined ? { handoff: store.handoff } : {}),
    ...(store.artifactMaxBytes !== undefined ? { artifactMaxBytes: store.artifactMaxBytes } : {}),
    ...(store.artifactMaxTotalBytes !== undefined ? { artifactMaxTotalBytes: store.artifactMaxTotalBytes } : {}),
    ...(store.artifactAttemptHistory !== undefined ? { artifactAttemptHistory: store.artifactAttemptHistory } : {}),
    ...(store.indexMaxBytes !== undefined ? { indexMaxBytes: store.indexMaxBytes } : {}),
    ...(store.scratchDir !== undefined ? { scratchDir: store.scratchDir } : {}),
    ...(store.keepScratch !== undefined ? { keepScratch: store.keepScratch } : {}),
  }
  const artifacts: RunArtifactStore = createRunArtifactStore(storeOptions)
  // The sink owns the journal destination: the parent writes its own journal,
  // and a nested run's sink writes the child's, exactly as the host wires it.
  const record: WorkflowRecordSink = async (name, payload) => {
    await artifacts.appendJournal(name, payload)
    records.push({ name, payload })
  }
  const recordFor = (target: RunArtifactStore): WorkflowRecordSink => async (name, payload) => {
    await target.appendJournal(name, payload)
    records.push({ name, payload })
  }
  const artifactsFor = (segments: readonly string[]): RunArtifactStore => createRunArtifactStore({
    ...storeOptions,
    runId: segments.at(-1) ?? runId,
    directory: join(runsDir, runId, ...segments),
    ...(store.scratchDir !== undefined ? { scratchDir: join(runsDir, runId, ...segments, 'scratch') } : {}),
  })
  const services: WorkflowRunServices<Agent> = {
    runner,
    parent: { id: SessionId('run-root') } as Agent,
    initiatorParent: { id: SessionId('initiator'), followup: () => {} } as Agent,
    runRootSessionId: 'run-root-session',
    initiatorSessionId: 'initiator-session',
    resolveAgent: (id) => agentSpec(id),
    record,
    artifacts,
    artifactsFor,
    recordFor,
    loadSubworkflow: (id) => {
      const document = children[id]
      if (document === undefined) throw new Error(`workflow "${id}" is not saved`)
      return document
    },
    readMemory: () => '',
  }
  return { services, records }
}

/** SHA-256 of a UTF-8 text fixture. */
function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('startWorkflowRun', () => {
  it('completes a three-node chain, journals the run, and writes the output artifact', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-1'
    const { services, records } = testHarness(stubRunner(completedResult('done')), runId, runsDir)
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN,
      inputs: { topic: 'k8s' },
      runId,
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('done')

    const byName = (name: XlEventType) => records.filter((record) => record.name === name)
    expect(byName(XL_EVENTS.runStart)).toHaveLength(1)
    expect(byName(XL_EVENTS.runStart)[0]?.payload).toMatchObject({ runId, workflowId: 'chain', sessionId: 'run-root-session', initiatorSessionId: 'initiator-session' })
    expect(byName(XL_EVENTS.nodeStart).map((r) => (r.payload as { nodeId: string }).nodeId).sort())
      .toEqual(['done', 'research', 'start'])
    expect(byName(XL_EVENTS.nodeInput).map((r) => (r.payload as { text: string }).text))
      .toContain('Research k8s')
    expect(byName(XL_EVENTS.nodeEnd)).toHaveLength(3)
    expect(byName(XL_EVENTS.nodeEnd).every((r) => (r.payload as { status: string }).status === 'completed')).toBe(true)
    expect(byName(XL_EVENTS.runEnd)[0]?.payload).toMatchObject({ outcome: 'completed' })
    expect(byName(XL_EVENTS.edgeTransfer).length).toBeGreaterThan(0)
    const doneEnd = byName(XL_EVENTS.nodeEnd).map((r) => r.payload as { nodeId: string, artifacts: { nodeId: string, path: string, title?: string }[] })
      .find((payload) => payload.nodeId === 'done')
    expect(doneEnd?.artifacts[0]).toMatchObject({
      nodeId: 'done',
      title: 'output.md',
    })
    expect(doneEnd?.artifacts[0]?.path.startsWith('dsh-resource://file/session/run-root-session/')).toBe(true)
    expect(doneEnd?.artifacts[0]?.path).toContain('artifacts/done/output.md')

    const runDir = join(runsDir, runId)
    expect(existsSync(join(runDir, 'workflow.json'))).toBe(true)
    expect(readFileSync(join(runDir, 'artifacts', 'done', 'output.md'), 'utf8')).toBe('done')
    const names = readFileSync(join(runDir, 'journal.jsonl'), 'utf8').trim().split('\n')
      .map((line) => (JSON.parse(line) as { name: string }).name)
    expect(names[0]).toBe(XL_EVENTS.runStart)
    expect(names.at(-1)).toBe(XL_EVENTS.runEnd)

    const notice = runNoticeText(summary, runsDir)
    expect(notice).toContain(runId)
    expect(notice).toContain('Output: ' + join(runsDir, runId, 'artifacts', 'done', 'output.md'))
    expect(notice).toContain('Automated notification')
  })

  it('persists each completed node output for a later retry to reuse', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-persist'
    const { services } = testHarness(stubRunner(completedResult('research done')), runId, runsDir)
    await startWorkflowRun<Agent>({ document: CHAIN, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services }).outcome

    const outputsDir = join(runsDir, runId, 'outputs')
    const research = JSON.parse(readFileSync(join(outputsDir, 'research.json'), 'utf8')) as { version: number, output: unknown }
    const done = JSON.parse(readFileSync(join(outputsDir, 'done.json'), 'utf8')) as { version: number, output: unknown }
    expect(research).toEqual({ version: 1, output: 'research done' })
    expect(done.version).toBe(1)
    expect(typeof done.output).toBe('string')
  })

  it('seeds a retry from a resume seed, reusing completed nodes without re-running them', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-retry'
    const started: AgentRunInput<Agent>[] = []
    const { services, records } = testHarness(stubRunner(completedResult('unused'), started), runId, runsDir)
    const seed: WorkflowResumeSeed = {
      completed: new Map([
        ['research', { output: 'reused research', artifacts: [] }],
        // Unknown node ids are skipped defensively rather than failing the run.
        ['ghost', { output: 'not in the document', artifacts: [] }],
      ]),
      askAnswers: new Map(),
      selections: new Map(),
    }
    // The loader only reuses an output whose persisted file digest-matches, so
    // the file the original run wrote is still on disk when the retry starts.
    mkdirSync(join(runsDir, runId, 'outputs'), { recursive: true })
    writeFileSync(
      join(runsDir, runId, 'outputs', 'research.json'),
      JSON.stringify({ version: 1, output: 'reused research' }) + '\n',
      'utf8',
    )
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services, resume: seed,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('reused research')
    // The reused agent never started; only the input and output nodes re-execute.
    expect(started).toHaveLength(0)

    const byName = (name: XlEventType) => records.filter((record) => record.name === name)
    // A retry writes the run-retried boundary in place of run-start.
    expect(byName(XL_EVENTS.runStart)).toHaveLength(0)
    expect(byName(XL_EVENTS.runRetried)).toHaveLength(1)
    expect(byName(XL_EVENTS.runRetried)[0]?.payload).toMatchObject({
      runId, workflowId: 'chain', reusedNodeIds: ['research'],
    })
    // The restored node settles with a synthetic start/end pair marked reused.
    const researchStart = byName(XL_EVENTS.nodeStart)
      .map((record) => record.payload as { nodeId: string, attempt: number, frame: unknown })
      .find((payload) => payload.nodeId === 'research')
    expect(researchStart?.attempt).toBe(1)
    expect(researchStart?.frame).toEqual({ reused: true })
    const researchEnd = byName(XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, status: string, durationMs: number, outputDigest: string })
      .find((payload) => payload.nodeId === 'research')
    expect(researchEnd?.status).toBe('completed')
    expect(researchEnd?.durationMs).toBe(0)
    // runGraph still executes the input and output nodes around the reuse.
    expect(byName(XL_EVENTS.nodeEnd).map((record) => (record.payload as { nodeId: string }).nodeId).sort())
      .toEqual(['done', 'research', 'start'])
    expect(byName(XL_EVENTS.runEnd)[0]?.payload).toMatchObject({ outcome: 'completed' })

    // The journal mirrors the retried segment; the reused output file stays
    // intact for a later retry of this segment to find.
    const names = readFileSync(join(runsDir, runId, 'journal.jsonl'), 'utf8').trim().split('\n')
      .map((line) => (JSON.parse(line) as { name: string }).name)
    expect(names).toContain(XL_EVENTS.runRetried)
    expect(names).not.toContain(XL_EVENTS.runStart)
    const persisted = JSON.parse(readFileSync(join(runsDir, runId, 'outputs', 'research.json'), 'utf8')) as { output: unknown }
    expect(persisted.output).toBe('reused research')
  })

  it('rewrites a reused node handoff manifest from the restored journal settle', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-retry-handoff'
    const started: AgentRunInput<Agent>[] = []
    const { services, records } = testHarness(
      stubRunner(completedResult('unused'), started),
      runId,
      runsDir,
      undefined,
      { handoff: 'reference' },
    )
    const handoffFiles: HandoffFile[] = [
      { path: 'doc/design.md', bytes: 12, sha256: 'a'.repeat(64), role: 'handoff', copied: false },
    ]
    const seed: WorkflowResumeSeed = {
      completed: new Map([
        ['research', {
          output: 'reused research',
          artifacts: [],
          handoff: handoffFiles,
          round: 2,
          attempt: 1,
          summary: '设计说明',
        }],
      ]),
      askAnswers: new Map(),
      selections: new Map(),
    }
    mkdirSync(join(runsDir, runId, 'outputs'), { recursive: true })
    writeFileSync(
      join(runsDir, runId, 'outputs', 'research.json'),
      JSON.stringify({ version: 1, output: 'reused research' }) + '\n',
      'utf8',
    )
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services, resume: seed,
    }).outcome

    expect(summary.outcome).toBe('completed')
    // The reused agent never re-ran; the manifest is rebuilt from the journal.
    expect(started).toHaveLength(0)

    const manifest = JSON.parse(readFileSync(join(runsDir, runId, 'nodes', 'research', 'manifest.json'), 'utf8')) as {
      nodeId: string, round: number, attempt: number, summary?: string, files: readonly HandoffFile[]
    }
    expect(manifest).toMatchObject({ nodeId: 'research', round: 2, attempt: 1, summary: '设计说明' })
    expect(manifest.files).toEqual(handoffFiles)

    // The run-root index merges the restored entry like a fresh settle.
    const runManifest = JSON.parse(readFileSync(join(runsDir, runId, 'manifest.json'), 'utf8')) as { files: { nodeId: string, path: string }[] }
    expect(runManifest.files).toEqual([{ ...handoffFiles[0], nodeId: 'research' }])

    // The replayed node-end carries the restored handoff fields, so a later
    // retry reuses them again instead of losing the manifest to the seed.
    const researchEnd = records.find((record) => record.name === XL_EVENTS.nodeEnd
      && (record.payload as { nodeId: string }).nodeId === 'research')
    expect(researchEnd?.payload).toMatchObject({ status: 'completed', handoff: handoffFiles, round: 2, attempt: 1 })
  })

  it('records the task an agent actually starts with, dropping inbound its context ignores', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-context-none'
    const pair = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'pair',
      name: 'Pair',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [] },
        { kind: 'agent', id: 'first', agent: 'first', task: 'First task' },
        { kind: 'agent', id: 'second', agent: 'second', task: 'Second task', context: 'none' },
        { kind: 'output', id: 'done', value: '{{nodes.second}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'first', kind: 'flow' },
        { id: 'e2', from: 'first', to: 'second', kind: 'flow' },
        { id: 'e3', from: 'second', to: 'done', kind: 'flow' },
      ],
    })
    const started: AgentRunInput<Agent>[] = []
    const { services, records } = testHarness(
      stubRunner(completedResult('UPSTREAM_PAYLOAD'), started),
      runId,
      runsDir,
    )
    await startWorkflowRun<Agent>({
      document: pair,
      inputs: {},
      runId,
      limits: LIMITS,
      services,
    }).outcome

    const secondStart = started.find((input) => input.task.startsWith('Second task'))
    const secondInput = records
      .filter((record) => record.name === XL_EVENTS.nodeInput)
      .map((record) => record.payload as { nodeId: string, text: string })
      .find((payload) => payload.nodeId === 'second')
    expect(secondInput?.text).toBe('Second task')
    expect(secondInput?.text).toBe(secondStart?.task)
    expect(secondInput?.text).not.toContain('UPSTREAM_PAYLOAD')
  })

  it('links the files a node declares as artifacts from the run working directory', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const declared = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'declared-chain',
      name: 'Declared Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
        { kind: 'agent', id: 'worker', agent: 'researcher', task: 'Work {{input.topic}}', artifacts: ['doc/*.md', '{{input.topic}}.md'] },
        { kind: 'output', id: 'done', value: '{{nodes.worker}}' },
      ],
      outputs: { result: '{{nodes.done}}' },
      edges: [
        { id: 'e1', from: 'start', to: 'worker', kind: 'flow' },
        { id: 'e2', from: 'worker', to: 'done', kind: 'flow' },
      ],
    })
    // The worker writes its declared files while it runs, the way a real
    // agent node leaves its deliverables behind.
    const writerRunner: AgentRunner<Agent> = {
      start: async () => {
        writeFileSync(join(workDir, 'doc', 'design.md'), '# design')
        writeFileSync(join(workDir, 'notes.md'), 'notes')
        return { childId: 'child-1', result: Promise.resolve(completedResult('worked')), dispose: async () => {} }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(writerRunner, 'run-scan', runsDir, workDir)
    const summary = await startWorkflowRun<Agent>({
      document: declared,
      inputs: { topic: 'notes' },
      runId: 'run-scan',
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    const scanned = summary.artifacts.filter((artifact) => artifact.nodeId === 'worker')
    expect(scanned.map((artifact) => artifact.id)).toEqual(['doc/design.md', 'notes.md'])
    expect(scanned[0]).toMatchObject({
      nodeId: 'worker',
      kind: 'file',
      title: 'design.md',
      bytes: 8,
    })
    // The address keeps the absolute path, so it names the same file after
    // the session's directory moves.
    const designAddress = `dsh-resource://file/session/run-root-session/${workDir.replace(/\\/g, '/')}/doc/design.md`
    expect(scanned[0]?.path).toBe(designAddress)
    const workerEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, artifacts: { nodeId: string, path: string }[] })
      .find((payload) => payload.nodeId === 'worker')
    expect(workerEnd?.artifacts.map((artifact) => artifact.path)).toContain(designAddress)

    const notice = runNoticeText(summary, runsDir)
    // Declared node files are the run card's job; the notice never enumerates them.
    expect(notice).not.toContain('Files:')
    expect(notice).toContain('Output: ' + join(runsDir, 'run-scan', 'artifacts', 'done', 'output.md'))
  })

  it('skips leftover files from earlier runs when declaring node artifacts', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    // An earlier run left a matching file behind in the shared working
    // directory; the pre-run baseline keeps it out of this node's output.
    const stale = join(workDir, 'doc', 'old.design.md')
    writeFileSync(stale, 'old')
    const declared = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'leftover-chain',
      name: 'Leftover Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
        { kind: 'agent', id: 'worker', agent: 'researcher', task: 'Work {{input.topic}}', artifacts: ['doc/*.md'] },
        { kind: 'output', id: 'done', value: '{{nodes.worker}}' },
      ],
      outputs: { result: '{{nodes.done}}' },
      edges: [
        { id: 'e1', from: 'start', to: 'worker', kind: 'flow' },
        { id: 'e2', from: 'worker', to: 'done', kind: 'flow' },
      ],
    })
    const writerRunner: AgentRunner<Agent> = {
      start: async () => {
        writeFileSync(join(workDir, 'doc', 'fresh.design.md'), 'fresh')
        return { childId: 'child-1', result: Promise.resolve(completedResult('worked')), dispose: async () => {} }
      },
      disposeAll: async () => {},
    }
    const { services } = testHarness(writerRunner, 'run-leftover', runsDir, workDir)
    const summary = await startWorkflowRun<Agent>({
      document: declared,
      inputs: { topic: 'demo' },
      runId: 'run-leftover',
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    const scanned = summary.artifacts.filter((artifact) => artifact.nodeId === 'worker')
    expect(scanned.map((artifact) => artifact.id)).toEqual(['doc/fresh.design.md'])
    const notice = runNoticeText(summary, runsDir)
    // No Files: enumeration means leftovers cannot leak into the notice either.
    expect(notice).not.toContain('Files:')
    expect(notice).not.toContain('old.design.md')
  })

  it('fails the run when the agent ends with an error and reports the failure', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-err'
    const { services, records } = testHarness(
      stubRunner({ output: [], stopReason: 'error', diagnostic: 'provider boom' }),
      runId,
      runsDir,
    )
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN,
      inputs: { topic: 'k8s' },
      runId,
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    const nodeErrors = records.filter((r) => r.name === XL_EVENTS.nodeError)
    expect(nodeErrors).toHaveLength(2)
    expect(nodeErrors.map((r) => (r.payload as { attempt: number }).attempt)).toEqual([1, 2])
    expect(nodeErrors[0]?.payload).toMatchObject({ class: 'transient', message: 'provider boom' })
    expect(byRecordName(records, XL_EVENTS.runEnd)).toMatchObject({ outcome: 'failed' })

    const notice = runNoticeText(summary, runsDir)
    expect(notice).toContain('failed')
    expect(notice).toContain('research')
    expect(notice).not.toContain('Output:')
  })

  it('continues a max-tokens activation in the same child session', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-continue'
    const document = chainWithDefaults({ maxOutputTokens: 150 })
    const results = [maxTokensResult('partial'), completedResult('finished')]
    const resumes: Array<{ prompt: string, maxTokens: number | undefined }> = []
    let starts = 0
    const executionAt = (index: number): AgentExecution => ({
      childId: 'child-1',
      result: Promise.resolve(results[index] ?? completedResult('unexpected extra continuation')),
      dispose: async () => {},
      progress: { runId: `activation-${index}`, toolCalls: 1, assistantMessages: 0, settled: true },
      resume: async (prompt, options) => {
        resumes.push({ prompt, maxTokens: options?.maxTokens })
        return executionAt(index + 1)
      },
    })
    const runner: AgentRunner<Agent> = {
      start: async () => { starts += 1; return executionAt(0) },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      resolveAgent: (id) => agentSpec(id, { maxTokens: 120 }),
      readNodeUsage: (childId) => childId === 'child-1' ? outputUsage(100) : undefined,
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('finished')
    expect(starts).toBe(1)
    expect(resumes).toHaveLength(1)
    expect(resumes[0]?.prompt).toContain('same task in this session and workspace')
    expect(resumes[0]?.maxTokens).toBe(50)
    expect(harness.records.filter((record) => record.name === XL_EVENTS.nodeError)).toHaveLength(0)
    const end = harness.records.find((record) => record.name === XL_EVENTS.nodeEnd
      && (record.payload as { nodeId?: string }).nodeId === 'research')
    expect(end?.payload).toMatchObject({ status: 'completed', attempt: 1 })
  })

  it('fails deterministically after the same-session continuation budget is exhausted', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-exhausted'
    const document = chainWithDefaults({ maxOutputTokens: 1000 })
    let starts = 0
    let resumes = 0
    const continuationLimits: Array<number | undefined> = []
    const executionAt = (index: number): AgentExecution => ({
      childId: 'child-1',
      result: Promise.resolve(maxTokensResult(`partial-${index}`)),
      dispose: async () => {},
      progress: { runId: `activation-${index}`, toolCalls: 1, assistantMessages: 0, settled: true },
      resume: async (_prompt, options) => {
        resumes += 1
        continuationLimits.push(options?.maxTokens)
        return executionAt(index + 1)
      },
    })
    const runner: AgentRunner<Agent> = {
      start: async () => { starts += 1; return executionAt(0) },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      readNodeUsage: (childId) => childId === 'child-1' ? outputUsage(100 * (resumes + 1)) : undefined,
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(1)
    expect(resumes).toBe(2)
    expect(continuationLimits).toEqual([900, 800])
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ class: 'deterministic', attempt: 1, refusal: 'not-retryable-class' })
    expect((errors[0]?.payload as { message: string }).message).toContain('exhausted 2')
  })

  it('refuses an output-token continuation when the truncated turn made no progress', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-no-progress'
    const document = chainWithDefaults({ maxOutputTokens: 1000 })
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => ({
        childId: 'child-1',
        result: Promise.resolve(maxTokensResult('')),
        dispose: async () => {},
        progress: { runId: 'activation-0', toolCalls: 0, assistantMessages: 0, settled: true },
        resume: async () => { resumes += 1; throw new Error('must not resume') },
      }),
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      readNodeUsage: (childId) => childId === 'child-1' ? outputUsage(10) : undefined,
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(resumes).toBe(0)
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ class: 'deterministic', attempt: 1 })
    expect((errors[0]?.payload as { message: string }).message).toContain('without observable progress')
  })

  it('stops continuing when text-only max-tokens rounds repeat the same output', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-repeated-text'
    const document = chainWithDefaults({ maxOutputTokens: 1000 })
    let starts = 0
    let resumes = 0
    const executionAt = (index: number): AgentExecution => ({
      childId: 'child-1',
      result: Promise.resolve(maxTokensResult('unchanged partial')),
      dispose: async () => {},
      progress: { runId: `activation-${index}`, toolCalls: 0, assistantMessages: 1, settled: true },
      resume: async () => { resumes += 1; return executionAt(index + 1) },
    })
    const runner: AgentRunner<Agent> = {
      start: async () => { starts += 1; return executionAt(0) },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      readNodeUsage: (childId) => childId === 'child-1' ? outputUsage(10 * (resumes + 1)) : undefined,
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(1)
    expect(resumes).toBe(1)
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ class: 'deterministic', attempt: 1, refusal: 'not-retryable-class' })
    expect((errors[0]?.payload as { message: string }).message).toContain('without observable progress')
  })

  it('keeps the legacy fresh-session retry when output continuations are disabled', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-legacy'
    const document = chainWithDefaults({ maxOutputContinuations: 0, maxOutputTokens: 1000 })
    let starts = 0
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => {
        starts += 1
        return {
          childId: `child-${starts}`,
          result: Promise.resolve(maxTokensResult('partial')),
          dispose: async () => {},
          progress: { runId: `activation-${starts}`, toolCalls: 1, assistantMessages: 0, settled: true },
          resume: async () => { resumes += 1; throw new Error('must not resume') },
        }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(runner, runId, runsDir)
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(2)
    expect(resumes).toBe(0)
    const errors = records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(2)
    expect(errors.map((record) => (record.payload as { class: string }).class)).toEqual(['transient', 'transient'])
  })

  it('keeps fresh max-attempt retries for structured output instead of resuming', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-structured'
    const document = chainWithDefaults({ maxOutputTokens: 1000 })
    let starts = 0
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => {
        starts += 1
        return {
          childId: `child-${starts}`,
          result: Promise.resolve(maxTokensResult('partial')),
          dispose: async () => {},
          progress: { runId: `activation-${starts}`, toolCalls: 1, assistantMessages: 0, settled: true },
          resume: async () => { resumes += 1; throw new Error('must not resume') },
        }
      },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      resolveAgent: (id) => agentSpec(id, { outputSchema: { type: 'object', additionalProperties: true } }),
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(2)
    expect(resumes).toBe(0)
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(2)
    expect(errors.map((record) => (record.payload as { attempt: number }).attempt)).toEqual([1, 2])
    expect(errors.map((record) => (record.payload as { class: string }).class)).toEqual(['transient', 'transient'])
  })

  it('uses spec maxTokens as the default cumulative output budget', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-default-budget'
    let starts = 0
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => {
        starts += 1
        return {
          childId: 'child-1',
          result: Promise.resolve(maxTokensResult('partial')),
          dispose: async () => {},
          progress: { runId: 'activation-0', toolCalls: 1, assistantMessages: 0, settled: true },
          resume: async () => { resumes += 1; throw new Error('must not resume') },
        }
      },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      resolveAgent: (id) => agentSpec(id, { maxTokens: 100 }),
      readNodeUsage: (childId) => childId === 'child-1' ? outputUsage(100) : undefined,
    }
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(1)
    expect(resumes).toBe(0)
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ class: 'deterministic', attempt: 1 })
    expect((errors[0]?.payload as { message: string }).message).toContain('exhausted its cumulative output-token budget (100/100)')
  })

  it('refuses an unmetered continuation when cumulative usage is missing', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-unmetered'
    const document = chainWithDefaults({ maxOutputTokens: 150 })
    const usageReads: string[] = []
    let starts = 0
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => {
        starts += 1
        return {
          childId: 'child-1',
          result: Promise.resolve(maxTokensResult('partial')),
          dispose: async () => {},
          progress: { runId: 'activation-0', toolCalls: 1, assistantMessages: 0, settled: true },
          resume: async () => { resumes += 1; throw new Error('must not resume') },
        }
      },
      disposeAll: async () => {},
    }
    const harness = testHarness(runner, runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      readNodeUsage: (childId) => { usageReads.push(childId); return undefined },
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(1)
    expect(resumes).toBe(0)
    expect(usageReads[0]).toBe('child-1')
    const errors = harness.records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ class: 'deterministic', attempt: 1 })
    expect((errors[0]?.payload as { message: string }).message).toContain('unmetered continuation')
  })

  it('keeps fresh max-attempt retries when the cumulative output budget is unknown', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-max-tokens-unknown-budget'
    let starts = 0
    let resumes = 0
    const runner: AgentRunner<Agent> = {
      start: async () => {
        starts += 1
        return {
          childId: `child-${starts}`,
          result: Promise.resolve(maxTokensResult('partial')),
          dispose: async () => {},
          progress: { runId: `activation-${starts}`, toolCalls: 1, assistantMessages: 0, settled: true },
          resume: async () => { resumes += 1; throw new Error('must not resume') },
        }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(runner, runId, runsDir)
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(starts).toBe(2)
    expect(resumes).toBe(0)
    const errors = records.filter((record) => record.name === XL_EVENTS.nodeError)
    expect(errors).toHaveLength(2)
    expect(errors.map((record) => (record.payload as { attempt: number }).attempt)).toEqual([1, 2])
    expect(errors.map((record) => (record.payload as { class: string }).class)).toEqual(['transient', 'transient'])
  })

  it.each([
    { originalMaxTokens: 120 },
    { originalMaxTokens: undefined },
  ])('caps the initial request to the cumulative output budget (original: $originalMaxTokens)', async ({ originalMaxTokens }) => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = `run-max-tokens-initial-cap-${originalMaxTokens ?? 'unset'}`
    const document = chainWithDefaults({ maxOutputTokens: 50 })
    const started: AgentRunInput<Agent>[] = []
    const harness = testHarness(stubRunner(completedResult('capped'), started), runId, runsDir)
    const services: WorkflowRunServices<Agent> = {
      ...harness.services,
      resolveAgent: (id) => agentSpec(id, originalMaxTokens === undefined ? {} : { maxTokens: originalMaxTokens }),
    }
    const summary = await startWorkflowRun<Agent>({
      document, inputs: { topic: 'k8s' }, runId, limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('capped')
    expect(started).toHaveLength(1)
    expect(started[0]?.spec.maxTokens).toBe(50)
    expect(harness.records.filter((record) => record.name === XL_EVENTS.nodeError)).toHaveLength(0)
  })

  it('aborts a hung agent activation and settles the run as cancelled', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const runId = 'run-abort'
    let disposes = 0
    // A child that never returns on its own: only dispose() settles it,
    // exactly like a provider request that hangs forever.
    const hung: AgentRunner<Agent> = {
      start: async () => {
        let settleResult: (result: SubagentResult) => void = () => {}
        const result = new Promise<SubagentResult>((resolve) => { settleResult = resolve })
        return {
          childId: 'child-1',
          result,
          dispose: async () => {
            disposes += 1
            settleResult({ output: [], stopReason: 'aborted' })
          },
        }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(hung, runId, runsDir)
    const handle = startWorkflowRun<Agent>({
      document: CHAIN,
      inputs: { topic: 'k8s' },
      runId,
      limits: LIMITS,
      services,
    })
    // Let the run reach the agent node, then stop it mid-flight.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    handle.abort(new Error('stop requested'))
    const summary = await handle.outcome

    expect(summary.outcome).toBe('cancelled')
    expect(disposes).toBe(1)
    const researchEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, status: string })
      .find((payload) => payload.nodeId === 'research')
    expect(researchEnd?.status).toBe('cancelled')
    expect(records.filter((record) => record.name === XL_EVENTS.runEnd)[0]?.payload)
      .toMatchObject({ outcome: 'cancelled' })
    const journalNames = readFileSync(join(runsDir, runId, 'journal.jsonl'), 'utf8').trim().split('\n')
      .map((line) => (JSON.parse(line) as { name: string }).name)
    expect(journalNames.at(-1)).toBe(XL_EVENTS.runEnd)
  })

  it('fails the run when required inputs are missing', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const { services } = testHarness(stubRunner(completedResult('done')), 'run-missing', runsDir)
    const summary = await startWorkflowRun<Agent>({
      document: CHAIN,
      inputs: {},
      runId: 'run-missing',
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(summary.failures.some((failure) => failure.message.includes('missing required run inputs: topic')))
      .toBe(true)
  })

  it('starts self nodes under the initiating parent', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const selfChain = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'self-chain',
      name: 'Self Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [] },
        { kind: 'agent', id: 'me', agent: 'researcher', task: 't', self: true },
        { kind: 'output', id: 'done', value: '{{nodes.me.output}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'me', kind: 'flow' },
        { id: 'e2', from: 'me', to: 'done', kind: 'flow' },
      ],
    })
    const started: AgentRunInput<Agent>[] = []
    const { services } = testHarness(stubRunner(completedResult('done'), started), 'run-self', runsDir)
    const summary = await startWorkflowRun<Agent>({
      document: selfChain,
      inputs: {},
      runId: 'run-self',
      limits: LIMITS,
      services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(started).toHaveLength(1)
    expect(started[0]?.parent).toBe(services.initiatorParent)
  })

  it('records the handoff manifest and settlement round/attempt when handoff is on', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const declared = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'handoff-chain',
      name: 'Handoff Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
        {
          kind: 'agent',
          id: 'worker',
          agent: 'researcher',
          task: 'Work {{input.topic}}',
          artifacts: [{ glob: 'doc/*.md', title: 'Design', summary: 'read first', role: 'handoff' }],
        },
        { kind: 'output', id: 'done', value: '{{nodes.worker}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'worker', kind: 'flow' },
        { id: 'e2', from: 'worker', to: 'done', kind: 'flow' },
      ],
    })
    const writerRunner: AgentRunner<Agent> = {
      start: async () => {
        writeFileSync(join(workDir, 'doc', 'design.md'), '# design')
        return { childId: 'child-1', result: Promise.resolve(completedResult('worked')), dispose: async () => {} }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(writerRunner, 'run-handoff', runsDir, workDir, { handoff: 'reference' })
    const summary = await startWorkflowRun<Agent>({
      document: declared,
      inputs: { topic: 'chiplet' },
      runId: 'run-handoff',
      limits: LIMITS,
      services,
    }).outcome
    expect(summary.outcome).toBe('completed')

    const workerEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as {
        nodeId: string
        round?: number
        attempt?: number
        handoff?: readonly Record<string, unknown>[]
      })
      .find((payload) => payload.nodeId === 'worker')
    expect(workerEnd?.round).toBe(1)
    expect(workerEnd?.attempt).toBe(1)
    expect(workerEnd?.handoff).toEqual([{
      path: 'doc/design.md',
      title: 'Design',
      summary: 'read first',
      role: 'handoff',
      copied: false,
      bytes: 8,
      sha256: sha256Of('# design'),
    }])

    const manifest = JSON.parse(readFileSync(join(runsDir, 'run-handoff', 'nodes', 'worker', 'manifest.json'), 'utf8')) as { files: unknown[] }
    expect(manifest).toMatchObject({ runId: 'run-handoff', nodeId: 'worker', round: 1, attempt: 1 })
    expect(manifest.files).toHaveLength(1)
    expect(existsSync(join(runsDir, 'run-handoff', 'manifest.json'))).toBe(true)
  })

  it('injects the upstream handoff index into the task and the node-input record', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const chain = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'inputs-chain',
      name: 'Inputs Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [] },
        { kind: 'agent', id: 'designer', agent: 'designer', task: 'Design the thing', artifacts: ['doc/*.md'] },
        { kind: 'agent', id: 'writer', agent: 'writer', task: 'Write the report', inputs: ['designer'] },
        { kind: 'output', id: 'done', value: '{{nodes.writer}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'designer', kind: 'flow' },
        { id: 'e2', from: 'designer', to: 'writer', kind: 'flow' },
        { id: 'e3', from: 'writer', to: 'done', kind: 'flow' },
      ],
    })
    const started: AgentRunInput<Agent>[] = []
    const designerRunner: AgentRunner<Agent> = {
      start: async (input) => {
        started.push(input)
        if (input.task === 'Design the thing') writeFileSync(join(workDir, 'doc', 'design.md'), '# design')
        return { childId: 'child-1', result: Promise.resolve(completedResult('worked')), dispose: async () => {} }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(designerRunner, 'run-inputs', runsDir, workDir, { handoff: 'reference' })
    await startWorkflowRun<Agent>({ document: chain, inputs: {}, runId: 'run-inputs', limits: LIMITS, services }).outcome

    const writerInput = records.filter((record) => record.name === XL_EVENTS.nodeInput)
      .map((record) => record.payload as { nodeId: string, text: string })
      .find((payload) => payload.nodeId === 'writer')
    expect(writerInput?.text).toContain('[handoff artifacts from designer]')
    expect(writerInput?.text).toContain('doc/design.md')
    // What the model read is what the log holds: the injected task is the activation's task too.
    expect(started.find((input) => input.task.includes('Write the report'))?.task).toBe(writerInput?.text)
  })

  it('truncates the artifact .files index to artifactIndexMaxBytes at frame construction', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const chain = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'files-chain',
      name: 'Files Chain',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [] },
        { kind: 'agent', id: 'designer', agent: 'designer', task: 'Design the thing', artifacts: ['doc/*.md'] },
        { kind: 'agent', id: 'writer', agent: 'writer', task: 'Files={{artifacts.designer.files}}' },
        { kind: 'output', id: 'done', value: '{{nodes.writer}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'designer', kind: 'flow' },
        { id: 'e2', from: 'designer', to: 'writer', kind: 'flow' },
        { id: 'e3', from: 'writer', to: 'done', kind: 'flow' },
      ],
    })
    const designerRunner: AgentRunner<Agent> = {
      start: async (input) => {
        if (input.task === 'Design the thing') writeFileSync(join(workDir, 'doc', 'design.md'), '# design')
        return { childId: 'child-1', result: Promise.resolve(completedResult('worked')), dispose: async () => {} }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(designerRunner, 'run-files', runsDir, workDir, {
      handoff: 'reference',
      indexMaxBytes: 40,
    })
    await startWorkflowRun<Agent>({ document: chain, inputs: {}, runId: 'run-files', limits: LIMITS, services }).outcome

    const writerInput = records.filter((record) => record.name === XL_EVENTS.nodeInput)
      .map((record) => record.payload as { nodeId: string, text: string })
      .find((payload) => payload.nodeId === 'writer')
    // One entry cannot fit 40 bytes, so the list is emptied and the flag is set.
    expect(writerInput?.text).toContain('{"files":[],"truncated":true}')
  })

  it('roots a child run in subworkflows/<node>/<childRunId> and folds its handoff into the parent', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const { parent, child } = handoffSubworkflowDocs()
    const runner: AgentRunner<Agent> = {
      start: async (input) => {
        if (input.task === 'child work') writeFileSync(join(workDir, 'doc', 'child.md'), '# child')
        return { childId: 'child-1', result: Promise.resolve(completedResult('child done')) }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(
      runner, 'run-sub', runsDir, workDir, { handoff: 'reference' }, { 'child-handoff': child },
    )
    const summary = await startWorkflowRun<Agent>({
      document: parent, inputs: {}, runId: 'run-sub', limits: LIMITS, services,
    }).outcome
    expect(summary.outcome).toBe('completed')

    // The parent journal holds only the parent's nodes; the child's records
    // live in the child's own journal under subworkflows/<node>/<childRunId>/.
    const parentJournal = readFileSync(join(runsDir, 'run-sub', 'journal.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { name: string, payload: { nodeId?: string, runId: string } })
    expect(parentJournal[0]?.name).toBe(XL_EVENTS.runStart)
    const parentNodes = parentJournal.filter((record) => record.name === XL_EVENTS.nodeStart).map((record) => record.payload.nodeId)
    expect([...parentNodes].sort()).toEqual(['pin', 'pout', 'sub'])
    expect(parentNodes).not.toContain('cwork')

    const childIds = readdirSync(join(runsDir, 'run-sub', 'subworkflows', 'sub'))
    expect(childIds).toHaveLength(1)
    const childRunId = childIds[0]!
    const childJournal = readFileSync(join(runsDir, 'run-sub', 'subworkflows', 'sub', childRunId, 'journal.jsonl'), 'utf8')
    const childFirst = JSON.parse(childJournal.trim().split('\n')[0]!) as { name: string, payload: { runId: string, sessionId?: string, initiatorSessionId?: string } }
    expect(childFirst.name).toBe(XL_EVENTS.runStart)
    expect(childFirst.payload.runId).toBe(childRunId)
    // The child's run-start still carries the parent session ids so the board
    // and the initiator mirror keep folding its records.
    expect(childFirst.payload.sessionId).toBe('run-root-session')
    expect(childFirst.payload.initiatorSessionId).toBe('initiator-session')
    expect(childJournal).toContain('"nodeId":"cwork"')

    // The child handoff reaches the parent node-end and manifest with the
    // origin-relative path and no storedPath in reference mode.
    const expected = [{
      path: 'doc/child.md',
      bytes: 7,
      sha256: sha256Of('# child'),
      role: 'handoff',
      copied: false,
    }]
    const subEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, handoff?: readonly Record<string, unknown>[] })
      .find((payload) => payload.nodeId === 'sub')
    expect(subEnd?.handoff).toEqual(expected)
    const manifest = JSON.parse(readFileSync(join(runsDir, 'run-sub', 'nodes', 'sub', 'manifest.json'), 'utf8')) as { files: readonly Record<string, unknown>[] }
    expect(manifest.files).toEqual(expected)
  })

  it('re-addresses a copied child handoff relative to the parent run root', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-work-'))
    mkdirSync(join(workDir, 'doc'))
    const { parent, child } = handoffSubworkflowDocs()
    const runner: AgentRunner<Agent> = {
      start: async (input) => {
        if (input.task === 'child work') writeFileSync(join(workDir, 'doc', 'child.md'), '# child')
        return { childId: 'child-1', result: Promise.resolve(completedResult('child done')) }
      },
      disposeAll: async () => {},
    }
    const { services, records } = testHarness(
      runner, 'run-sub-copy', runsDir, workDir, { handoff: 'copy' }, { 'child-handoff': child },
    )
    const summary = await startWorkflowRun<Agent>({
      document: parent, inputs: {}, runId: 'run-sub-copy', limits: LIMITS, services,
    }).outcome
    expect(summary.outcome).toBe('completed')

    const childRunId = readdirSync(join(runsDir, 'run-sub-copy', 'subworkflows', 'sub'))[0]!
    const subEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, handoff?: readonly Record<string, unknown>[] })
      .find((payload) => payload.nodeId === 'sub')
    expect(subEnd?.handoff?.[0]).toMatchObject({
      path: 'doc/child.md',
      copied: false,
      storedPath: `subworkflows/sub/${childRunId}/nodes/cwork/files/doc/child.md`,
    })
    // The child stored its own copy; the parent did not copy the bytes again.
    expect(readFileSync(
      join(runsDir, 'run-sub-copy', 'subworkflows', 'sub', childRunId, 'nodes', 'cwork', 'files', 'doc', 'child.md'),
      'utf8',
    )).toBe('# child')
    expect(existsSync(join(runsDir, 'run-sub-copy', 'nodes', 'sub', 'files'))).toBe(false)
  })

  it('reclaims the scratch directory by default and keeps it when keepScratch is set', async () => {
    for (const keepScratch of [false, true]) {
      const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
      const runId = keepScratch ? 'run-keep' : 'run-drop'
      const scratch = join(runsDir, runId, 'scratch')
      const document = parseWorkflowDocument({
        schemaVersion: 1,
        id: 'scratch-flow',
        name: 'Scratch',
        entry: 'start',
        nodes: [
          { kind: 'input', id: 'start', params: [] },
          { kind: 'agent', id: 'work', agent: 'researcher', task: 'write a draft' },
          { kind: 'output', id: 'done', value: '{{nodes.work}}' },
        ],
        edges: [
          { id: 'e1', from: 'start', to: 'work', kind: 'flow' },
          { id: 'e2', from: 'work', to: 'done', kind: 'flow' },
        ],
        outputs: { result: '{{nodes.done}}' },
      })
      const runner: AgentRunner<Agent> = {
        start: async () => {
          mkdirSync(scratch, { recursive: true })
          writeFileSync(join(scratch, 'draft.md'), 'draft')
          return { childId: 'child-1', result: Promise.resolve(completedResult('done')), dispose: async () => {} }
        },
        disposeAll: async () => {},
      }
      const { services } = testHarness(
        runner, runId, runsDir, process.cwd(), { handoff: 'reference', scratchDir: scratch, keepScratch },
      )
      const summary = await startWorkflowRun<Agent>({
        document, inputs: {}, runId, limits: LIMITS, services,
      }).outcome
      expect(summary.outcome).toBe('completed')
      expect(existsSync(scratch)).toBe(keepScratch)
      expect(existsSync(join(scratch, 'draft.md'))).toBe(keepScratch)
    }
  })

  it('renders {{run.scratchDir}} empty when the store exposes no scratch root', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-runs-'))
    const document = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'nodraft-flow',
      name: 'NoDraft',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [] },
        { kind: 'agent', id: 'work', agent: 'researcher', task: 'draft in {{run.scratchDir}}here' },
        { kind: 'output', id: 'done', value: '{{nodes.work}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'work', kind: 'flow' },
        { id: 'e2', from: 'work', to: 'done', kind: 'flow' },
      ],
      outputs: { result: '{{nodes.done}}' },
    })
    // No scratchDir: the out-of-origin run omits it, so the template root is absent.
    const { services, records } = testHarness(
      stubRunner(completedResult('done')), 'run-nodraft', runsDir, process.cwd(), { handoff: 'reference' },
    )
    await startWorkflowRun<Agent>({
      document, inputs: {}, runId: 'run-nodraft', limits: LIMITS, services,
    }).outcome
    const workInput = records.filter((record) => record.name === XL_EVENTS.nodeInput)
      .map((record) => record.payload as { nodeId: string, text: string })
      .find((payload) => payload.nodeId === 'work')
    expect(workInput?.text).toBe('draft in here')
  })
})

/** The payload of the one record with this name. */
function byRecordName(records: Record[], name: XlEventType): unknown {
  const found = records.filter((record) => record.name === name)
  expect(found).toHaveLength(1)
  return found[0]?.payload
}
