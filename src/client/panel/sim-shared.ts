/** Client-only helpers for simulation commands and the project snapshot. */
import type { XlBuildSimProjectView, XlBuildSimView } from '../wire.ts'

/** Quote one argument with the tokenizer's single/double-quote convention. */
export function quoteSimArgument(value: string): string {
  if (value.length > 0 && !/[\s'"]/.test(value)) return value
  if (value.includes("'")) return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  return `'${value}'`
}

/** Build one Remote action; the simulation namespace replaces the `/sim` prefix. */
export function simCommand(action: string, args: readonly string[] = []): string {
  return [action, ...args.map(quoteSimArgument)].join(' ')
}

/** One manifest row, after the caller selected its project. */
export type SimProjectEntry = XlBuildSimProjectView['manifest']['entries'][number]

/** Keep an explicit project selection across chat changes; fall back to the first project. */
export function simProjectFor(view: XlBuildSimView | undefined, projectId: string | undefined): XlBuildSimProjectView | undefined {
  const projects = view?.projects ?? []
  const explicit = projects.find((project) => project.projectId === projectId)
  if (explicit !== undefined) return explicit
  return projects[0]
}

/** Relative display name of a manifest row, with the required inline top mark. */
export function simEntryName(project: XlBuildSimProjectView, entry: SimProjectEntry): string {
  const name = entry.path.slice(entry.path.lastIndexOf('/') + 1)
  return project.manifest.settings.top === simTopForEntry(entry) ? `▲ ${name}` : name
}

/** Current phase label regardless of whether the Host emitted a string or phase object. */
export function simPhaseName(job: { readonly phase?: string | { readonly phase: string } | undefined }): string | undefined {
  return typeof job.phase === 'string' ? job.phase : job.phase?.phase
}

/** `/sim top` takes a module name, while include/exclude/check take manifest paths. */
export function simTopForEntry(entry: SimProjectEntry | string): string {
  const path = typeof entry === 'string' ? entry : (entry.displayPath ?? entry.path)
  const name = path.split(/[\\/]/).pop() ?? path
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}
