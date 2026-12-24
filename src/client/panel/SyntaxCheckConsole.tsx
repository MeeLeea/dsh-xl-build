import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import type { XlBuildSimCheckView } from '../wire.ts'
import { useSimulationSource } from './useSimulationSource.ts'
import css from './sim.module.css'

const CHECK_LOG_PAGE_LINES = 500

/** Raw compiler output for the current source, kept below its editor. */
export function SyntaxCheckConsole({ remote, projectId, path, check, t }: {
  readonly remote: SimulationPanelRemote
  readonly projectId: string | undefined
  readonly path: string | undefined
  readonly check: XlBuildSimCheckView | undefined
  readonly t: PropsLocale<'xl-build'>['t']
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [offset, setOffset] = useState(1)
  const seenCheck = useRef<string | undefined>(undefined)
  const bodyId = useId()
  const settled = check !== undefined && (check.status === 'done' || check.ok !== undefined)
  const status = check === undefined ? 'idle' : !settled ? 'pending' : check.ok === true ? 'passed' : 'failed'
  const checkRevision = check?.startedAt === undefined ? undefined : `${projectId ?? ''}:${path ?? ''}:${check.startedAt}`
  const log = useSimulationSource({
    remote,
    projectId,
    path: open && settled ? check?.logPath : undefined,
    offset,
    limit: CHECK_LOG_PAGE_LINES,
  })

  useEffect(() => {
    setOffset(1)
  }, [projectId, path, check?.startedAt])

  // Polls retain the same revision, so a manual collapse survives subsequent
  // snapshots; a genuinely new check opens the console exactly once.
  useEffect(() => {
    if (checkRevision === undefined || seenCheck.current === checkRevision) return
    seenCheck.current = checkRevision
    setOpen(true)
  }, [checkRevision])

  const statusKey = status === 'idle' ? 'simCheckStatusIdle'
    : status === 'pending' ? 'simCheckStatusPending'
      : status === 'passed' ? 'simCheckStatusPassed' : 'simCheckStatusFailed'
  const fallback = (check?.diagnostics ?? []).map(diagnostic =>
    `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.severity}: ${diagnostic.message}`).join('\n')
  const showRawLog = settled && check?.logPath !== undefined
  const showDiagnostics = settled && (!showRawLog || log.error !== undefined)
  const emptyLogPage = log.page?.text === ''

  return (
    <section className={css.checkConsole} aria-label={t('simCheckConsole')}>
      <button
        type="button"
        className={css.checkConsoleHeader}
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => { setOpen(value => !value) }}
      >
        <span><span aria-hidden="true">{open ? '▾' : '▸'}</span> {t('simCheckConsole')}</span>
        <span className={status === 'passed' ? css.success : status === 'failed' ? css.error : css.muted} aria-live="polite">
          {t(statusKey)}
        </span>
      </button>
      {open ? (
        <div id={bodyId} className={css.checkConsoleBody}>
          {status === 'idle' || path === undefined ? <p className={css.muted}>{t('simCheckConsoleEmpty')}</p> : null}
          {status === 'pending' ? <p className={css.muted} role="status">{t('simCheckPending', { path: path ?? '' })}</p> : null}
          {settled && check?.error !== undefined && check.error !== '' ? <p className={css.error} role="alert">{check.error}</p> : null}
          {showRawLog ? (
            <>
              <div className={css.pageBar}>
                <button type="button" disabled={offset <= 1 || log.loading} onClick={() => { setOffset(Math.max(1, offset - CHECK_LOG_PAGE_LINES)) }}>{t('simPreviousPage')}</button>
                <span>{log.page === undefined || emptyLogPage ? '—' : t('simLineRange', { start: log.page.offset, end: log.page.offset + Math.max(0, log.page.lines - 1) })}</span>
                <button type="button" disabled={log.loading || log.page?.eof !== false} onClick={() => { setOffset(offset + CHECK_LOG_PAGE_LINES) }}>{t('simNextPage')}</button>
                <button type="button" disabled={log.loading} onClick={log.reload}>{t('simReload')}</button>
              </div>
              {log.error !== undefined ? <p className={css.error} role="alert">{t('simReadFailed', { reason: log.error })}</p> : null}
              {log.loading ? <p className={css.muted} role="status">{t('simLoadingLog')}</p> : null}
              {log.page !== undefined && !emptyLogPage ? <pre className={css.checkConsoleOutput} tabIndex={0}>{log.page.text}</pre> : null}
              {emptyLogPage ? <p className={css.muted}>{t('simCheckLogEmpty')}</p> : null}
              {log.page?.eof === false ? <p className={css.truncated}>{t('simCheckLogPagedOnly')}</p> : null}
            </>
          ) : null}
          {showDiagnostics && fallback === '' && check?.error === undefined ? <p className={css.muted}>{t('simNoDiagnostics')}</p> : null}
          {showDiagnostics && fallback !== '' ? <pre className={css.checkConsoleOutput} tabIndex={0}>{fallback}</pre> : null}
          {showDiagnostics && check?.diagnosticsTruncated === true ? <p className={css.truncated}>{t('simCheckDiagnosticsTruncated')}</p> : null}
          {showDiagnostics && check?.diagnostics.some(diagnostic => diagnostic.messageTruncated) === true ? <p className={css.truncated}>{t('simCheckMessagesTruncated')}</p> : null}
        </div>
      ) : null}
    </section>
  )
}
