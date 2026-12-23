/*
 * Workflow agent convention.
 *
 * Workflow agents run as continuable children of the run's root session,
 * which puts the session's collaboration tools (`send_message`, `list_agents`,
 * `wait_agent`) within their reach. A child that reports to `lead` through
 * `send_message` drops its message into the user's conversation and wakes the
 * root agent, which then starts driving the run in parallel with the engine.
 * Every agent prompt therefore carries this convention when a workflow
 * activates it: results travel through the final reply, which the engine
 * hands to downstream nodes.
 *
 * An agent prompt places the text with the `{{agent.convention}}` placeholder;
 * a prompt without the placeholder gets the text appended. The other
 * activation paths (preset delegation, `xl_agent_run`) strip the placeholder
 * instead: there a child may legitimately message its caller.
 *
 * The non-ASCII text itself lives in convention-text.ts and is re-exported
 * here: the oxc parser behind vite and rolldown rejects a file that combines
 * those literals with `\n` escapes ("Invalid Unicode escape sequence"), so
 * this file stays ASCII.
 */
import { AGENT_CONVENTION_PLACEHOLDER, type AgentSpec } from './spec.ts'
import { AGENT_CONVENTION_TEXT } from './convention-text.ts'

export { AGENT_CONVENTION_TEXT }

/**
 * Bring one agent prompt under the convention: replace the placeholder with
 * the convention text, or append the text when the prompt has none. Applying
 * it to an already compliant prompt returns that prompt unchanged.
 * @param prompt - the agent's role prompt.
 * @returns the prompt carrying the convention exactly once.
 */
export function applyAgentConvention(prompt: string): string {
  if (prompt.includes(AGENT_CONVENTION_TEXT)) return stripAgentConventionPlaceholders(prompt)
  if (prompt.includes(AGENT_CONVENTION_PLACEHOLDER)) {
    return prompt.split(AGENT_CONVENTION_PLACEHOLDER).join(AGENT_CONVENTION_TEXT)
  }
  return `${prompt}\n\n${AGENT_CONVENTION_TEXT}`
}

/**
 * Remove the placeholders from an agent prompt for activation paths that do
 * not run the convention, collapsing the blank lines they leave behind.
 * @param prompt - the agent's role prompt.
 * @returns the prompt without placeholders; the same string when it has none.
 */
export function stripAgentConventionPlaceholders(prompt: string): string {
  if (!prompt.includes(AGENT_CONVENTION_PLACEHOLDER)) return prompt
  return prompt.split(AGENT_CONVENTION_PLACEHOLDER).join('').replace(/\n{3,}/g, '\n\n').trimEnd()
}

/**
 * The spec a workflow activates: the same definition with its prompt under
 * the convention, leaving the registry's own object untouched.
 * @param spec - the resolved agent definition.
 * @returns the spec to activate; the input itself when its prompt already complies.
 */
export function withAgentConvention<T extends AgentSpec>(spec: T): T {
  const prompt = applyAgentConvention(spec.prompt)
  return prompt === spec.prompt ? spec : { ...spec, prompt }
}
