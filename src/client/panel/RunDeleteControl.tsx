/**
 * Two-step inline delete for one run's private .dsh records. The first click
 * only arms the confirmation; the second asks the host to tombstone and remove
 * that run directory. Sessions and workspace artifacts are never deleted.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { messageOf } from '../shared/message.ts'
import css from './panel.module.css'

/** Props the run rows pass to the delete control. */
export type RunDeleteControlProps =
  PropsLocale<'xl-build'> & {
    /** The run whose private records the control deletes. */
    readonly runId: string
    /** Permanently deletes the run's private records; rejects on command failure. */
    readonly onDelete: (runId: string) => Promise<void>
  }

/**
 * Render the two-step delete control.
 * @param props - locale plus the run id and delete command.
 * @returns the armed/disarmed control.
 */
export function RunDeleteControl(props: RunDeleteControlProps): ReactNode {
  const { t } = props
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const message = error === undefined ? undefined : t('deleteRunFailed', { reason: error })

  /** Arm the confirmation, clearing any earlier failure text. */
  const arm = (): void => {
    setError(undefined)
    setConfirming(true)
  }

  /** Ask the shell to delete the records; a refusal stays inline. */
  const confirm = async (): Promise<void> => {
    setPending(true)
    setError(undefined)
    try {
      await props.onDelete(props.runId)
      // Success drops the run from the wire and unmounts this control; the
      // reset only matters when the host archived without a list refresh.
      setConfirming(false)
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setPending(false)
    }
  }

  return (
    <span className={confirming ? `${css.deleteControl} ${css.deleteControlConfirm}` : css.deleteControl}>
      {message !== undefined && (
        <span className={css.deleteError} role="alert" title={message}>{message}</span>
      )}
      {confirming
        ? (
          <>
            <button
              type="button"
              className={css.deleteConfirm}
              disabled={pending}
              onClick={() => { void confirm() }}
            >{t('deleteRunConfirm')}</button>
            <button
              type="button"
              className={css.deleteCancel}
              disabled={pending}
              onClick={() => { setError(undefined); setConfirming(false) }}
            >{t('deleteRunCancel')}</button>
          </>
        )
        : (
          <button
            type="button"
            className={css.deleteButton}
            aria-label={t('deleteRunAria', { id: props.runId.slice(0, 8) })}
            onClick={arm}
          >{t('deleteRun')}</button>
        )}
    </span>
  )
}
