/**
 * Host-bound run executor tests: a stub agent runner drives a three-node
 * chain, the run journals durable records, writes artifacts, and settles the
 * summary the command runtime forwards to the initiating session.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { AgentRunInput, AgentRunner } from '../src/host/agents/run.ts'
import { AgentSpecSchema } from '../src/host/agents/spec.ts'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'
import type { WorkflowRunLimits, WorkflowRunServices, WorkflowResumeSeed } from '../src/host/workflow/contracts.ts'
import { runNoticeText } from '../src/host/workflow/notice.ts'
import { startWorkflowRun } from '../src/host/workflow/run.ts'
import { XL_EVENTS, type XlEventType } from '../src/host/events.ts'

/** The completed result a stub child ends with. */
function completedResult(text: string): SubagentResult {
  return { output: [{ type: 'text', text }], stopReason: 'completed' }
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

const LIMITS: WorkflowRunLimits = {
  maxConcurrentNodes: 2,
  maxSteps: 20,
  runTimeoutMs: 5000,
  scriptTimeoutMs: 1000,
  allowedScriptRuntimes: ['shell'],
  retryableToolErrors: [],
}

/** One journal record as the sink captured it. */
interface JournalRecord {
  readonly name: XlEventType
  readonly payload: unknown
}

/**
 * Services over a temp runs directory: agents resolve through the schema,
 * records land in the array, and the fake parents are minimal agents.
 */
function testHarness(runner: AgentRunner<Agent>, runId: string, runsDir: string, cwd: string = process.cwd()): {
  readonly services: WorkflowRunServices<Agent>
  readonly records: JournalRecord[]
} {
  const records: JournalRecord[] = []
  const services: WorkflowRunServices<Agent> = {
    runner,
    parent: { id: SessionId('run-root') } as Agent,
    initiatorParent: { id: SessionId('initiator'), followup: () => {} } as Agent,
    runRootSessionId: 'run-root-session',
    initiatorSessionId: 'initiator-session',
    resolveAgent: (id) => AgentSpecSchema.parse({
      id,
      name: id,
      description: `stub ${id} agent`,
      prompt: 'You are a stub.',
    }),
    record: async (name, payload) => { records.push({ name, payload }) },
    artifacts: createRunArtifactStore({ runsDir, runId, persistRuns: true, sessionId: 'run-root-session', cwd }),
    loadSubworkflow: (id) => { throw new Error(`workflow "${id}" is not saved`) },
    readMemory: () => '',
  }
  return { services, records }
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
    expect(scanned[0]?.path).toBe('dsh-resource://file/session/run-root-session/doc/design.md')
    const workerEnd = records.filter((record) => record.name === XL_EVENTS.nodeEnd)
      .map((record) => record.payload as { nodeId: string, artifacts: { nodeId: string, path: string }[] })
      .find((payload) => payload.nodeId === 'worker')
    expect(workerEnd?.artifacts.map((artifact) => artifact.path)).toContain('dsh-resource://file/session/run-root-session/doc/design.md')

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
})

/** The payload of the one record with this name. */
function byRecordName(records: Record[], name: XlEventType): unknown {
  const found = records.filter((record) => record.name === name)
  expect(found).toHaveLength(1)
  return found[0]?.payload
}
