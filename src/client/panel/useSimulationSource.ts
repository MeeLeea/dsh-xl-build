import { useEffect, useRef, useState } from 'react'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import { messageOf } from '../shared/message.ts'

export interface SimulationSourcePage {
  readonly text: string
  readonly offset: number
  readonly lines: number
  readonly eof: boolean
}

interface SourceRequest {
  readonly remote: SimulationPanelRemote
  readonly projectId: string | undefined
  readonly path: string | undefined
  readonly offset: number
  readonly limit: number
}

/** Read one source/log window without a Session or workspaceFiles fallback. */
export function useSimulationSource({ remote, projectId, path, offset, limit }: SourceRequest) {
  const [page, setPage] = useState<SimulationSourcePage | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)
  const generation = useRef(0)

  useEffect(() => {
    const ticket = ++generation.current
    if (projectId === undefined || path === undefined) {
      setPage(undefined)
      setLoading(false)
      setError(undefined)
      return
    }
    const controller = new AbortController()
    setPage(undefined)
    setLoading(true)
    setError(undefined)
    // The panel presents 1-based lines; the Host range contract is 0-based.
    void remote.xlBuildSimulation.readSource(projectId, path, { offset: Math.max(0, offset - 1), limit }, controller.signal)
      .then((result) => {
        if (ticket !== generation.current) return
        if (!result.ok) throw new Error(result.error.message)
        const lines = result.value === '' ? 0 : result.value.split(/\r\n|\r|\n/).length
        setPage({ text: result.value, offset, lines, eof: lines < limit })
      })
      .catch((reason: unknown) => {
        if (ticket !== generation.current || controller.signal.aborted) return
        setPage(undefined)
        setError(messageOf(reason))
      })
      .finally(() => {
        if (ticket === generation.current) setLoading(false)
      })
    return () => {
      controller.abort()
      generation.current += 1
    }
  }, [remote, projectId, path, offset, limit, reloadKey])

  return { page, loading, error, reload: () => { setReloadKey((value) => value + 1) } }
}
