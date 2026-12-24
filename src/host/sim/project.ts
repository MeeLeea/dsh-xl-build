/**
 * Session-local simulation project manifests.
 *
 * The manifest file is the source of truth. The service may cache its parsed
 * value for command dispatch, but every mutation persists and emits the same
 * complete snapshot so a fresh session can reconstruct the project tree.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  SimProjectSchema,
  SimProjectSettingsSchema,
  type SimProject,
  type SimProjectEntry,
  type SimEntryKind,
  type SimProjectSettings,
} from '../events.ts'
import { isPathInside } from '../paths.ts'

const SOURCE_EXTENSIONS = new Set(['.v', '.sv', '.vh', '.cpp', '.h'])
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'build', 'dist'])

/** Canonical project-relative path, including Windows case-folding for stable keys. */
export function simEntryKey(rootPath: string, absolutePath: string): string {
  const key = relative(rootPath, absolutePath).split(sep).join('/')
  return process.platform === 'win32' ? key.toLowerCase() : key
}

/** Project-relative display/tool path, retaining the filesystem's original filename case. */
export function simDisplayPath(rootPath: string, absolutePath: string): string {
  return relative(rootPath, absolutePath).split(sep).join('/')
}

/** Validate a user-supplied project id without treating it as a path fragment. */
function assertProjectId(projectId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/.test(projectId)) {
    throw new Error(`invalid simulation project id "${projectId}"; use the id shown by /sim import`)
  }
}

