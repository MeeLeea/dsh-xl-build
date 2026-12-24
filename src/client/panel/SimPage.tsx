import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, ReactNode } from 'react'
import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { XlBuildKey } from '../locales.ts'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import type { XlBuildSimArtifactView, XlBuildSimDiagnosticView, XlBuildSimJobView } from '../wire.ts'
import { EmptyState } from './EmptyState.tsx'
import type { SimFileTarget } from './FilesPage.tsx'
import type { SimLogQuoteRequest, SimQuoteResult } from './simQuote.ts'
import { simCommand, simPhaseName, simProjectFor } from './sim-shared.ts'
import type { SimulationController } from './useSimulation.ts'
import { useLogSelection } from './useLogSelection.ts'
import { useSimulationSource } from './useSimulationSource.ts'
import css from './sim.module.css'

const DEFAULT_LOG_PAGE_LINES = 500
const TOOLS = ['verilog', 'cpp', 'systemc'] as const
type SimRunDraft = {
  readonly tool: (typeof TOOLS)[number]
  readonly name: string
  readonly durationMs: string
  readonly top: string
}
const JOB_STATUS_KEYS = {
  running: 'simJobStatus.running',
  passed: 'simJobStatus.passed',
  failed: 'simJobStatus.failed',
  error: 'simJobStatus.error',
  aborted: 'simJobStatus.aborted',
} as const satisfies Record<XlBuildSimJobView['status'], XlBuildKey>

/** Localized feedback for one quote delivery into the conversation column. */
const QUOTE_FEEDBACK_KEYS = {
  ok: 'simQuoteDone',
  sent: 'simQuoteSent',
  blocked: 'simQuoteBlocked',
  unavailable: 'simQuoteUnavailable',
  'no-session': 'simQuoteNoSession',
} as const satisfies Record<SimQuoteResult, XlBuildKey>

/** How long a successful quote feedback stays visible. */
const QUOTE_FEEDBACK_MS = 3000

function summaryValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  return JSON.stringify(value) ?? String(value)
}

function isLog(artifact: XlBuildSimArtifactView): boolean {
  return artifact.kind.toLowerCase().includes('log')
}

