/**
 * Script-node execution tests: env values render as templates against the
 * node's frame, and the rendered entries reach the executor with the node's
 * stdin policy.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentRunner } from '../src/host/agents/run.ts'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'
import type { ScriptExecutor, WorkflowRunLimits, WorkflowRunServices } from '../src/host/workflow/contracts.ts'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'
import { startWorkflowRun } from '../src/host/workflow/run.ts'

const SCRIPT_FLOW = parseWorkflowDocument({
  schemaVersion: 1,
  id: 'script-flow',
  name: 'ScriptFlow',
  entry: 'start',
  nodes: [
    { kind: 'input', id: 'start', params: [{ name: 'target', required: true }] },
    {
      kind: 'script',
      id: 'gen',
      runtime: 'shell',
      command: 'node gen.mjs',
      env: { TARGET: '{{input.target}}', MODE: 'fast' },
    },
    { kind: 'output', id: 'done', value: '{{nodes.gen}}' },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'gen', kind: 'flow' },
    { id: 'e2', from: 'gen', to: 'done', kind: 'flow' },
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

/**
 * Services over an in-memory journal: the flow runs no agent and no
 * subworkflow nodes, and the supplied executor is the only host capability.
 * @param runScript - the executor under test; omit to model a host that wires none.
 * @returns the run services for one run.
 */
function harness(runScript?: ScriptExecutor): WorkflowRunServices<Agent> {
  const runner: AgentRunner<Agent> = {
    start: async () => { throw new Error('script flows run no agent nodes') },
    disposeAll: async () => {},
  }
  return {
    runner,
    parent: { id: SessionId('run-root') } as Agent,
    initiatorParent: { id: SessionId('initiator'), followup: () => {} } as Agent,
    resolveAgent: () => { throw new Error('script flows resolve no agents') },
    record: async () => {},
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
    recordFor: () => async () => {},
    loadSubworkflow: () => { throw new Error('script flows load no subworkflow') },
    readMemory: () => '',
    ...(runScript === undefined ? {} : { runScript }),
  }
}

describe('script node execution', () => {
  it('renders env templates and forwards them with the node stdin', async () => {
    const seen: { readonly env: Record<string, string>, readonly stdin: string }[] = []
    const services = harness(async (input) => {
      seen.push({ env: { ...input.env }, stdin: input.stdin })
      return { stdout: 'generated' }
    })
    const summary = await startWorkflowRun<Agent>({
      document: SCRIPT_FLOW, inputs: { target: 'report.md' }, runId: 'script-1', limits: LIMITS, services,
    }).outcome

    expect(summary.outcome).toBe('completed')
    expect(summary.outputs.result).toBe('generated')
    expect(seen).toEqual([{ env: { TARGET: 'report.md', MODE: 'fast' }, stdin: '' }])
  })

  it('fails when the host wired no executor', async () => {
    const summary = await startWorkflowRun<Agent>({
      document: SCRIPT_FLOW, inputs: { target: 'report.md' }, runId: 'script-2', limits: LIMITS, services: harness(),
    }).outcome

    expect(summary.outcome).toBe('failed')
  })
})
