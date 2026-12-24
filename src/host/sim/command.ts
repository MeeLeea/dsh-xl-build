/** `/sim` grammar shared by the command palette and the project-centric Remote. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { SimProjectSettings, SimTool } from '../events.ts'
import type { SimulationService } from './service.ts'

export const SIM_COMMAND_NAME = 'sim'
export const SIM_USAGE = 'usage: /sim import <dir> | run <projectId> [--name <task>] [--top <module>] [--duration-ns <n>] [--tool verilog|cpp|systemc] [files...] '
  + '| remove <projectId> | rerun <jobId> | cancel <jobId> | top <projectId> [module] | include|exclude <projectId> <files...> '
  + '| newfile <projectId> <path> | check <projectId> <path> | wave <jobId> | prune'

export type SimulationCommand =
  | { readonly kind: 'import', readonly rootPath: string }
  | { readonly kind: 'remove', readonly projectId: string }
  | { readonly kind: 'run', readonly projectId: string, readonly settings: SimProjectSettings, readonly tool?: SimTool, readonly name?: string }
  | { readonly kind: 'rerun' | 'cancel', readonly jobId: string }
  | { readonly kind: 'wave', readonly jobId: string, readonly path?: string }
  | { readonly kind: 'top', readonly projectId: string, readonly top?: string }
  | { readonly kind: 'included', readonly projectId: string, readonly paths: readonly string[], readonly included: boolean }
  | { readonly kind: 'newfile' | 'check', readonly projectId: string, readonly path: string }
  | { readonly kind: 'prune' }
  | { readonly kind: 'help' }
  | { readonly kind: 'usage', readonly reason: string }

/** Same quoted-token rules as `/workflow`, kept local so its grammar remains independent. */
export function tokenizeSimulationCommand(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | '\'' | undefined
  let started = false
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      else if (quote === '"' && character === '\\' && (input[index + 1] === '"' || input[index + 1] === '\\')) {
        current += input[index + 1]
        index += 1
      }
      else current += character
    } else if (character === '"' || character === '\'') {
      quote = character
      started = true
    } else if (/\s/.test(character)) {
      if (started) tokens.push(current)
      current = ''
      started = false
    } else {
      current += character
      started = true
    }
  }
  if (started) tokens.push(current)
  return tokens
}

function one(kind: 'rerun' | 'cancel' | 'wave', tokens: readonly string[]): SimulationCommand {
  const [jobId, ...extra] = tokens
  return jobId === undefined || extra.length > 0 ? { kind: 'usage', reason: `${kind} expects exactly one job id` } : { kind, jobId }
}

function parseRun(tokens: readonly string[]): SimulationCommand {
  const [projectId, ...rest] = tokens
  if (projectId === undefined) return { kind: 'usage', reason: 'run requires a project id' }
  const settings: { top?: string, files?: string[], durationNs?: number } = {}
  const files: string[] = []
  let tool: SimTool | undefined
  let name: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--name') {
      const value = rest[index + 1]?.trim()
      if (value === undefined || value.length === 0) return { kind: 'usage', reason: '--name requires a non-empty task name' }
      name = value
      index += 1
    } else if (token === '--top') {
      const top = rest[index + 1]
      if (top === undefined) return { kind: 'usage', reason: '--top requires a module name' }
      settings.top = top
      index += 1
    } else if (token === '--duration-ns') {
      const value = Number(rest[index + 1])
      if (!Number.isSafeInteger(value) || value <= 0) return { kind: 'usage', reason: '--duration-ns requires a positive integer' }
      settings.durationNs = value
      index += 1
    } else if (token === '--tool') {
      const value = rest[index + 1]
      if (value !== 'verilog' && value !== 'cpp' && value !== 'systemc') return { kind: 'usage', reason: '--tool expects verilog, cpp, or systemc' }
      tool = value
      index += 1
    } else if (token.startsWith('--')) {
      return { kind: 'usage', reason: `unknown run option ${token}` }
    } else {
      if (files.length === 0 && tool === undefined && (token === 'verilog' || token === 'cpp' || token === 'systemc')) {
        tool = token
        continue
      }
      files.push(token)
    }
  }
  if (files.length > 0) settings.files = files
  return { kind: 'run', projectId, settings, ...tool !== undefined ? { tool } : {}, ...name !== undefined ? { name } : {} }
}

