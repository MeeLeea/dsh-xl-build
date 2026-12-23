import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AGENT_YML_MAX_BYTES, SOURCE_ROUTE, registerAgentYmlRoutes } from '../src/host/agent-yml-route.ts'
import type { AgentDefinitionLocation } from '../src/host/agents/registry.ts'

type RouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: unknown) => unknown

interface CallResult {
  readonly status: number
  readonly json: () => Record<string, unknown>
  readonly raw: string
}

/** One real definition file in a temp directory, with the stamp the registry would report. */
function makeAgentFile(content: string): { dir: string, path: string, location: AgentDefinitionLocation } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-agent-route-'))
  const path = join(dir, 'reviewer.yml')
  writeFileSync(path, content, 'utf8')
  const stats = statSync(path)
  return {
    dir,
    path,
    location: { origin: 'user', file: 'reviewer.yml', absolutePath: path, mtimeMs: stats.mtimeMs, size: stats.size },
  }
}

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Register the routes on a stub web server and return a call helper over the
 * captured handler. The registry stub resolves every agent id to `location`.
 */
function setup(location: AgentDefinitionLocation | undefined) {
  let handler: RouteHandler | undefined
  const ctx = {
    webServer: {
      register: (route: { handler: RouteHandler }): (() => void) => {
        handler = route.handler
        return () => undefined
      },
    },
  } as unknown as Context
  registerAgentYmlRoutes(ctx, { registry: { locateAgent: () => location } })
  if (handler === undefined) throw new Error('route was not registered')
  return {
    call: async (method: string, url: string, body?: string, owner = true): Promise<CallResult> => {
      const stream = body === undefined ? new Readable({ read() { /* ends immediately */ } }) : Readable.from([Buffer.from(body, 'utf8')])
      const request = stream as unknown as IncomingMessage
      request.method = method
      request.url = url
      let statusCode: number | undefined
      let payload = ''
      const response = {
        setHeader: () => undefined,
        writeHead: (status: number) => { statusCode = status },
        end: (chunk: string) => { payload = chunk },
      } as unknown as ServerResponse
      const peer = owner ? { principal: { kind: 'owner' } } : { principal: { kind: 'client' } }
      await handler(request, response, peer)
      if (statusCode === undefined) throw new Error('the handler sent no response')
      return { status: statusCode, json: () => JSON.parse(payload) as Record<string, unknown>, raw: payload }
    },
  }
}

const DEFINITION = 'id: reviewer\nname: Reviewer\ndescription: Reviews a diff.\nprompt: You review diffs.\n'

describe('agent definition routes', () => {
  it('returns the definition text and its stamp for an owned GET', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    const result = await route.call('GET', `${SOURCE_ROUTE}?agentId=reviewer`)
    expect(result.status).toBe(200)
    expect(result.json()).toEqual({
      file: 'reviewer.yml',
      origin: 'user',
      text: DEFINITION,
      mtimeMs: file.location.mtimeMs,
      size: file.location.size,
    })
  })

  it('rejects a missing agentId and an unresolvable agent', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    expect((await route.call('GET', SOURCE_ROUTE)).status).toBe(400)
    const missing = setup(undefined)
    expect((await missing.call('GET', `${SOURCE_ROUTE}?agentId=ghost`)).status).toBe(404)
    expect((await missing.call('POST', SOURCE_ROUTE, JSON.stringify({ agentId: 'ghost', text: 'x', mtimeMs: 1, size: 1 }))).status).toBe(404)
  })

  it('refuses a peer that is not the owner', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    expect((await route.call('GET', `${SOURCE_ROUTE}?agentId=reviewer`, undefined, false)).status).toBe(403)
    expect((await route.call('POST', SOURCE_ROUTE, JSON.stringify({ agentId: 'reviewer', text: 'x', mtimeMs: 1, size: 1 }), false)).status).toBe(403)
    expect(readFileSync(file.path, 'utf8')).toBe(DEFINITION)
  })

  it('saves a matching draft and reports the new stamp', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    const draft = 'id: reviewer\nname: Senior Reviewer\ndescription: Reviews a diff.\nprompt: You review diffs.\n'
    const result = await route.call('POST', SOURCE_ROUTE, JSON.stringify({
      agentId: 'reviewer', text: draft, mtimeMs: file.location.mtimeMs, size: file.location.size,
    }))
    expect(result.status).toBe(200)
    const payload = result.json()
    expect(payload.origin).toBe('user')
    expect(payload.file).toBe('reviewer.yml')
    expect(payload.issues).toBeUndefined()
    expect(readFileSync(file.path, 'utf8')).toBe(draft)
    expect(payload.mtimeMs).toBe(statSync(file.path).mtimeMs)
  })

  it('refuses a stale draft with 409 instead of overwriting the newer file', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    const result = await route.call('POST', SOURCE_ROUTE, JSON.stringify({
      agentId: 'reviewer', text: 'id: reviewer\nname: Stale\ndescription: x\nprompt: y\n',
      mtimeMs: file.location.mtimeMs - 1_000, size: file.location.size,
    }))
    expect(result.status).toBe(409)
    expect(result.json().code).toBe('stale-version')
    expect(readFileSync(file.path, 'utf8')).toBe(DEFINITION)
  })

  it('still saves an invalid definition but reports the spec issues', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    const broken = 'id: Bad_Name\nname: Bad\ndescription: x\nprompt: y\n'
    const result = await route.call('POST', SOURCE_ROUTE, JSON.stringify({
      agentId: 'reviewer', text: broken, mtimeMs: file.location.mtimeMs, size: file.location.size,
    }))
    expect(result.status).toBe(200)
    const payload = result.json()
    expect(readFileSync(file.path, 'utf8')).toBe(broken)
    expect(typeof payload.issues).toBe('string')
    expect(payload.issues).not.toBe('')
  })

  it('rejects a malformed and an oversized body', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    expect((await route.call('POST', SOURCE_ROUTE, 'not-json')).status).toBe(400)
    expect((await route.call('POST', SOURCE_ROUTE, JSON.stringify({ agentId: 3 }))).status).toBe(400)
    const oversized = JSON.stringify({ agentId: 'reviewer', text: 'x'.repeat(AGENT_YML_MAX_BYTES + 1024), mtimeMs: 1, size: 1 })
    expect((await route.call('POST', SOURCE_ROUTE, oversized)).status).toBe(413)
  })

  it('answers unknown methods with 405', async () => {
    const file = makeAgentFile(DEFINITION)
    directories.push(file.dir)
    const route = setup(file.location)
    expect((await route.call('PUT', SOURCE_ROUTE)).status).toBe(405)
  })
})
