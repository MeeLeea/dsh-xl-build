/**
 * Pre-run tool readiness tests: every reason names the node or the
 * presentation mode that would block it, and documents without tool nodes
 * never report.
 */
import { describe, expect, it } from 'vitest'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'
import type { ToolReadiness } from '../src/host/workflow/tool-readiness.ts'
import { toolNodeIssues } from '../src/host/workflow/tool-readiness.ts'

/** A document whose `call` tool node follows an input node. */
function documentWithTool(tool = 'todo_write') {
  return parseWorkflowDocument({
    schemaVersion: 1,
    id: 'readiness',
    name: 'Readiness',
    entry: 'start',
    nodes: [
      { kind: 'input', id: 'start' },
      { kind: 'tool', id: 'call', tool, args: {} },
    ],
    edges: [{ id: 'e1', from: 'start', to: 'call', kind: 'flow' }],
  })
}

/** Readiness that accepts everything unless a test overrides one clause. */
function readiness(overrides: Partial<ToolReadiness> = {}): ToolReadiness {
  return {
    allowedTools: ['todo_write'],
    visible: () => true,
    ptcOnly: false,
    ...overrides,
  }
}

describe('toolNodeIssues', () => {
  it('accepts an allowed, visible tool', () => {
    expect(toolNodeIssues(documentWithTool(), readiness())).toEqual([])
  })

  it('reports a tool outside the deployment allowlist', () => {
    expect(toolNodeIssues(documentWithTool(), readiness({ allowedTools: [] }))).toEqual([
      { severity: 'error', message: 'tool node "call" calls "todo_write", which allowedTools does not include' },
    ])
  })

  it('reports a tool the session scope hides', () => {
    const issues = toolNodeIssues(documentWithTool(), readiness({ visible: (name) => name !== 'todo_write' }))
    expect(issues).toHaveLength(1)
    expect(issues[0]?.severity).toBe('error')
    expect(issues[0]?.message).toContain('"call"')
    expect(issues[0]?.message).toContain('does not expose')
  })

  it('reports PTC-only presentation once', () => {
    const issues = toolNodeIssues(documentWithTool(), readiness({ ptcOnly: true }))
    expect(issues).toHaveLength(1)
    expect(issues[0]?.severity).toBe('error')
    expect(issues[0]?.message).toContain(RUN_CODE_NAME)
  })

  it('ignores documents without tool nodes', () => {
    const document = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'notes',
      name: 'Notes',
      entry: 'start',
      nodes: [{ kind: 'note', id: 'start', text: 'x' }],
      edges: [],
    })
    expect(toolNodeIssues(document, readiness({ ptcOnly: true, allowedTools: [] }))).toEqual([])
  })
})