/** Generate a filesystem-safe, globally unique project id. */
export function newSimulationId(prefix: 'project' | 'job'): string {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

/** Classify one source file; SystemC detection is performed by the scanner. */
function entryKind(path: string, systemc: boolean): SimEntryKind {
  const extension = extname(path).toLowerCase()
  if (extension === '.cpp') return systemc ? 'systemc' : 'cpp'
  if (extension === '.h' || extension === '.vh') return 'header'
  return 'verilog'
}

/** Derive a legal Verilog module identifier from a new source filename. */
function verilogModuleName(requestedPath: string): string {
  const stem = basename(requestedPath, extname(requestedPath)).replaceAll(/[^a-zA-Z0-9_$]/g, '_')
  return /^[a-zA-Z_]/.test(stem) ? stem : `_${stem}`
}

/** Whether a C++ source carries a SystemC marker (bounded to avoid huge generated files). */
async function isSystemcSource(path: string): Promise<boolean> {
  const text = await readFile(path, 'utf8')
  return /#\s*include\s*[<"]systemc|\bsc_module\b|\bsc_main\b/.test(text.slice(0, 262_144))
}

/** Atomic JSON replacement, including Windows' rename-over-existing behavior. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(path, { force: true })
    try {
      await rename(temporary, path)
    } catch (replacementError) {
      await rm(temporary, { force: true })
      throw replacementError
    }
    if (error instanceof Error && error.message === '') throw error
  }
}

export interface SimulationProjectStoreOptions {
  readonly simDir: string
  readonly maxFiles?: number
  readonly warn?: (message: string) => void
}

/** Filesystem-backed project operations used by `/sim` and the projection records. */
export class SimulationProjectStore {
  readonly projectsDir: string
  private readonly maxFiles: number
  private readonly warn: (message: string) => void
  private readonly mutationQueues = new Map<string, Promise<void>>()

  constructor(private readonly options: SimulationProjectStoreOptions) {
    this.projectsDir = join(options.simDir, 'projects')
    this.maxFiles = options.maxFiles ?? 2_000
    this.warn = options.warn ?? (() => {})
  }

  path(projectId: string): string {
    assertProjectId(projectId)
    return join(this.projectsDir, `${projectId}.json`)
  }

  async list(): Promise<SimProject[]> {
    let names: string[]
    try {
      names = await readdir(this.projectsDir)
    } catch {
      return []
    }
    const projects: SimProject[] = []
    for (const name of names.filter(candidate => candidate.endsWith('.json')).sort()) {
      try {
        projects.push(await this.load(name.slice(0, -'.json'.length)))
      } catch (error) {
        this.warn(`xl-build simulation: ignored invalid project ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return projects.sort((left, right) => left.updatedAt - right.updatedAt)
  }

  async load(projectId: string): Promise<SimProject> {
    const path = this.path(projectId)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      throw new Error(`simulation project "${projectId}" was not found at ${path}; run /sim import <dir> first`, { cause: error })
    }
    const parsed = SimProjectSchema.safeParse(JSON.parse(text))
    if (!parsed.success) throw new Error(`simulation project manifest ${path} is invalid: ${parsed.error.message}`)
    return parsed.data
  }

  async save(project: SimProject): Promise<SimProject> {
    const parsed = SimProjectSchema.parse(project)
    await writeJson(this.path(parsed.projectId), parsed)
    return parsed
  }

  /** Serialize manifest transactions per project, without blocking other projects. */
  private async serialize<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueues.get(projectId) ?? Promise.resolve()
    const result = previous.catch(() => {}).then(operation)
    const tail = result.then(() => {}, () => {})
    this.mutationQueues.set(projectId, tail)
    try {
      return await result
    } finally {
      if (this.mutationQueues.get(projectId) === tail) this.mutationQueues.delete(projectId)
    }
  }

  /** Import or refresh one project root without writing into that root. */
  async import(rootPath: string, projectId = newSimulationId('project')): Promise<SimProject> {
    const root = resolve(rootPath)
    const info = await stat(root).catch(() => undefined)
    if (info?.isDirectory() !== true) throw new Error(`simulation project directory does not exist: ${root}`)
    const entries: SimProjectEntry[] = []
    let truncated = false
    const scan = async (directory: string): Promise<void> => {
      if (truncated) return
      const children = await readdir(directory, { withFileTypes: true })
      children.sort((left, right) => left.name.localeCompare(right.name))
      for (const child of children) {
        if (truncated) return
        const absolutePath = join(directory, child.name)
        if (child.isSymbolicLink()) continue
        if (child.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(child.name) && !isPathInside(this.options.simDir, absolutePath)) await scan(absolutePath)
          continue
        }
        if (!child.isFile()) continue
        if (child.name === 'CMakeLists.txt') {
          entries.push({ path: simEntryKey(root, absolutePath), displayPath: simDisplayPath(root, absolutePath), absolutePath, kind: 'cmake', included: false })
        } else if (SOURCE_EXTENSIONS.has(extname(child.name).toLowerCase())) {
          const systemc = extname(child.name).toLowerCase() === '.cpp' && await isSystemcSource(absolutePath)
          entries.push({ path: simEntryKey(root, absolutePath), displayPath: simDisplayPath(root, absolutePath), absolutePath, kind: entryKind(child.name, systemc), included: true })
        } else {
          continue
        }
        if (entries.length >= this.maxFiles) {
          truncated = true
          this.warn(`xl-build simulation: project ${root} exceeded ${this.maxFiles} files; later files were not imported`)
        }
      }
    }
    await scan(root)
    if (entries.length === 0) throw new Error(`no simulation sources found under ${root}; expected .v, .sv, .vh, .cpp, .h, or CMakeLists.txt`)
    return this.save({ projectId, rootPath: root, manifest: { entries, settings: {} }, updatedAt: Date.now() })
  }

  /** Remove only the project manifest; imported source files stay untouched. */
  async remove(projectId: string): Promise<void> {
    await this.serialize(projectId, async () => {
      await this.load(projectId)
      await rm(this.path(projectId))
    })
  }

  async update(projectId: string, update: (project: SimProject) => SimProject): Promise<SimProject> {
    return this.serialize(projectId, async () => {
      const current = await this.load(projectId)
      return this.save({ ...update(current), projectId: current.projectId, rootPath: current.rootPath, updatedAt: Date.now() })
    })
  }

  async settings(projectId: string, patch: SimProjectSettings): Promise<SimProject> {
    return this.update(projectId, project => ({
      ...project,
      manifest: {
        ...project.manifest,
        settings: SimProjectSettingsSchema.parse({ ...project.manifest.settings, ...patch }),
      },
    }))
  }

  async top(projectId: string, top: string | undefined): Promise<SimProject> {
    return this.update(projectId, project => {
      const settings = { ...project.manifest.settings }
      if (top === undefined || top === '') delete settings.top
      else settings.top = top
      return { ...project, manifest: { ...project.manifest, settings } }
    })
  }

  async included(projectId: string, paths: readonly string[], included: boolean): Promise<SimProject> {
    return this.update(projectId, project => {
      const selected = new Set(paths.map(path => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path.replaceAll('\\', '/')))
      const entries = project.manifest.entries.map(entry => selected.has(entry.path) ? { ...entry, included } : entry)
      const found = entries.filter(entry => selected.has(entry.path)).length
      if (found !== selected.size) throw new Error(`one or more files are not in project ${projectId}; use manifest entry paths such as ${project.manifest.entries[0]?.path ?? 'src/top.v'}`)
      const settings = { ...project.manifest.settings }
      delete settings.files
      return { ...project, manifest: { entries, settings } }
    })
  }

  /** Create one new source file, refusing every overwrite and traversal spelling. */
  async newFile(projectId: string, requestedPath: string, content?: string): Promise<{ project: SimProject, absolutePath: string }> {
    const project = await this.load(projectId)
    if (isAbsolute(requestedPath) || requestedPath.split(/[\\/]/).some(segment => segment === '..' || segment === '')) {
      throw new Error(`newfile requires a project-relative file path without "..": ${requestedPath}`)
    }
    const extension = extname(requestedPath).toLowerCase()
    if (!['.v', '.sv', '.cpp'].includes(extension)) throw new Error('newfile supports only .v, .sv, or .cpp')
    const absolutePath = resolve(project.rootPath, ...requestedPath.split(/[\\/]/))
    if (!isPathInside(project.rootPath, absolutePath) || absolutePath === project.rootPath) throw new Error(`newfile escapes project root: ${requestedPath}`)
    const parent = join(absolutePath, '..')
    const canonicalRoot = await realpath(project.rootPath)
    let current = project.rootPath
    // A recursive mkdir can traverse an existing symlink and create deeper
    // directories outside the project before realpath() gets a chance to reject
    // them. Create/check one level at a time so no write happens below an
    // already escaping parent.
    for (const segment of relative(project.rootPath, parent).split(sep).filter(Boolean)) {
      current = join(current, segment)
      try {
        await mkdir(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const canonicalCurrent = await realpath(current)
      if (!isPathInside(canonicalRoot, canonicalCurrent)) {
        throw new Error(`newfile escapes project root through a symbolic link: ${requestedPath}`)
      }
    }
    let handle
    try {
      handle = await open(absolutePath, 'wx')
      const initial = content ?? (extension === '.cpp' ? '' : `module ${verilogModuleName(requestedPath)};\nendmodule\n`)
      await handle.writeFile(initial, 'utf8')
    } catch (error) {
      throw new Error(`cannot create ${absolutePath}; the file must not already exist`, { cause: error })
    } finally {
      await handle?.close()
    }
    const updated = await this.update(projectId, current => ({
      ...current,
      manifest: {
        ...current.manifest,
        entries: [...current.manifest.entries, {
          path: simEntryKey(current.rootPath, absolutePath), displayPath: simDisplayPath(current.rootPath, absolutePath),
          absolutePath, kind: extension === '.cpp' ? 'cpp' : 'verilog', included: true,
        }],
        settings: { ...current.manifest.settings, files: undefined },
      },
    }))
    return { project: updated, absolutePath }
  }
}
