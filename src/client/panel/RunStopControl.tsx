/** One-click cancellation for an active run; record deletion stays separate. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { messageOf } from '../shared/message.ts'
import css from './panel.module.css'

/** Props the active run row passes to the stop control. */
export type RunStopControlProps =
  PropsLocale<'xl-build'> & {
    readonly runId: string
    readonly onStop: (runId: string) => Promise<void>
  }

/** Render the active-run stop action and keep command failures inline. */
export function RunStopControl(props: RunStopControlProps): ReactNode {
  const { t } = props
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const message = error === undefined ? undefined : t('stopRunFailed', { reason: error })

  const stop = async (): Promise<void> => {
    setPending(true)
    setError(undefined)
    try {
      await props.onStop(props.runId)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setPending(false)
    }
  }

  return (
    <span className={css.deleteControl}>
      {message !== undefined && (
        <span className={css.deleteError} role="alert" title={message}>{message}</span>
      )}
      <button
        type="button"
        className={css.deleteButton}
        disabled={pending}
        aria-label={t('stopRunAria', { id: props.runId.slice(0, 8) })}
        onClick={() => { void stop() }}
      >{pending ? t('stopRunPending') : t('stopRun')}</button>
    </span>
  )
}

