/**
 * The agent/workflow catalog published into each Session as a durable record.
 *
 * The client `@` source and the run board both read candidates from the
* `xlBuild` projection, and a projection can only fold logged events — so the
* host writes one `catalog` record per Session whenever the catalog differs
* from what that Session already carries. Agents appear with id, name,
* description, and the full prompt so the catalog page can display the
* definition; the `@` source reads only id, name, and description. Workflows
* carry the
* deterministic Mermaid projection of the current document so the client can
* export it without regenerating anything.
 *
 * A Session gets its first record when it enters the store (see
 * {@link createCatalogSeeder}), so a brand-new conversation lists its agents
 * before the first model step.
*/
import type { CatalogPayload, CatalogWorkflow } from './events.ts'
import type { AgentRegistry } from './agents/registry.ts'
import { loadMergedWorkflowCatalog, workflowDirectorySignature } from './workflow/builtins.ts'
import type { BuiltInWorkflowCatalog } from './workflow/builtins.ts'
import { toMermaid } from './workflow/mermaid.ts'

/** The live registry and the watched workflow directories a catalog is derived from. */
export interface CatalogSourceDeps {
  /** Live agent registry supplying the agent entries. */
  readonly registry: Pick<AgentRegistry, 'listAgents'>
  /** Absolute directory holding the user's workflow files. */
  readonly workflowsDir: string
  /** Live shipped workflow catalog, when the package ships one. */
  readonly builtInWorkflows?: Pick<BuiltInWorkflowCatalog, 'current' | 'signature' | 'refresh'>
  /** Shipped workflow directory without a live source; used by tests and bare hosts. */
  readonly builtInWorkflowsDir?: string
}

/** Build the catalog from the live registry and the merged workflow directories. */
export function buildCatalog(
  registry: Pick<AgentRegistry, 'listAgents'>,
  workflowsDir: string,
  builtInWorkflows?: string | Pick<BuiltInWorkflowCatalog, 'current'>,
): CatalogPayload {
  const workflows: CatalogWorkflow[] = loadMergedWorkflowCatalog(workflowsDir, builtInWorkflows)
    .entries
    .flatMap((entry) => entry.status === 'valid'
      ? [{
        id: entry.document.id,
        name: entry.document.name,
        ...entry.document.description !== undefined ? { description: entry.document.description } : {},
        mermaid: toMermaid(entry.document),
        nodes: entry.document.nodes.map((node) => ({
          id: node.id,
          kind: node.kind,
          ...node.kind === 'loop' ? { body: node.body } : {},
          ...node.kind === 'agent' ? { agent: node.agent } : {},
        })),
        edges: entry.document.edges.map((edge) => ({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
        })),
      }]
      : [])
  return {
    version: 1,
    agents: registry.listAgents().flatMap((entry) => entry.status === 'valid'
      ? [{
        id: entry.spec.id,
        name: entry.spec.name,
        description: entry.spec.description,
        prompt: entry.spec.prompt,
        file: entry.file,
        origin: entry.origin,
      }]
      : []),
    workflows,
  }
}

/**
 * Fingerprint one catalog for change detection.
 * @param catalog - the catalog to fingerprint.
 * @returns a stable string that changes only when the catalog content changes.
 */
export function catalogFingerprint(catalog: CatalogPayload): string {
  return JSON.stringify(catalog)
}

/**
 * Cheap source signature of the agent registry, the watched user workflow
 * directory, and the shipped workflow snapshot. It is computed before any file
 * is read, parsed, validated, or rendered, so the per-step guard costs one
 * directory scan. The shipped side uses the source's snapshot signature so a
 * rejected rescan leaves the fingerprint unchanged.
 * @param deps - the live agent registry and the watched workflow directories.
 * @returns a stable string that changes when the sources change.
 */
export function catalogSourceFingerprint(deps: CatalogSourceDeps): string {
  const agents = deps.registry.listAgents().map((entry) => entry.status === 'valid'
    ? [entry.status, entry.file, entry.spec.id, entry.spec.name, entry.spec.description, entry.spec.prompt]
    : [entry.status, entry.file, entry.error])
  const workflows = workflowDirectorySignature(deps.workflowsDir)
  const builtInWorkflows = deps.builtInWorkflows !== undefined
    ? deps.builtInWorkflows.signature()
    : deps.builtInWorkflowsDir !== undefined
      ? workflowDirectorySignature(deps.builtInWorkflowsDir)
      : undefined
  return JSON.stringify({
    agents,
    workflows,
    ...(builtInWorkflows !== undefined ? { builtInWorkflows } : {}),
  })
}

