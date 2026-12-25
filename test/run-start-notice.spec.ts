import { describe, expect, it } from 'vitest'
import { runStartNoticeText } from '../src/host/workflow/notice.ts'

describe('runStartNoticeText', () => {
  const runId = '24f46c9d-653e-4ebb-8648-9b93cdeef2f4'

  it('names the run and its workflow as started', () => {
    const [headline] = runStartNoticeText('rtl-chip-pipeline', runId, false).split('\n')
    expect(headline).toBe(`xl-build run ${runId} started — workflow rtl-chip-pipeline.`)
  })

  it('marks a retried run as resumed', () => {
    const [headline] = runStartNoticeText('rtl-chip-pipeline', runId, true).split('\n')
    expect(headline).toBe(`xl-build run ${runId} resumed — workflow rtl-chip-pipeline.`)
  })

  it('tells the woken session to reply with nothing and do no work', () => {
    const text = runStartNoticeText('rtl-chip-pipeline', runId, false)
    expect(text).toContain('no reply is needed. End your turn now without sending any message to the user.')
    expect(text).toContain("Do not investigate the workspace, call tools, or start the run's work yourself")
    expect(text).toContain('the outcome arrives as a separate notification when the run settles.')
  })
})
