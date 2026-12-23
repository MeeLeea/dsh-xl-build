/** The workflow agent convention: placeholder replacement, appending, stripping, and built-in coverage. */
import { describe, expect, it } from 'vitest'
import { AgentSpecSchema, AGENT_CONVENTION_PLACEHOLDER } from '../src/host/agents/spec.ts'
import {
  AGENT_CONVENTION_TEXT,
  applyAgentConvention,
  stripAgentConventionPlaceholders,
  withAgentConvention,
} from '../src/host/agents/convention.ts'
import { loadAgentDirectory, resolveBuiltInAgentsDir } from '../src/host/agents/registry.ts'

const DEFINITION = { id: 'worker', name: 'Worker', description: 'Implements a scoped change.' }

describe('agent convention', () => {
  it('replaces the placeholder in place', () => {
    expect(applyAgentConvention(`Role.\n\n${AGENT_CONVENTION_PLACEHOLDER}\n\nTail.`))
      .toBe(`Role.\n\n${AGENT_CONVENTION_TEXT}\n\nTail.`)
  })

  it('appends the convention to a prompt without the placeholder, once', () => {
    const once = applyAgentConvention('Role.')
    expect(once).toBe(`Role.\n\n${AGENT_CONVENTION_TEXT}`)
    expect(applyAgentConvention(once)).toBe(once)
  })

  it('strips the placeholder for activation paths outside the workflow', () => {
    expect(stripAgentConventionPlaceholders(`Role.\n\n${AGENT_CONVENTION_PLACEHOLDER}\n`)).toBe('Role.')
    expect(stripAgentConventionPlaceholders('Role.')).toBe('Role.')
  })

  it('activates a copy under the convention and leaves the registered spec untouched', () => {
    const spec = AgentSpecSchema.parse({ ...DEFINITION, prompt: `Work.\n\n${AGENT_CONVENTION_PLACEHOLDER}` })
    const activated = withAgentConvention(spec)
    expect(activated).not.toBe(spec)
    expect(activated.prompt).toBe(`Work.\n\n${AGENT_CONVENTION_TEXT}`)
    expect(spec.prompt).toBe(`Work.\n\n${AGENT_CONVENTION_PLACEHOLDER}`)
    expect(withAgentConvention(activated)).toBe(activated)
  })

  it('rejects a prompt with more than one placeholder', () => {
    const result = AgentSpecSchema.safeParse({
      ...DEFINITION,
      prompt: `${AGENT_CONVENTION_PLACEHOLDER} and ${AGENT_CONVENTION_PLACEHOLDER}`,
    })
    expect(result.success).toBe(false)
  })

  it('every built-in agent prompt places the convention exactly once', () => {
    const dir = resolveBuiltInAgentsDir()
    expect(dir).toBeDefined()
    const specs = loadAgentDirectory(dir ?? '').flatMap((entry) => entry.status === 'valid' ? [entry.spec] : [])
    expect(specs.length).toBeGreaterThan(0)
    for (const spec of specs) {
      expect(spec.prompt.split(AGENT_CONVENTION_PLACEHOLDER).length - 1, spec.id).toBe(1)
      expect(applyAgentConvention(spec.prompt), spec.id).not.toContain(AGENT_CONVENTION_PLACEHOLDER)
    }
  })
})
