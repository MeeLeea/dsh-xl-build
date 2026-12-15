/**
 * Script-executor tests: the shell executor forwards the node's rendered env
 * and stdin to the shell seam, and omits both when the node declares neither.
 */
import { describe, expect, it } from 'vitest'
import type { ShellExecRequest, ShellExecSpec } from '@deepseek-ai/dsh-shell'
import type { WorkflowNode } from '../src/host/workflow/domain.ts'
import { createShellScriptExecutor } from '../src/host/workflow/script-exec.ts'
import type { ScriptShell } from '../src/host/workflow/script-exec.ts'

const NODE: WorkflowNode & { kind: 'script' } = {
  kind: 'script',
  id: 'gen',
  runtime: 'shell',
  command: 'node gen.mjs',
  args: [],
  stdin: 'none',
  env: {},
  artifacts: [],
}

/**
 * A shell seam that records each request and settles with fixed stdout.
 * @param stdout - the text the fake command prints.
 * @returns the seam and the requests it received.
 */
function fakeShell(stdout = 'ok'): { readonly shell: ScriptShell, readonly requests: ShellExecRequest[] } {
  const requests: ShellExecRequest[] = []
  const shell: ScriptShell = {
    resolve(request) {
      requests.push(request)
      const spec: ShellExecSpec = {
        command: request.command,
        workdir: request.workdir ?? process.cwd(),
        timeoutMs: request.timeoutMs ?? 1000,
        onExpiry: request.onExpiry ?? 'kill',
        stdoutMaxBytes: request.stdoutMaxBytes ?? 1024,
        ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
        sandboxPolicy: request.sandboxPolicy,
      }
      return spec
    },
    async execute() {
      return {
        async result() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: 1000,
            stdout: { text: stdout, truncated: false },
            stderr: { text: '', truncated: false },
          }
        },
      }
    },
  }
  return { shell, requests }
}

describe('shell script executor', () => {
  it('forwards rendered env and stdin to the shell request', async () => {
    const { shell, requests } = fakeShell()
    const run = createShellScriptExecutor(shell, '/work')
    const result = await run({
      node: NODE,
      stdin: '{"goal":"ship"}',
      env: { TARGET: 'report.md', MODE: 'fast' },
      timeoutMs: 5000,
      signal: new AbortController().signal,
    })

    expect(result).toEqual({ stdout: 'ok', truncated: false })
    expect(requests[0]).toMatchObject({
      command: 'node gen.mjs',
      workdir: '/work',
      timeoutMs: 5000,
      stdin: '{"goal":"ship"}',
      env: { TARGET: 'report.md', MODE: 'fast' },
    })
  })

  it('omits env and stdin when the node declares neither', async () => {
    const { shell, requests } = fakeShell()
    const run = createShellScriptExecutor(shell, '/work')
    await run({
      node: NODE,
      stdin: '',
      env: {},
      timeoutMs: 5000,
      signal: new AbortController().signal,
    })

    expect(requests[0]).not.toHaveProperty('env')
    expect(requests[0]).not.toHaveProperty('stdin')
  })
})