/** Writes the catalog into a Session exactly when it changed. */
export interface CatalogPublisher {
  /**
   * Publish the current catalog for one Session when it differs from the last
   * catalog written for that Session.
   * @param sessionKey - stable identity of the Session.
   * @param append - durable write performed by the composition root.
   */
  ensure(sessionKey: object, append: (catalog: CatalogPayload) => void): void
}

/**
 * Create the per-Session catalog publisher.
 * @param deps - the live agent registry, the watched workflow directory, and
 *   the optional shipped workflow catalog appended under it.
 * @returns the publisher used at step start.
 */
export function createCatalogPublisher(deps: CatalogSourceDeps): CatalogPublisher {
  const published = new WeakMap<object, { source: string, content: string }>()
  return {
    ensure: (sessionKey, append) => {
      // Refresh the shipped snapshot before fingerprinting so a valid edit is
      // published on this ensure and a rejected rescan keeps the old content.
      deps.builtInWorkflows?.refresh()
      const source = catalogSourceFingerprint(deps)
      const previous = published.get(sessionKey)
      if (previous !== undefined && previous.source === source) return
      const catalog = buildCatalog(
        deps.registry,
        deps.workflowsDir,
        deps.builtInWorkflows !== undefined ? deps.builtInWorkflows : deps.builtInWorkflowsDir,
      )
      const content = catalogFingerprint(catalog)
      published.set(sessionKey, { source, content })
      // An unchanged content fingerprint (e.g. a touch) still refreshes the
      // source, but publishing the same catalog again would be a no-op record.
      if (previous !== undefined && previous.content === content) return
      append(catalog)
    },
  }
}

/** Session-store access the creation seeder needs from the composition root. */
export interface CatalogSeedSessions<S extends object> {
  /** The live Session for an id, or undefined once that Session left the store. */
  get(sessionId: string): S | undefined
  /** Make the records appended to a Session durable. */
  flush(session: S): Promise<unknown>
}

/** What the creation seeder needs from the composition root. */
export interface CatalogSeederDeps<S extends object> {
  /** The publisher the step-start and run-start seeds also go through. */
  readonly publisher: Pick<CatalogPublisher, 'ensure'>
  /** The host Session store. */
  readonly sessions: CatalogSeedSessions<S>
  /** Durable write of one catalog record. */
  readonly append: (session: S, catalog: CatalogPayload) => void
  /** Whether the Session's log already carries a catalog, as a fork or a reopened Session does. */
  readonly carried: (session: S) => boolean
  /** Stable identity used in the failure report. */
  readonly sessionId: (session: S) => string
  /** Report one failed seed. */
  readonly warn: (message: string) => void
}

/**
 * Create the `session/created` listener that gives every Session entering
 * the store without a catalog its first `catalog` record. Without it the
 * composer's `@` popup and the run board stay empty in a brand-new
 * conversation until its first model step.
 *
 * The creation announcement rejects appends until every synchronous
 * listener has returned, so the seed waits one microtask. The record then
 * goes through the same publisher as the step-start seed, which therefore
 * cannot append a duplicate for that Session.
 * @param deps - the publisher, the store, the durable write, and the failure sink.
 * @returns the listener for `session/created`; it never rejects.
 */
export function createCatalogSeeder<S extends object>(deps: CatalogSeederDeps<S>): (session: S) => Promise<void> {
  return async (session) => {
    await Promise.resolve()
    try {
      if (deps.carried(session)) return
      // A Session detached right after its announcement cannot take a record.
      if (deps.sessions.get(deps.sessionId(session)) !== session) return
      deps.publisher.ensure(session, (catalog) => { deps.append(session, catalog) })
      await deps.sessions.flush(session)
    } catch (error) {
      deps.warn(`xl-build: session ${deps.sessionId(session)} catalog seed failed: ${String(error)}`)
    }
  }
}
