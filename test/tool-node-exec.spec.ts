/**
 * Tool-node execution tests: string arguments render as templates, other JSON
 * values pass through untouched, and executor failures reach the run with
 * their classification.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentRunner } from '../src/host/agents/run.ts'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'
import { NodeExecutionError } from '../src/host/workflow/contracts.ts'
import type { ToolExecutor, WorkflowRunLimits, WorkflowRunServices } from '../src/host/workflow/contracts.ts'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'
import { startWorkflowRun } from '../src/host/workflow/run.ts'
import { XL_EVENTS, type XlEventType } from '../src/host/events.ts'

const TOOL_FLOW = parseWorkflowDocument({
  schemaVersion: 1,
  id: 'tool-flow',
  name: 'ToolFlow',
  entry: 'start',
  nodes: [
    { kind: 'input', id: 'start', params: [{ name: 'target', required: true }] },
    {
      kind: 'tool',
      id: 'call',
      tool: 'write_file',
      args: { path: '{{input.target}}', overwrite: true, nested: { label: '{{input.target}}' } },
    },
    { kind: 'output', id: 'done', value: '{{nodes.call}}' },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'call', kind: 'flow' },
    { id: 'e2', from: 'call', to: 'done', kind: 'flow' },
  ],
  outputs: { result: '{{nodes.done}}' },
})

const LIMITS: WorkflowRunLimits = {
  maxConcurrentNodes: 2,
  maxSteps: 10,
  runTimeoutMs: 5000,
  scriptTimeoutMs: 1000,
  allowedScriptRuntimes: ['shell'],
}

/** One durable record as the sink captured it. */
interface JournalRecord {
  readonly name: XlEventType
  readonly payload: unknown
}

/**
 * Services over an in-memory journal: the flow runs no agent and no
 * subworkflow nodes, and the supplied executor is the only host capability.
 * @param runTool - the executor under test; omit to model a host that wires none.
 * @returns the run services and the captured records.
 */
function harness(runTool?: ToolExecutor): {
  readonly services: WorkflowRunServices<Agent>
  readonly records: JournalRecord[]
} {
  const records: JournalRecord[] = []
  const runner: AgentRunner<Agent> = {
    start: async () => { throw new Error('tool flows run no agent nodes') },
    disposeAll: async () => {},
  }
  const services: WorkflowRunServices<Agent> = {
    runner,
    parent: { id: SessionId('run-root') } as Agent,
    initiatorParent: { id: SessionId('initiator'), followup: () => {} } as Agent,
    resolveAgent: () => { throw new Error('tool flows resolve no agents') },
    record: async (name, payload) => { records.push({ name, payload }) },
    artifacts: createRunArtifactStore({
      runsDir: 'unused',
      runId: 'unused',
      persistRuns: false,
      sessionId: 'run-root-session',
      cwd: process.cwd(),
    }),
    artifactsFor: () => createRunArtifactStore({
      runsDir: 'unused',
      runId: 'unused-child',
      persistRuns: false,
      sessionId: 'run-root-session',
      cwd: process.cwd(),
    }),
    recordFor: () => async (name, payload) => { records.push({ name, payload }) },
    loadSubworkflow: () => { throw new Error('tool flows load no subworkflow') },
    readMemory: () => '',
    ...(runTool === undefined ? {} : { runTool }),
  }
  return { services, records }
}

describe('tool node execution', () => {
  it('renders string arguments and passes other JSON values through', async () => {
    const seen: Record<string, unknown>[] = []
    const { services } = harness(async ({ args }) => {
      seen.push({ ...args })
      return 'written'
    })
    const summary = await startWorkflowRun<Agent>({
      document: TOOL_FLOW, inputs: { target: 'report.md' }, runId: 'tool-1', limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('written')
    expect(seen).toEqual([
      { path: 'report.md', overwrite: true, nested: { label: '{{input.target}}' } },
    ])
  })

  it('does not retry a deterministic failure and records the refusal', async () => {
    let calls = 0
    const { services, records } = harness(async () => {
      calls += 1
      throw new NodeExecutionError('deterministic', 'the tool rejected its arguments')
    })
    const summary = await startWorkflowRun<Agent>({
      document: TOOL_FLOW, inputs: { target: 'report.md' }, runId: 'tool-2', limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(calls).toBe(1)
    expect(records.filter((record) => record.name === XL_EVENTS.nodeError).map((record) => record.payload))
      .toMatchObject([{ nodeId: 'call', class: 'deterministic', attempt: 1, refusal: 'not-retryable-class' }])
  })

  it('retries a transient failure to the document cap and records the refusal', async () => {
    let calls = 0
    const { services, records } = harness(async () => {
      calls += 1
      throw new NodeExecutionError('transient', 'the tool timed out')
    })
    const summary = await startWorkflowRun<Agent>({
      document: TOOL_FLOW, inputs: { target: 'report.md' }, runId: 'tool-3', limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
    expect(calls).toBe(2)
    expect(records.filter((record) => record.name === XL_EVENTS.nodeError).map((record) => record.payload))
      .toMatchObject([
        { nodeId: 'call', class: 'transient', attempt: 1 },
        { nodeId: 'call', class: 'transient', attempt: 2, refusal: 'attempts-exhausted' },
      ])
  })

  it('fails when the host wired no executor', async () => {
    const { services } = harness()
    const summary = await startWorkflowRun<Agent>({
      document: TOOL_FLOW, inputs: { target: 'report.md' }, runId: 'tool-3', limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('failed')
  })
})
