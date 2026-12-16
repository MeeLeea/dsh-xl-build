/**
 * Graph-level workflow validation (V5-V22): reachability, cycles, loop
 * closure, references, scale caps, failure edges, the tool allowlist, and the
 * artifact handoff rules. The id and edge-shape rules (V1-V4) live in
 * `validate.ts`, which calls this module.
 *
 * V8 and V15 are read together: V8 proves the graph minus loop-back edges is
 * acyclic, V15 proves each loop body is a self-contained subgraph.
 */
import { artifactGlob, type AgentContext, type WorkflowDocument, type WorkflowEdge, type WorkflowNode } from './domain.ts'
import { templateRefs } from './template.ts'
import type { ValidationIssue } from './validate.ts'

/** Resolves a workflow id for subworkflow reference checks. */
export interface WorkflowCatalog {
  get(id: string): WorkflowDocument | undefined
}

/** Inputs the cross-document rules need. */
export interface ValidateOptions {
  /** Catalog of loadable workflows; required when the document has subworkflow nodes. */
  readonly catalog?: WorkflowCatalog
  /**
   * Host tool names a `tool` node may call. Omitted skips the V18 allowlist
   * rule, which callers outside a configured host (tests, offline tools) do.
   */
  readonly allowedTools?: readonly string[]
  /**
   * Artifact handoff mode. `off` (the default when absent) skips V19; any
   * other value requires every out-edge `agent` to declare artifacts or opt
   * out with `allowUndeclaredArtifacts`.
   */
  readonly artifactHandoff?: 'off' | 'reference' | 'copy'
}

/** Scale caps from the validation table (V14). */
const MAX_NODES = 200
const MAX_EDGES = 800
const MAX_FAN_OUT = 32

/** Append one value to a map-of-arrays. */
function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else list.push(value)
}

/** Ids reachable from `start` over the accepted edges. */
function reachableFrom(start: string, edges: readonly WorkflowEdge[], accept: (edge: WorkflowEdge) => boolean): Set<string> {
  const seen = new Set<string>([start])
  const queue = [start]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) continue
    for (const edge of edges) {
      if (edge.from !== current || !accept(edge) || seen.has(edge.to)) continue
      seen.add(edge.to)
      queue.push(edge.to)
    }
  }
  return seen
}

/** Ids that can reach `target` over non-loop-back edges, excluding `target` itself. */
function ancestorsOf(target: string, edges: readonly WorkflowEdge[]): Set<string> {
  const ancestors = new Set<string>()
  const seen = new Set<string>([target])
  const queue = [target]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) continue
    for (const edge of edges) {
      if (edge.kind === 'loop-back' || edge.to !== current || seen.has(edge.from)) continue
      seen.add(edge.from)
      ancestors.add(edge.from)
      queue.push(edge.from)
    }
  }
  return ancestors
}

/** Whether an artifact glob can resolve outside the origin directory. */
function escapesOrigin(glob: string): boolean {
  const normalized = glob.replaceAll('\\', '/')
  if (normalized.startsWith('/')) return true
  if (/^[A-Za-z]:/.test(normalized)) return true
  return normalized.split('/').some((segment) => segment === '..')
}

/** Every template string a document contains, with the node or edge that owns it. */
function templateStrings(document: WorkflowDocument): { text: string, nodeId?: string, edgeId?: string }[] {
  const found: { text: string, nodeId?: string, edgeId?: string }[] = []
  for (const node of document.nodes) {
    if (node.kind === 'agent') {
      found.push({ text: node.task, nodeId: node.id })
      if (node.summary !== undefined) found.push({ text: node.summary, nodeId: node.id })
    }
    if (node.kind === 'agent' || node.kind === 'script') {
      for (const decl of node.artifacts) {
        if (typeof decl === 'string') {
          found.push({ text: decl, nodeId: node.id })
          continue
        }
        found.push({ text: decl.glob, nodeId: node.id })
        if (decl.title !== undefined) found.push({ text: decl.title, nodeId: node.id })
        if (decl.summary !== undefined) found.push({ text: decl.summary, nodeId: node.id })
      }
    }
    if (node.kind === 'script') {
      for (const value of Object.values(node.env)) found.push({ text: value, nodeId: node.id })
    }
    if (node.kind === 'output') found.push({ text: node.value, nodeId: node.id })
    if (node.kind === 'tool') {
      for (const value of Object.values(node.args)) {
        if (typeof value === 'string') found.push({ text: value, nodeId: node.id })
      }
    }
    if (node.kind === 'subworkflow') {
      for (const value of Object.values(node.inputs)) found.push({ text: value, nodeId: node.id })
    }
    if (node.kind === 'ask') {
      for (const question of node.questions) found.push({ text: question.question, nodeId: node.id })
    }
  }
  for (const edge of document.edges) {
    if (edge.template !== undefined) found.push({ text: edge.template, edgeId: edge.id })
  }
  return found
}

