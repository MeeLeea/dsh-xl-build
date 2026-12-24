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

/** Existing-document reads/writes plus an unsaved new-file draft for the source editor. */
export function useSimulationDocument({ remote, projectId, path }: DocumentRequest) {
  const [draft, setDraft] = useState<SimulationDocumentDraft | undefined>(undefined)
  const [status, setStatus] = useState<SimulationDocumentStatus>('idle')
  const [error, setError] = useState<string | undefined>(undefined)
  const [saveStatus, setSaveStatus] = useState<SimulationDocumentSaveStatus>('idle')
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)
  const [creating, setCreating] = useState(false)
  const generation = useRef(0)
  const creationGeneration = useRef(0)
  const creatingRef = useRef(false)
  const saving = useRef(false)
  creatingRef.current = creating

  useEffect(() => {
    if (creating) return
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
  }, [remote, projectId, path, reloadKey, creating])

  const change = useCallback((text: string) => {
    setDraft(previous => previous === undefined ? previous : { ...previous, text })
  }, [])

  const startNew = useCallback(() => {
    generation.current += 1
    creationGeneration.current += 1
    creatingRef.current = true
    saving.current = false
    setCreating(true)
    setDraft({ path: '', text: '', saved: '', version: '' })
    setStatus('ready')
    setError(undefined)
    setSaveStatus('idle')
    setSaveError(undefined)
  }, [])

  const completeCreate = useCallback((path: string, creation: number): boolean => {
    // A delayed snapshot refresh must not complete over a newer draft or a
    // navigation that already cancelled this creation.
    if (!creatingRef.current || creation !== creationGeneration.current) return false
    creatingRef.current = false
    setDraft(previous => previous === undefined ? previous : { ...previous, path })
    setCreating(false)
    return true
  }, [])

  const discard = useCallback(() => {
    if (creatingRef.current) {
      generation.current += 1
      creationGeneration.current += 1
      creatingRef.current = false
      saving.current = false
      setCreating(false)
      setDraft(undefined)
      setStatus('idle')
      setReloadKey(value => value + 1)
    }
    setDraft(previous => previous === undefined ? previous : { ...previous, text: previous.saved })
    setSaveStatus('idle')
    setSaveError(undefined)
  }, [])

  const save = useCallback(async (requestedPath?: string): Promise<string | undefined> => {
    if (draft === undefined || saving.current || (creating && saveStatus === 'saved') || (!creating && draft.text === draft.saved)) return undefined
    const savePath = creating ? requestedPath?.trim() : path
    if (projectId === undefined || savePath === undefined || savePath === '') return undefined
    const simulation = remote.xlBuildSimulation
    if (creating ? typeof simulation?.createSourceDocument !== 'function' : typeof simulation?.writeSourceDocument !== 'function') {
      setSaveStatus('failed')
      setSaveError(`${creating ? 'createSourceDocument' : 'writeSourceDocument'} is unavailable on this host`)
      return undefined
    }
    const ticket = generation.current
    const text = draft.text
    const version = draft.version
    saving.current = true
    setSaveStatus('saving')
    setSaveError(undefined)
    try {
      const result = creating
        ? await simulation.createSourceDocument(projectId, savePath, text)
        : await simulation.writeSourceDocument(projectId, savePath, text, version)
      if (ticket !== generation.current) return undefined
      if (!result.ok) throw new Error(result.error.message)
      const value = result.value
      if (value.ok) {
        if (creating) {
          setDraft(previous => previous === undefined ? previous : { ...previous, path: value.path, saved: text, version: value.version })
        } else {
          // Keep whatever was typed while the write was in flight.
          setDraft(previous => previous === undefined || previous.version !== version
            ? previous
            : { ...previous, saved: text, version: value.version })
        }
        setSaveStatus('saved')
        return creating ? value.path : undefined
      }
      setSaveStatus(value.code === 'stale' ? 'stale' : 'failed')
      setSaveError(value.message)
    } catch (reason: unknown) {
      if (ticket !== generation.current) return undefined
      setSaveStatus('failed')
      setSaveError(messageOf(reason))
    } finally {
      saving.current = false
    }
    return undefined
  }, [remote, projectId, path, draft, creating, saveStatus])

  return {
    draft,
    status,
    error,
    saveStatus,
    saveError,
    dirty: draft !== undefined && draft.text !== draft.saved,
    isNew: creating,
    creationId: creationGeneration.current,
    change,
    save,
    startNew,
    completeCreate,
    discard,
    reload: () => { setReloadKey((value) => value + 1) },
  }
}

export type SimulationDocumentController = ReturnType<typeof useSimulationDocument>
