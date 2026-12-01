/**
 * Document lookups the engine performs while scheduling: resolving a node or
 * edge by id, listing a node's gating upstreams, and computing the node set a
 * loop body owns.
 *
 * These are pure functions of the document, so validation, scheduling, and the
 * run executor can share one definition of "the body" instead of each keeping
 * its own traversal.
 */
import type { WorkflowDocument, WorkflowEdge, WorkflowNode } from './domain.ts'
import { gatingEdges } from './ready.ts'

/**
 * Gating upstream node ids of one node, in document order.
 * @param document - the document whose edges define the dependency.
 * @param nodeId - the target node.
 * @returns the ids of every edge source that gates the node.
 */
export function upstreamIds(document: WorkflowDocument, nodeId: string): string[] {
  return gatingEdges(document, nodeId).map((edge) => edge.from)
}

/**
 * Resolve one edge by id.
 * @param document - the document to search.
 * @param edgeId - the edge to resolve.
 * @returns the edge.
 * @throws {Error} when no edge carries the id.
 */
export function edgeIn(document: WorkflowDocument, edgeId: string): WorkflowEdge {
  const edge = document.edges.find((candidate) => candidate.id === edgeId)
  if (edge === undefined) throw new Error(`unknown edge "${edgeId}"`)
  return edge
}

/**
 * Resolve one node by id.
 * @param document - the document to search.
 * @param nodeId - the node to resolve.
 * @returns the node.
 * @throws {Error} when no node carries the id.
 */
export function nodeOf(document: WorkflowDocument, nodeId: string): WorkflowNode {
  const node = document.nodes.find((candidate) => candidate.id === nodeId)
  if (node === undefined) throw new Error(`unknown node "${nodeId}"`)
  return node
}

/**
 * Node ids reachable from the body entry through non-loop-back edges (`V15` closure).
 * @param document - the document whose edges define the closure.
 * @param entryId - the loop body's entry node.
 * @returns every node the loop owns, including nested loops it drives.
 */
export function bodyClosure(document: WorkflowDocument, entryId: string): Set<string> {
  const body = new Set<string>([entryId])
  let changed = true
  while (changed) {
    changed = false
    for (const edge of document.edges) {
      if (edge.kind === 'loop-back') continue
      if (body.has(edge.from) && !body.has(edge.to)) {
        body.add(edge.to)
        changed = true
      }
    }
  }
  return body
}