/** Walk subworkflow references to find a cycle, when the catalog resolves them. */
function findReferenceCycle(document: WorkflowDocument, catalog: WorkflowCatalog | undefined): string[] | undefined {
  if (catalog === undefined) return undefined
  const path: string[] = []
  const onPath = new Set<string>()
  const done = new Set<string>()
  const visit = (current: WorkflowDocument): string[] | undefined => {
    if (onPath.has(current.id)) return [...path.slice(path.indexOf(current.id)), current.id]
    if (done.has(current.id)) return undefined
    onPath.add(current.id)
    path.push(current.id)
    for (const node of current.nodes) {
      if (node.kind !== 'subworkflow') continue
      const next = catalog.get(node.workflow)
      if (next === undefined) continue
      const cycle = visit(next)
      if (cycle !== undefined) return cycle
    }
    path.pop()
    onPath.delete(current.id)
    done.add(current.id)
    return undefined
  }
  return visit(document)
}

/**
 * Validate the graph-level rules of one parsed workflow document.
 * @param document - the document to check; V1-V4 are assumed already checked.
 * @param options - the catalog used by subworkflow rules and the host tool allowlist.
 * @returns every V5-V18 violation found.
 */
export function validateWorkflowGraph(document: WorkflowDocument, options: ValidateOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const nodesById = new Map(document.nodes.map((node) => [node.id, node]))
  const edgeIds = new Set(document.edges.map((edge) => edge.id))
  const outEdges = new Map<string, WorkflowEdge[]>()
  const inEdges = new Map<string, WorkflowEdge[]>()
  for (const edge of document.edges) {
    push(outEdges, edge.from, edge)
    push(inEdges, edge.to, edge)
  }
  const outOf = (id: string): readonly WorkflowEdge[] => outEdges.get(id) ?? []
  const inOf = (id: string): readonly WorkflowEdge[] => inEdges.get(id) ?? []
  const isLoopBack = (edge: WorkflowEdge): boolean => edge.kind === 'loop-back'
  const handoff = options.artifactHandoff ?? 'off'

  // V5: every node is reachable from the entry.
  if (nodesById.has(document.entry)) {
    const reachableIds = reachableFrom(document.entry, document.edges, () => true)
    for (const node of document.nodes) {
      if (!reachableIds.has(node.id)) {
        issues.push({ rule: 'V5', severity: 'error', message: `node "${node.id}" is not reachable from the entry`, nodeId: node.id })
      }
    }
  }

  // V6/V7: router and join edge kinds.
  for (const node of document.nodes) {
    if (node.kind === 'router') {
      const outgoing = outOf(node.id)
      for (const edge of outgoing) {
        if (edge.kind !== 'branch') {
          issues.push({ rule: 'V6', severity: 'error', message: `router "${node.id}" out-edge "${edge.id}" must be kind branch`, edgeId: edge.id })
        }
      }
      const elseEdges = outgoing.filter((edge) => edge.condition === undefined)
      if (elseEdges.length !== 1) {
        issues.push({ rule: 'V6', severity: 'error', message: `router "${node.id}" needs exactly one else branch, found ${elseEdges.length}`, nodeId: node.id })
      } else if (elseEdges[0]?.to !== node.else) {
        issues.push({ rule: 'V6', severity: 'error', message: `router "${node.id}" else target "${node.else}" has no matching edge`, nodeId: node.id })
      }
    }
    if (node.kind === 'join') {
      for (const edge of inOf(node.id)) {
        if (edge.kind !== 'fan-in') {
          issues.push({ rule: 'V7', severity: 'error', message: `join "${node.id}" in-edge "${edge.id}" must be kind fan-in`, edgeId: edge.id })
        }
      }
      for (const edge of outOf(node.id)) {
        if (edge.kind !== 'flow') {
          issues.push({ rule: 'V7', severity: 'error', message: `join "${node.id}" out-edge "${edge.id}" must be kind flow`, edgeId: edge.id })
        }
      }
    }
  }

  // V8: removing every loop-back edge leaves an acyclic graph (Kahn).
  const acyclicEdges = document.edges.filter((edge) => !isLoopBack(edge))
  const inDegree = new Map<string, number>(document.nodes.map((node) => [node.id, 0]))
  for (const edge of acyclicEdges) {
    if (nodesById.has(edge.to)) inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
  }
  const queue = [...inDegree].filter(([, degree]) => degree === 0).map(([id]) => id)
  let settled = 0
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) continue
    settled += 1
    for (const edge of acyclicEdges) {
      if (edge.from !== current || !nodesById.has(edge.to)) continue
      const degree = (inDegree.get(edge.to) ?? 0) - 1
      inDegree.set(edge.to, degree)
      if (degree === 0) queue.push(edge.to)
    }
  }
  if (settled !== document.nodes.length) {
    issues.push({ rule: 'V8', severity: 'error', message: 'the graph excluding loop-back edges contains a cycle' })
  }

  // V10/V9: loop bodies exist, are not the loop itself, and own their loop-back edges.
  const bodySets = new Map<string, Set<string>>()
  for (const node of document.nodes) {
    if (node.kind !== 'loop') continue
    if (!nodesById.has(node.body)) {
      issues.push({ rule: 'V10', severity: 'error', message: `loop "${node.id}" body "${node.body}" is not a node`, nodeId: node.id })
      continue
    }
    if (node.body === node.id) {
      issues.push({ rule: 'V10', severity: 'error', message: `loop "${node.id}" cannot contain itself`, nodeId: node.id })
      continue
    }
    // The body extends from `body` up to (not through) each round's end: a node
    // that loops back starts the next iteration, so its other edges are the
    // boundary-crossing candidates V15 rejects.
    const cycleEnds = new Set(document.edges
      .filter((edge) => isLoopBack(edge) && edge.to === node.id)
      .map((edge) => edge.from))
    bodySets.set(node.id, reachableFrom(
      node.body,
      document.edges,
      (edge) => !isLoopBack(edge) && !cycleEnds.has(edge.from),
    ))
  }
  for (const edge of document.edges) {
    if (!isLoopBack(edge)) continue
    const target = nodesById.get(edge.to)
    if (target?.kind !== 'loop') {
      issues.push({ rule: 'V9', severity: 'error', message: `loop-back edge "${edge.id}" must end at a loop node`, edgeId: edge.id })
      continue
    }
    const bodySet = bodySets.get(target.id)
    if (bodySet !== undefined && !bodySet.has(edge.from)) {
      issues.push({ rule: 'V9', severity: 'error', message: `loop-back edge "${edge.id}" starts outside loop "${target.id}" body`, edgeId: edge.id })
    }
  }

  // V15: a loop body is closed — only the loop node itself may cross the boundary.
  for (const [loopId, bodySet] of bodySets) {
    for (const edge of document.edges) {
      if (isLoopBack(edge) || edge.from === loopId) continue
      if (bodySet.has(edge.from) !== bodySet.has(edge.to)) {
        issues.push({ rule: 'V15', severity: 'error', message: `edge "${edge.id}" crosses the body boundary of loop "${loopId}"`, edgeId: edge.id })
      }
    }
  }

  // V11: subworkflow references resolve, and the reference graph is acyclic.
  for (const node of document.nodes) {
    if (node.kind !== 'subworkflow') continue
    if (options.catalog === undefined) {
      issues.push({ rule: 'V11', severity: 'error', message: `cannot verify subworkflow "${node.workflow}" without a workflow catalog`, nodeId: node.id })
      continue
    }
    if (options.catalog.get(node.workflow) === undefined) {
      issues.push({ rule: 'V11', severity: 'error', message: `subworkflow "${node.workflow}" does not exist`, nodeId: node.id })
    }
  }
  const cycle = findReferenceCycle(document, options.catalog)
  if (cycle !== undefined) {
    issues.push({ rule: 'V11', severity: 'error', message: `subworkflow reference cycle: ${cycle.join(' -> ')}` })
  }

  // V12: a json edge requires the upstream node to declare an output schema.
  for (const edge of document.edges) {
    if (edge.format !== 'json') continue
    const upstream = nodesById.get(edge.from)
    if (upstream?.kind !== 'agent' || upstream.outputSchema === undefined) {
      issues.push({ rule: 'V12', severity: 'error', message: `json edge "${edge.id}" requires an upstream output schema`, edgeId: edge.id })
    }
  }

  // V13: template references name existing inputs, nodes, and edges.
  const inputNames = new Set(document.nodes.flatMap((node) => (node.kind === 'input' ? node.params.map((param) => param.name) : [])))
  for (const entry of templateStrings(document)) {
    for (const ref of templateRefs(entry.text)) {
      const [root, name] = ref.split('.')
      if (root === 'memory') continue
      if (root === undefined || name === undefined || name === '') {
        issues.push({ rule: 'V13', severity: 'error', message: `unusable template reference "{{${ref}}}"`, ...entry })
        continue
      }
      const exists = root === 'input'
        ? inputNames.has(name)
        : root === 'nodes'
          ? nodesById.has(name)
          : root === 'edges'
            ? edgeIds.has(name)
            : root === 'artifacts'
              ? nodesById.has(name)
              : root === 'run'
                ? name === 'scratchDir'
                : false
      if (!exists) {
        issues.push({ rule: 'V13', severity: 'error', message: `template reference "{{${ref}}}" names no known ${root}`, ...entry })
      }
    }
  }

  // V14: scale caps.
  if (document.nodes.length > MAX_NODES) {
    issues.push({ rule: 'V14', severity: 'error', message: `${document.nodes.length} nodes exceeds the cap of ${MAX_NODES}` })
  }
  if (document.edges.length > MAX_EDGES) {
    issues.push({ rule: 'V14', severity: 'error', message: `${document.edges.length} edges exceeds the cap of ${MAX_EDGES}` })
  }
  for (const node of document.nodes) {
    const fanOut = outOf(node.id).length
    if (fanOut > MAX_FAN_OUT) {
      issues.push({ rule: 'V14', severity: 'error', message: `node "${node.id}" fans out to ${fanOut} nodes, over the cap of ${MAX_FAN_OUT}`, nodeId: node.id })
    }
  }

  // V16: context choices.
  const hasInputNode = document.nodes.some((node) => node.kind === 'input')
  for (const node of document.nodes) {
    if (node.kind !== 'agent') continue
    const context: AgentContext = node.context
    if (context !== 'none' && 'from' in context && context.from === 'run-input' && !hasInputNode) {
      issues.push({ rule: 'V16', severity: 'error', message: `node "${node.id}" reads the run input but the document has no input node`, nodeId: node.id })
    }
    if (node.self && context === 'none') {
      issues.push({ rule: 'V16', severity: 'error', message: `self node "${node.id}" must choose a non-none context`, nodeId: node.id })
    }
  }

  // V17: at most one failure edge, and it must not join or loop.
  const errorEdges = document.edges.filter((edge) => edge.kind === 'error')
  if (errorEdges.length > 1) {
    issues.push({ rule: 'V17', severity: 'error', message: `at most one error edge is allowed, found ${errorEdges.length}` })
  }
  for (const edge of errorEdges) {
    const target: WorkflowNode | undefined = nodesById.get(edge.to)
    if (target !== undefined && (target.kind === 'loop' || target.kind === 'join')) {
      issues.push({ rule: 'V17', severity: 'error', message: `error edge "${edge.id}" must not end at a ${target.kind} node`, edgeId: edge.id })
    }
  }

  // V18: a document may narrow the host tool allowlist, never widen it, and a
  // tool node may only call a tool the document itself lists.
  if (document.tools !== undefined) {
    if (options.allowedTools !== undefined) {
      for (const name of document.tools) {
        if (options.allowedTools.includes(name)) continue
        const allowed = options.allowedTools.length === 0
          ? 'allowedTools is empty'
          : `allowedTools: ${options.allowedTools.join(', ')}`
        issues.push({ rule: 'V18', severity: 'error', message: `document tool "${name}" is not allowed by the host (${allowed})` })
      }
    }
    for (const node of document.nodes) {
      if (node.kind !== 'tool' || document.tools.includes(node.tool)) continue
      issues.push({
        rule: 'V18',
        severity: 'error',
        message: `tool node "${node.id}" calls "${node.tool}", which the document's tools list does not include`,
        nodeId: node.id,
      })
    }
  }

  // V19: an out-edge agent must declare artifacts or opt out, when handoff is on.
  if (handoff !== 'off') {
    for (const node of document.nodes) {
      if (node.kind !== 'agent' || outOf(node.id).length === 0) continue
      if (node.artifacts.length > 0 || node.allowUndeclaredArtifacts) continue
      issues.push({
        rule: 'V19',
        severity: 'warning',
        message: `agent node "${node.id}" has out-edges but declares no artifacts; declare an artifact or set allowUndeclaredArtifacts`,
        nodeId: node.id,
      })
    }
  }

  // V20: an artifact index reference must name an ancestor agent or script node.
  const ancestorsCache = new Map<string, ReadonlySet<string>>()
  const ancestorsOfNode = (id: string): ReadonlySet<string> => {
    const cached = ancestorsCache.get(id)
    if (cached !== undefined) return cached
    const computed = ancestorsOf(id, document.edges)
    ancestorsCache.set(id, computed)
    return computed
  }
  for (const entry of templateStrings(document)) {
    const referencingNodeId = entry.nodeId
      ?? document.edges.find((edge) => edge.id === entry.edgeId)?.from
    if (referencingNodeId === undefined) continue
    for (const ref of templateRefs(entry.text)) {
      const [root, name] = ref.split('.')
      if (root !== 'artifacts' || name === undefined || name === '') continue
      const target = nodesById.get(name)
      if (target === undefined) continue // V13 owns unknown ids.
      const handoffCapable = target.kind === 'agent' || target.kind === 'script'
      if (handoffCapable && ancestorsOfNode(referencingNodeId).has(name)) continue
      issues.push({
        rule: 'V20',
        severity: 'error',
        message: `artifact reference "{{artifacts.${name}}}" must name an ancestor agent or script node`,
        ...entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {},
        ...entry.edgeId !== undefined ? { edgeId: entry.edgeId } : {},
      })
    }
  }

  // V21: a node's own artifact declarations must not reference its own index.
  for (const node of document.nodes) {
    if (node.kind !== 'agent' && node.kind !== 'script') continue
    for (const decl of node.artifacts) {
      const texts = typeof decl === 'string'
        ? [decl]
        : [decl.glob, ...decl.title !== undefined ? [decl.title] : [], ...decl.summary !== undefined ? [decl.summary] : []]
      for (const text of texts) {
        for (const ref of templateRefs(text)) {
          const [root, name] = ref.split('.')
          if (root !== 'artifacts' || name !== node.id) continue
          issues.push({
            rule: 'V21',
            severity: 'error',
            message: `node "${node.id}" artifact declaration must not reference its own index "{{artifacts.${node.id}}}"`,
            nodeId: node.id,
          })
        }
      }
    }
  }

  // V22: an artifact glob must stay inside the origin directory.
  for (const node of document.nodes) {
    if (node.kind !== 'agent' && node.kind !== 'script') continue
    for (const decl of node.artifacts) {
      const glob = artifactGlob(decl)
      if (!escapesOrigin(glob)) continue
      issues.push({
        rule: 'V22',
        severity: 'error',
        message: `artifact glob "${glob}" of node "${node.id}" must not escape the origin directory`,
        nodeId: node.id,
      })
    }
  }

  return issues
}