/** Parse without touching the filesystem or a Host service. */
export function parseSimulationCommand(rawInput: string): SimulationCommand {
  const [subcommand, ...tokens] = tokenizeSimulationCommand(rawInput)
  switch (subcommand) {
    case undefined:
    case 'help':
    case '--help':
      return { kind: 'help' }
    case 'import': {
      const [rootPath, ...extra] = tokens
      return rootPath === undefined || extra.length > 0 ? { kind: 'usage', reason: 'import expects exactly one directory' } : { kind: 'import', rootPath }
    }
    case 'remove': {
      const [projectId, ...extra] = tokens
      return projectId === undefined || extra.length > 0 ? { kind: 'usage', reason: 'remove expects exactly one project id' } : { kind: 'remove', projectId }
    }
    case 'run': return parseRun(tokens)
    case 'rerun': return one('rerun', tokens)
    case 'cancel': return one('cancel', tokens)
    case 'wave': {
      const [jobId, path, ...extra] = tokens
      return jobId === undefined || extra.length > 0
        ? { kind: 'usage', reason: 'wave expects a job id and optional job-relative waveform path' }
        : { kind: 'wave', jobId, ...path !== undefined ? { path } : {} }
    }
    case 'top': {
      const [projectId, top, ...extra] = tokens
      return projectId === undefined || extra.length > 0 ? { kind: 'usage', reason: 'top expects a project id and optional module' } : { kind: 'top', projectId, ...top !== undefined ? { top } : {} }
    }
    case 'include':
    case 'exclude': {
      const [projectId, ...paths] = tokens
      return projectId === undefined || paths.length === 0
        ? { kind: 'usage', reason: `${subcommand} expects a project id and at least one manifest path` }
        : { kind: 'included', projectId, paths, included: subcommand === 'include' }
    }
    case 'newfile':
    case 'check': {
      const [projectId, path, ...extra] = tokens
      return projectId === undefined || path === undefined || extra.length > 0
        ? { kind: 'usage', reason: `${subcommand} expects a project id and one path` }
        : { kind: subcommand, projectId, path }
    }
    case 'prune': return tokens.length === 0 ? { kind: 'prune' } : { kind: 'usage', reason: 'prune takes no arguments' }
    default: return { kind: 'usage', reason: `unknown subcommand "${subcommand}"` }
  }
}

function failure(error: unknown): CommandResult {
  return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
}

/** Execute one parsed command; all expected Host/filesystem errors become text. */
export async function runSimulationCommand(rawInput: string, service: SimulationService, _agent?: Agent): Promise<CommandResult> {
  const command = parseSimulationCommand(rawInput)
  if (command.kind === 'help') return { kind: 'success', text: SIM_USAGE }
  if (command.kind === 'usage') return { kind: 'error', text: `${command.reason}\n${SIM_USAGE}` }
  try {
    switch (command.kind) {
      case 'import': {
        const project = await service.importProject(command.rootPath)
        return { kind: 'success', text: `imported ${project.projectId}: ${project.rootPath} (${project.manifest.entries.length} files)` }
      }
      case 'remove': {
        await service.removeProject(command.projectId)
        return { kind: 'success', text: `removed ${command.projectId} from the project list; source files were not deleted` }
      }
      case 'run': {
        const result = await service.run(command.projectId, command.settings, command.tool, command.name)
        return { kind: 'success', text: `started simulation job ${result.jobId}; status and logs will update in the simulation panel` }
      }
      case 'rerun': {
        const result = await service.rerun(command.jobId)
        return { kind: 'success', text: `rerun started as new simulation job ${result.jobId}` }
      }
      case 'cancel': {
        const result = service.cancel(command.jobId)
        return { kind: 'success', text: `cancel requested for simulation job ${result.jobId}` }
      }
      case 'top': {
        await service.top(command.projectId, command.top)
        return { kind: 'success', text: command.top === undefined ? `cleared top for ${command.projectId}` : `set top for ${command.projectId} to ${command.top}` }
      }
      case 'included': {
        await service.included(command.projectId, command.paths, command.included)
        return { kind: 'success', text: `${command.included ? 'included' : 'excluded'} ${command.paths.length} file(s) in ${command.projectId}` }
      }
      case 'newfile': {
        const result = await service.newFile(command.projectId, command.path)
        return { kind: 'success', text: `created ${result.absolutePath}` }
      }
      case 'check': {
        const result = await service.check(command.projectId, command.path)
        return { kind: 'success', text: `started check for ${result.path}; the source console will show its log and diagnostics will also update in the simulation panel` }
      }
      case 'wave': {
        const result = await service.wave(command.jobId, command.path)
        return { kind: 'success', text: `launched GTKWave for ${result.jobId}: ${result.path}` }
      }
      case 'prune': {
        const removed = await service.prune()
        return { kind: 'success', text: removed.length === 0 ? 'no settled simulation jobs needed pruning' : `pruned simulation jobs: ${removed.join(', ')}` }
      }
    }
  } catch (error) {
    return failure(error)
  }
}

export function createSimulationCommand(service: SimulationService): CommandDefinition {
  return {
    name: SIM_COMMAND_NAME,
    description: 'Import, run, check, cancel, rerun, or view waveforms for workspace simulation projects.',
    input: { hint: 'import | remove | run | rerun | cancel | top | include | exclude | newfile | check | wave | prune | --help' },
    handler: invocation => runSimulationCommand(invocation.rawInput, service, invocation.agent),
  }
}
