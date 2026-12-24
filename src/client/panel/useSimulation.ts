import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { XlBuildSimViewSchema, type XlBuildSimView } from '../wire.ts'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import { messageOf } from '../shared/message.ts'

const SIM_POLL_INTERVAL_MS = 3000

type Translate = PropsLocale<'xl-build'>['t']

interface CommandNotice {
  readonly kind: 'success' | 'error'
  readonly text: string
}

export interface SimulationController {
  readonly view: XlBuildSimView | undefined
  readonly loaded: boolean
  readonly hasSnapshot: boolean
  readonly loading: boolean
  readonly error: string | undefined
  readonly pending: string | undefined
  readonly notice: CommandNotice | undefined
  readonly refresh: () => Promise<void>
  readonly execute: (action: string, input: string) => Promise<boolean>
}

/**
 * One panel-lifetime simulation snapshot. Files and Sim therefore observe the
 * same projects and jobs even when only one of the pages is mounted.
 */
export function useSimulation(remote: SimulationPanelRemote, t: Translate): SimulationController {
  const [view, setView] = useState<XlBuildSimView | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [pending, setPending] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<CommandNotice | undefined>(undefined)
  const mounted = useRef(true)
  const snapshotGeneration = useRef(0)
  const commandGeneration = useRef(0)
  const snapshotAbort = useRef<AbortController | undefined>(undefined)
  const commandAbort = useRef<AbortController | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    if (!mounted.current) return
    const generation = ++snapshotGeneration.current
    snapshotAbort.current?.abort()
    const controller = new AbortController()
    snapshotAbort.current = controller
    setLoading(true)
    try {
      const result = await remote.xlBuildSimulation.snapshot(controller.signal)
      if (!mounted.current || generation !== snapshotGeneration.current) return
      if (!result.ok) throw new Error(result.error.message)
      const parsed = XlBuildSimViewSchema.safeParse(result.value)
      if (!parsed.success) throw new Error('xl-build simulation returned an invalid snapshot')
      setView(parsed.data)
      setError(undefined)
    } catch (reason) {
      if (!mounted.current || generation !== snapshotGeneration.current || controller.signal.aborted) return
      setError(messageOf(reason))
    } finally {
      if (mounted.current && generation === snapshotGeneration.current) {
        setLoaded(true)
        setLoading(false)
      }
    }
  }, [remote])

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => {
      mounted.current = false
      snapshotGeneration.current += 1
      commandGeneration.current += 1
      snapshotAbort.current?.abort()
      commandAbort.current?.abort()
    }
  }, [refresh])

  const active = view?.jobs.some((job) => job.status === 'running') === true
    || Object.values(view?.checks ?? {}).some((check) => check.status === 'pending')
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => { void refresh() }, SIM_POLL_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [active, refresh])

  const execute = useCallback(async (action: string, input: string): Promise<boolean> => {
    if (!mounted.current) return false
    const generation = ++commandGeneration.current
    commandAbort.current?.abort()
    const controller = new AbortController()
    commandAbort.current = controller
    const current = (): boolean => mounted.current && generation === commandGeneration.current
    setPending(action)
    setNotice(undefined)
    let accepted = false
    try {
      const result = await remote.xlBuildSimulation.execute(input, controller.signal)
      if (!current()) return false
      if (!result.ok) throw new Error(result.error.message)
      accepted = result.value.ok
      setNotice(result.value.ok
        ? { kind: 'success', text: result.value.text || t('simCommandAccepted') }
        : { kind: 'error', text: result.value.text || t('simCommandRejected') })
    } catch (reason) {
      if (current() && !controller.signal.aborted) {
        setNotice({ kind: 'error', text: t('simCommandFailed', { reason: messageOf(reason) }) })
      }
    } finally {
      // A command may have imported a project, changed a manifest, or started a
      // job even when its textual result is a refusal: always reconcile state.
      if (current()) await refresh()
      if (current()) setPending(undefined)
    }
    return accepted
  }, [remote, refresh, t])

  return { view, loaded, hasSnapshot: view !== undefined, loading, error, pending, notice, refresh, execute }
}