/** Simulation run/report page. Snapshot state and file contents are project-scoped Remote data. */
export function SimPage({ simulation, t, remote, selectedProjectId, onSelectProject, onOpenFile, onOpenFiles, onQuoteLog }: {
  readonly simulation: SimulationController
  readonly t: PropsLocale<'xl-build'>['t']
  readonly remote: SimulationPanelRemote
  readonly selectedProjectId: string | undefined
  readonly onSelectProject: (projectId: string) => void
  readonly onOpenFile: (target: SimFileTarget) => void
  readonly onOpenFiles: () => void
  /** Delivers one selected log excerpt into the panel conversation column; undefined without the host input channel. */
  readonly onQuoteLog?: ((quote: SimLogQuoteRequest) => SimQuoteResult) | undefined
}): ReactNode {
  const projects = simulation.view?.projects ?? []
  const allJobs = simulation.view?.jobs ?? []
  const allChecks = simulation.view?.checks ?? {}
  const project = simProjectFor(simulation.view, selectedProjectId)
  const jobs = useMemo(() => allJobs.filter((job) => job.projectId === project?.projectId), [allJobs, project?.projectId])
  const latestOutcomes = useMemo(() => {
    const outcomes = new Map<string, XlBuildSimJobView>()
    for (const candidate of jobs) {
      if (candidate.status === 'running') continue
      const previous = outcomes.get(candidate.tool)
      const candidateTime = candidate.endedAt ?? candidate.startedAt ?? 0
      const previousTime = previous === undefined ? -1 : previous.endedAt ?? previous.startedAt ?? 0
      if (candidateTime >= previousTime) outcomes.set(candidate.tool, candidate)
    }
    return outcomes
  }, [jobs])
  const [selectedJobId, setSelectedJobId] = useState<string | undefined>(undefined)
  const [runDraft, setRunDraft] = useState<SimRunDraft | undefined>(undefined)
  const [runError, setRunError] = useState<string | undefined>(undefined)
  const runSubmission = useRef(false)
  const job = jobs.find((item) => item.jobId === selectedJobId) ?? jobs[0]
  const [logPath, setLogPath] = useState<string | undefined>(undefined)
  const [logOffset, setLogOffset] = useState(1)
  const logPageLines = job?.logPreviewLines ?? DEFAULT_LOG_PAGE_LINES
  const { pending, notice, execute } = simulation
  const logs = job?.artifacts.filter(isLog) ?? []
  const log = logs.find((artifact) => artifact.path === logPath) ?? logs[0]
  const text = useSimulationSource({ remote, projectId: job?.projectId, path: log?.path, offset: logOffset, limit: logPageLines })
  useEffect(() => { setLogOffset(1) }, [job?.jobId, log?.path, logPageLines])

  // Log selection quoting: the anchor tracks the native selection inside the
  // log CodeBlock; a job/log/page change hides the floating action and clears
  // the last delivery's feedback so it never describes another page.
  const [autoSendQuote, setAutoSendQuote] = useState(false)
  const [quoteFeedback, setQuoteFeedback] = useState<SimQuoteResult | undefined>(undefined)
  const logContainerRef = useRef<HTMLDivElement | null>(null)
  const logPageKey = `${job?.jobId ?? ''}:${log?.path ?? ''}:${text.page?.offset ?? logOffset}`
  const logSelection = useLogSelection(logContainerRef, logPageKey, text.page?.offset ?? logOffset)
  useEffect(() => { setQuoteFeedback(undefined) }, [logPageKey])
  useEffect(() => {
    if (quoteFeedback !== 'ok' && quoteFeedback !== 'sent') return
    const timer = setTimeout(() => { setQuoteFeedback(undefined) }, QUOTE_FEEDBACK_MS)
    return () => { clearTimeout(timer) }
  }, [quoteFeedback])

  /** Insert the selected excerpt as a quote chip with the log path and global line range. */
  const quoteSelection = (): void => {
    if (onQuoteLog === undefined || logSelection === null || log === undefined) return
    const name = log.path.split(/[\\/]/).pop() ?? log.path
    const result = onQuoteLog({
      text: logSelection.text,
      summary: {
        label: `${name}:${logSelection.startLine}-${logSelection.endLine}`,
        title: log.path,
        detail: t('simLineRange', { start: logSelection.startLine, end: logSelection.endLine }),
        body: logSelection.text,
      },
      submit: autoSendQuote,
    })
    setQuoteFeedback(result)
    if (result === 'ok' || result === 'sent') window.getSelection()?.removeAllRanges()
  }

  const checks = useMemo(() => Object.entries(allChecks)
    .filter(([, check]) => check.projectId === project?.projectId), [allChecks, project?.projectId])
  const checkFailures = checks.filter(([, check]) => check.diagnostics.length === 0 && (check.error !== undefined || check.ok === false))
  const diagnostics = useMemo(() => {
    const rows: { key: string, diagnostic: XlBuildSimDiagnosticView, projectId: string }[] = []
    for (const [index, diagnostic] of (job?.diagnostics ?? []).entries()) {
      rows.push({ key: `job-${index}`, diagnostic, projectId: job?.projectId ?? '' })
    }
    for (const [path, check] of checks) {
      for (const [index, diagnostic] of check.diagnostics.entries()) {
        rows.push({ key: `check-${path}-${index}`, diagnostic, projectId: check.projectId })
      }
    }
    return rows
  }, [job, checks])

  const openRunDialog = (tool: (typeof TOOLS)[number]): void => {
    if (project === undefined) return
    setRunError(undefined)
    setRunDraft({
      tool,
      name: '',
      durationMs: project.manifest.settings.durationNs === undefined ? '' : String(Number(project.manifest.settings.durationNs) / 1_000_000),
      top: project.manifest.settings.top ?? '',
    })
  }
  const closeRunDialog = (): void => {
    if (pending?.startsWith('run-') === true) return
    setRunDraft(undefined)
    setRunError(undefined)
  }
  const submitRun = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (project === undefined || runDraft === undefined || runSubmission.current) return
    const durationText = runDraft.durationMs.trim()
    let durationNs: number | undefined
    if (durationText.length > 0) {
      const milliseconds = Number(durationText)
      durationNs = Math.round(milliseconds * 1_000_000)
      if (!Number.isFinite(milliseconds) || milliseconds <= 0 || !Number.isSafeInteger(durationNs) || durationNs <= 0) {
        setRunError(t('simRunInvalidDuration'))
        return
      }
    }
    const name = runDraft.name.trim()
    const top = runDraft.top.trim()
    const args = [project.projectId, runDraft.tool]
    if (name.length > 0) args.push('--name', name)
    if (durationNs !== undefined) args.push('--duration-ns', String(durationNs))
    if (top.length > 0 && runDraft.tool === 'verilog') args.push('--top', top)
    setRunError(undefined)
    runSubmission.current = true
    try {
      const accepted = await execute(`run-${runDraft.tool}`, simCommand('run', args))
      if (accepted) setRunDraft(undefined)
    } finally {
      runSubmission.current = false
    }
  }
  const cancel = (jobId: string): void => {
    void execute('cancel', simCommand('cancel', [jobId]))
  }
  const selectProject = (projectId: string): void => {
    onSelectProject(projectId)
  }
  const openDiagnostic = (projectId: string, diagnostic: XlBuildSimDiagnosticView): void => {
    onOpenFile({ projectId, path: diagnostic.file, line: Math.max(1, diagnostic.line) })
  }
  const summary = Object.entries(job?.summary ?? {})
  const included = project?.manifest.entries.filter((entry) => entry.included).length ?? 0
  const truncated = job?.diagnosticsTruncated === true || checks.some(([, check]) => check.diagnosticsTruncated)

  return (
    <div className={css.page}>
      <div className={css.toolbar}>
        {project !== undefined ? (
          <label className={css.projectPicker}>{t('simProject')}
            <select value={project.projectId} onChange={(event) => { selectProject(event.target.value) }}>
              {projects.map((item) => <option key={item.projectId} value={item.projectId}>{item.rootPath}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {!simulation.loaded && simulation.loading ? <p role="status">{t('simLoadingSnapshot')}</p> : null}
      {simulation.error !== undefined ? <p className={css.error} role="alert">{t('simSnapshotFailed', { reason: simulation.error })} <button type="button" disabled={simulation.loading} onClick={() => { void simulation.refresh() }}>{t('simRetry')}</button></p> : null}
      {notice !== undefined ? <p className={css[notice.kind]} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p> : null}
      {project === undefined ? (
        simulation.loaded && simulation.hasSnapshot ? <EmptyState>
          <span>{t('simNoProjects')}</span>
          <button type="button" onClick={onOpenFiles}>{t('simOpenFiles')}</button>
        </EmptyState> : null
      ) : (
        <>
          <section className={css.simCard} aria-label={t('simProjectSettings')}>
            <div className={css.cardHead}><strong>{t('simProjectSettings')}</strong><span title={project.rootPath}>{project.rootPath}</span></div>
            <dl className={css.settingsGrid}>
              <div><dt>{t('simTop')}</dt><dd>{project.manifest.settings.top ?? t('simNotSet')}</dd></div>
              <div><dt>{t('simIncluded')}</dt><dd>{t('simIncludedCount', { count: included, total: project.manifest.entries.length })}</dd></div>
              <div><dt>{t('simDuration')}</dt><dd>{project.manifest.settings.durationNs ?? t('simNotSet')}</dd></div>
            </dl>
            <div className={css.actionRow}>
              {TOOLS.map((tool) => {
                const running = jobs.find((candidate) => candidate.tool === tool && candidate.status === 'running')
                const outcome = latestOutcomes.get(tool)
                const outcomeLabel = outcome === undefined ? '' : `${tool}: ${t(JOB_STATUS_KEYS[outcome.status])}`
                return (
                  <div className={css.toolAction} key={tool}>
                    <button type="button" disabled={pending !== undefined}
                      onClick={() => { running === undefined ? openRunDialog(tool) : cancel(running.jobId) }}>
                      {running === undefined ? t('simRunTool', { tool }) : t('simCancel')}
                    </button>
                    {outcome === undefined ? null : (
                      <span className={`${css.toolStatusDot} ${css[`jobStatus${outcome.status[0]?.toUpperCase()}${outcome.status.slice(1)}`] ?? ''}`}
                        role="img" aria-label={outcomeLabel} title={outcomeLabel} />
                    )}
                  </div>
                )
              })}
            </div>
          </section>

          <section className={`${css.simCard} ${css.simJobsCard}`} aria-label={t('simJobs')}>
            <div className={css.cardHead}><strong>{t('simJobs')}</strong></div>
            {jobs.length === 0 ? <p className={css.muted}>{t('simNoJobs')}</p> : (
              <div className={css.jobLayout}>
                <div className={css.jobList} role="list" aria-label={t('simJobs')} tabIndex={0}>
                  {jobs.map((item) => (
                    <div key={item.jobId} className={item.jobId === job?.jobId ? css.jobRowActive : css.jobRow} role="listitem">
                      <button type="button" className={css.jobSelect} onClick={() => { setSelectedJobId(item.jobId) }} title={item.jobId}>
                        <span>{item.name ?? item.jobId}</span><small>{item.tool} · {t(JOB_STATUS_KEYS[item.status])}</small>
                        {item.startedAt === undefined ? null : (
                          <small><time dateTime={new Date(item.startedAt).toISOString()}>{t('simJobCreatedAt', { time: new Date(item.startedAt).toLocaleString() })}</time></small>
                        )}
                      </button>
                    </div>
                  ))}
                </div>
                {job !== undefined ? (
                  <div className={css.jobDetail}>
                    <div className={css.jobTitle}>
                      <strong title={job.jobId}>{job.name ?? job.jobId}</strong>
                      <span className={css[`jobStatus${job.status[0]?.toUpperCase()}${job.status.slice(1)}`] ?? ''}>{t(JOB_STATUS_KEYS[job.status])}</span>
                    </div>
                    <p className={css.muted}>{job.tool}{simPhaseName(job) === undefined ? '' : ` · ${simPhaseName(job)}`}{job.durationMs === undefined ? '' : ` · ${t('simDurationMs', { ms: job.durationMs })}`}</p>
                    {job.startedAt === undefined ? null : (
                      <p className={css.muted}><time dateTime={new Date(job.startedAt).toISOString()}>{t('simJobCreatedAt', { time: new Date(job.startedAt).toLocaleString() })}</time></p>
                    )}
                    <div className={css.actionRow}>
                      {job.status === 'running' ? (
                        <button type="button" disabled={pending !== undefined} onClick={() => { cancel(job.jobId) }}>{t('simCancel')}</button>
                      ) : (
                        <button type="button" disabled={pending !== undefined} onClick={() => { void execute('rerun', simCommand('rerun', [job.jobId])) }}>{t('simRerun')}</button>
                      )}
                    </div>
                    {job.error !== undefined ? <p className={css.error} role="alert">{job.error}</p> : null}
                    {job.phases.length > 0 ? (
                      <ol className={css.phaseList}>
                        {job.phases.map((phase) => <li key={phase.phase}>{phase.phase} · {phase.status}{phase.durationMs === undefined ? '' : ` · ${t('simDurationMs', { ms: phase.durationMs })}`}</li>)}
                      </ol>
                    ) : null}
                    {job.status === 'failed' || job.status === 'error' || job.status === 'aborted' ? (
                      <div className={css.guidance}>
                        <strong>{t('simFailureGuidance')}</strong>
                        <ul><li>{t('simGuideToolchain')}</li><li>{t('simGuidePermission')}</li><li>{t('simGuideLogs')}</li></ul>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </section>

          <section className={css.simCard} aria-label={t('simDiagnostics')}>
            <div className={css.cardHead}><strong>{t('simDiagnostics')}</strong></div>
            {checkFailures.map(([key, check]) => <p key={`failure-${key}`} className={css.error} role="alert">{check.error ?? t('simCheckFailed', { path: check.path ?? key })}</p>)}
            {checks.filter(([, check]) => check.status === 'pending').map(([path]) => <p key={path} className={css.muted} role="status">{t('simCheckPending', { path })}</p>)}
            {diagnostics.length === 0 ? <p className={css.muted}>{t('simNoDiagnostics')}</p> : (
                              <ul className={css.diagnosticList}>
                {diagnostics.map(({ key, diagnostic, projectId }) => (
                  <li key={key}>
                    <button type="button" title={diagnostic.message} onClick={() => { openDiagnostic(projectId, diagnostic) }}>
                      <span className={css.diagnosticLocation}>{diagnostic.file}:{diagnostic.line}:{diagnostic.column}</span>
                      <span className={css.diagnosticSeverity}>{diagnostic.severity}</span>
                      <span className={css.diagnosticMessage}>{diagnostic.message}</span>
                    </button>
                    {diagnostic.messageTruncated ? <small className={css.truncated}>{t('simMessageTruncated')}</small> : null}
                    {diagnostic.category === 'unknown-module' || diagnostic.message.toLowerCase().includes('unknown module type') ? <p className={css.guidanceText}>{t('simUnknownModule')}</p> : null}
                  </li>
                ))}
              </ul>
            )}
            {truncated ? <p className={css.truncated}>{t('simDiagnosticsTruncated')}</p> : null}
          </section>

          <section className={css.simCard} aria-label={t('simSummary')}>
            <div className={css.cardHead}><strong>{t('simSummary')}</strong></div>
            {summary.length === 0 ? <p className={css.muted}>{t('simNoSummary')}</p> : (
              <dl className={css.settingsGrid}>{summary.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{summaryValue(value)}</dd></div>)}</dl>
            )}
          </section>

          <section className={css.simCard} aria-label={t('simArtifacts')}>
            <div className={css.cardHead}><strong>{t('simArtifacts')}</strong></div>
            {job === undefined || job.artifacts.length === 0 ? <p className={css.muted}>{t('simNoArtifacts')}</p> : (
              <ul className={css.artifactList}>
                {job.artifacts.map((artifact) => (
                  <li key={`${artifact.path}-${artifact.kind}`}>
                    <span title={artifact.path}>{artifact.path}</span><small>{artifact.kind}{artifact.bytes === undefined ? '' : ` · ${artifact.bytes} B`}</small>
                    {isLog(artifact) ? <button type="button" onClick={() => { setLogPath(artifact.path) }}>{t('simPreviewLog')}</button> : null}
                    {artifact.kind.toLowerCase() === 'vcd' ? <button type="button" disabled={pending !== undefined} onClick={() => { void execute('wave', simCommand('wave', [job.jobId, artifact.path])) }}>{t('simWave')}</button> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={css.simCard} aria-label={t('simLogPreview')}>
            <div className={css.cardHead}>
              <strong>{t('simLogPreview')}</strong>
              {log !== undefined ? <span title={log.path}>{log.path}</span> : null}
              {onQuoteLog !== undefined && log !== undefined ? (
                <label className={css.autoSendToggle} title={t('simQuoteAutoSendHint')}>
                  <input type="checkbox" checked={autoSendQuote} onChange={(event) => { setAutoSendQuote(event.target.checked) }} />
                  {t('simQuoteAutoSend')}
                </label>
              ) : null}
            </div>
            {log === undefined ? <p className={css.muted}>{t('simNoLogs')}</p> : (
              <>
                <div className={css.pageBar}>
                  <button type="button" disabled={logOffset <= 1 || text.loading} onClick={() => { setLogOffset(Math.max(1, logOffset - logPageLines)) }}>{t('simPreviousPage')}</button>
                  <span>{t('simLineRange', { start: text.page?.offset ?? logOffset, end: (text.page?.offset ?? logOffset) + Math.max(0, (text.page?.lines ?? 0) - 1) })}</span>
                  <button type="button" disabled={text.loading || text.page?.eof !== false} onClick={() => { setLogOffset(logOffset + logPageLines) }}>{t('simNextPage')}</button>
                  <button type="button" disabled={text.loading} onClick={text.reload}>{t('simReload')}</button>
                </div>
                {text.error !== undefined ? <p className={css.error} role="alert">{t('simReadFailed', { reason: text.error })}</p> : null}
                {text.loading ? <p role="status">{t('simLoadingLog')}</p> : null}
                {text.page !== undefined ? (
                  <div ref={logContainerRef} className={css.logSelectionHost} style={{ '--xl-source-line-start': text.page.offset - 1 } as CSSProperties}>
                    <CodeBlock code={text.page.text} lang="text" lineNumbers showHeader={false} className={css.logCode} copyLabel={t('simCopy')} copiedLabel={t('simCopied')} />
                    {onQuoteLog !== undefined && logSelection !== null ? (
                      <button
                        type="button"
                        className={css.quoteSelectionButton}
                        style={{ left: logSelection.x, top: logSelection.y }}
                        onPointerDown={(event) => { event.preventDefault() }}
                        onClick={quoteSelection}
                      >{t('simQuoteToChat')}</button>
                    ) : null}
                  </div>
                ) : null}
                {quoteFeedback !== undefined ? (
                  <p
                    className={quoteFeedback === 'ok' || quoteFeedback === 'sent' ? css.success : css.error}
                    role={quoteFeedback === 'ok' || quoteFeedback === 'sent' ? 'status' : 'alert'}
                  >{t(QUOTE_FEEDBACK_KEYS[quoteFeedback])}</p>
                ) : null}
                {text.page?.eof === false ? <p className={css.truncated}>{t('simLogPagedOnly')}</p> : null}
              </>
            )}
          </section>
        </>
      )}
      {project !== undefined && runDraft !== undefined ? (
        <dialog
          ref={(dialog) => {
            if (dialog === null || dialog.open) return
            if (typeof dialog.showModal === 'function') dialog.showModal()
            else dialog.setAttribute('open', '')
          }}
          className={css.runDialog}
          aria-labelledby="sim-run-dialog-title"
          onCancel={(event) => {
            event.preventDefault()
            closeRunDialog()
          }}
        >
          <form className={css.runDialogForm} noValidate onSubmit={(event) => { void submitRun(event) }}>
            <div className={css.runDialogHead}>
              <h2 id="sim-run-dialog-title">{t('simJobs')}</h2>
              <p>{t('simRunDialogDescription')}</p>
            </div>
            <div className={css.runField}>
              <label htmlFor="sim-run-name">{t('simTaskName')}</label>
              <input
                id="sim-run-name"
                autoFocus
                aria-describedby="sim-run-name-hint"
                type="text"
                maxLength={120}
                value={runDraft.name}
                placeholder={t('simTaskNamePlaceholder')}
                disabled={pending !== undefined}
                onChange={(event) => { setRunDraft({ ...runDraft, name: event.target.value }) }}
              />
              <small id="sim-run-name-hint">{t('simTaskNameHint')}</small>
            </div>
            <div className={css.runField}>
              <label htmlFor="sim-run-duration">{t('simDurationMsInput')}</label>
              <input
                id="sim-run-duration"
                aria-describedby="sim-run-duration-hint"
                type="number"
                min="0.000001"
                step="0.000001"
                inputMode="decimal"
                value={runDraft.durationMs}
                placeholder={t('simDurationPlaceholder')}
                disabled={pending !== undefined}
                onChange={(event) => { setRunDraft({ ...runDraft, durationMs: event.target.value }) }}
              />
              <small id="sim-run-duration-hint">{t('simDurationMsHint')}</small>
            </div>
            {runDraft.tool === 'verilog' ? (
              <div className={css.runField}>
                <label htmlFor="sim-run-top">{t('simTop')}</label>
                <input
                  id="sim-run-top"
                  aria-describedby="sim-run-top-hint"
                  type="text"
                  value={runDraft.top}
                  placeholder={t('simTopAutoPlaceholder')}
                  disabled={pending !== undefined}
                  onChange={(event) => { setRunDraft({ ...runDraft, top: event.target.value }) }}
                />
                <small id="sim-run-top-hint">{t('simTopAutoHint')}</small>
              </div>
            ) : null}
            <div className={css.runSummary}>
              <span>{t('simRunToolSummary', { tool: runDraft.tool })}</span>
              <span>{t('simRunFilesSummary', { count: included })}</span>
            </div>
            {runError !== undefined ? <p className={css.error} role="alert">{runError}</p> : null}
            <div className={css.runDialogActions}>
              <button type="button" disabled={pending !== undefined} onClick={closeRunDialog}>{t('simCancel')}</button>
              <button type="submit" className={css.runPrimary} disabled={pending !== undefined}>{t('simStart')}</button>
            </div>
          </form>
        </dialog>
      ) : null}
    </div>
  )
}
