import { useCallback, useEffect, useRef, useState } from 'react'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import { messageOf } from '../shared/message.ts'

export type SimulationDocumentStatus = 'idle' | 'loading' | 'ready' | 'too_large' | 'failed' | 'unsupported'
export type SimulationDocumentSaveStatus = 'idle' | 'saving' | 'saved' | 'stale' | 'failed'

export interface SimulationDocumentDraft {
  /** Display path reported by the Host. */
  readonly path: string
  readonly text: string
  /** Text last known to be on disk (loaded or saved). */
  readonly saved: string
  /** SHA-256 version of the disk bytes `saved` came from. */
  readonly version: string
}

interface DocumentRequest {
  readonly remote: SimulationPanelRemote
  readonly projectId: string | undefined
  readonly path: string | undefined
}

/** Whole-file document state for the source editor: read, dirty tracking and optimistic save. */
export function useSimulationDocument({ remote, projectId, path }: DocumentRequest) {
  const [draft, setDraft] = useState<SimulationDocumentDraft | undefined>(undefined)
  const [status, setStatus] = useState<SimulationDocumentStatus>('idle')
  const [error, setError] = useState<string | undefined>(undefined)
  const [saveStatus, setSaveStatus] = useState<SimulationDocumentSaveStatus>('idle')
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)
  const generation = useRef(0)
  const saving = useRef(false)

  useEffect(() => {
    const ticket = ++generation.current
    saving.current = false
    setDraft(undefined)
    setSaveStatus('idle')
    setSaveError(undefined)
    if (projectId === undefined || path === undefined) {
      setStatus('idle')
      setError(undefined)
      return
    }
    const simulation = remote.xlBuildSimulation
    // A Client bundle can outlive the Host that serves it (client HMR without a
    // Host restart). Detect the missing document API instead of throwing inside
    // an effect, which the slot boundary turns into a blank page.
    if (typeof simulation?.readSourceDocument !== 'function') {
      setStatus('unsupported')
      setError(undefined)
      return
    }
    const controller = new AbortController()
    setStatus('loading')
    setError(undefined)
    // The async wrapper also converts a synchronous transport throw into a rejection.
    const request = async (): Promise<Awaited<ReturnType<typeof simulation.readSourceDocument>>> => (
      simulation.readSourceDocument(projectId, path, controller.signal)
    )
    void request()
      .then((result) => {
        if (ticket !== generation.current) return
        if (!result.ok) throw new Error(result.error.message)
        const value = result.value
        if (value.ok) {
          setDraft({ path: value.path, text: value.text, saved: value.text, version: value.version })
          setStatus('ready')
          return
        }
        setStatus(value.code === 'too_large' ? 'too_large' : 'failed')
        setError(value.code === 'too_large' ? undefined : value.message)
      })
      .catch((reason: unknown) => {
        if (ticket !== generation.current || controller.signal.aborted) return
        setStatus('failed')
        setError(messageOf(reason))
      })
    return () => {
      controller.abort()
      generation.current += 1
    }
  }, [remote, projectId, path, reloadKey])

  const change = useCallback((text: string) => {
    setDraft(previous => previous === undefined ? previous : { ...previous, text })
  }, [])

  const discard = useCallback(() => {
    setDraft(previous => previous === undefined ? previous : { ...previous, text: previous.saved })
    setSaveStatus('idle')
    setSaveError(undefined)
  }, [])

  const save = useCallback(() => {
    if (draft === undefined || draft.text === draft.saved || saving.current) return
    if (projectId === undefined || path === undefined) return
    const simulation = remote.xlBuildSimulation
    if (typeof simulation?.writeSourceDocument !== 'function') {
      setSaveStatus('failed')
      setSaveError('writeSourceDocument is unavailable on this host')
      return
    }
    const ticket = generation.current
    const text = draft.text
    const version = draft.version
    saving.current = true
    setSaveStatus('saving')
    setSaveError(undefined)
    const request = async (): Promise<Awaited<ReturnType<typeof simulation.writeSourceDocument>>> => (
      simulation.writeSourceDocument(projectId, path, text, version)
    )
    void request()
      .then((result) => {
        if (ticket !== generation.current) return
        if (!result.ok) throw new Error(result.error.message)
        const value = result.value
        if (value.ok) {
          // Keep whatever was typed while the write was in flight.
          setDraft(previous => previous === undefined || previous.version !== version
            ? previous
            : { ...previous, saved: text, version: value.version })
          setSaveStatus('saved')
          return
        }
        setSaveStatus(value.code === 'stale' ? 'stale' : 'failed')
        setSaveError(value.message)
      })
      .catch((reason: unknown) => {
        if (ticket !== generation.current) return
        setSaveStatus('failed')
        setSaveError(messageOf(reason))
      })
      .finally(() => {
        saving.current = false
      })
  }, [remote, projectId, path, draft])

  return {
    draft,
    status,
    error,
    saveStatus,
    saveError,
    dirty: draft !== undefined && draft.text !== draft.saved,
    change,
    save,
    discard,
    reload: () => { setReloadKey((value) => value + 1) },
  }
}

export type SimulationDocumentController = ReturnType<typeof useSimulationDocument>
