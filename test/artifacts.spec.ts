/**
 * Unit tests for artifact declaration matching: segment wildcards, `**`
 * recursion, hidden entries, the file cap, and pattern rendering.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_NODE_ARTIFACT_FILES, matchArtifactDeclarations, matchArtifactFiles, renderedArtifactDeclarations, renderedArtifactPatterns } from '../src/host/workflow/artifacts.ts'
import { parseWorkflowDocument } from '../src/host/workflow/domain.ts'

/** A run fixture with one agent node and one output node. */
const DOC = parseWorkflowDocument({
  schemaVersion: 1,
  id: 'artifact-chain',
  name: 'Artifact Chain',
  entry: 'start',
  nodes: [
    { kind: 'input', id: 'start', params: [{ name: 'chiplet', required: true }] },
    { kind: 'agent', id: 'worker', agent: 'researcher', task: 't', artifacts: ['{{input.chiplet}}/*.design.md'] },
    { kind: 'script', id: 'sim', runtime: 'shell', command: 'true', artifacts: ['reports/*.log'] },
    { kind: 'output', id: 'done', value: '{{nodes.worker}}' },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'worker', kind: 'flow' },
    { id: 'e2', from: 'worker', to: 'sim', kind: 'flow' },
    { id: 'e3', from: 'sim', to: 'done', kind: 'flow' },
  ],
})

const FRAME = { input: { chiplet: 'demo' }, nodes: {}, edges: {}, memory: '' }

describe('matchArtifactFiles', () => {
  it('matches exact paths and single-segment wildcards', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    writeFileSync(join(cwd, 'top.md'), 'x')
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'a.design.md'), 'x')
    writeFileSync(join(cwd, 'doc', 'b.design.md'), 'x')
    writeFileSync(join(cwd, 'doc', 'notes.txt'), 'x')

    expect(await matchArtifactFiles(cwd, ['top.md'])).toEqual([join(cwd, 'top.md')])
    expect(await matchArtifactFiles(cwd, ['doc/*.design.md'])).toEqual([
      join(cwd, 'doc', 'a.design.md'),
      join(cwd, 'doc', 'b.design.md'),
    ])
  })

  it('matches `**` across directories and a trailing `**` at any depth', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, 'src', 'top', 'deep', 'deeper'), { recursive: true })
    writeFileSync(join(cwd, 'src', 'root.v'), 'x')
    writeFileSync(join(cwd, 'src', 'top', 'mid.v'), 'x')
    writeFileSync(join(cwd, 'src', 'top', 'deep', 'deep.v'), 'x')
    writeFileSync(join(cwd, 'src', 'top', 'deep', 'deeper', 'deepest.v'), 'x')
    writeFileSync(join(cwd, 'outside.v'), 'x')

    expect(await matchArtifactFiles(cwd, ['src/**'])).toEqual([
      join(cwd, 'src', 'root.v'),
      join(cwd, 'src', 'top', 'deep', 'deep.v'),
      join(cwd, 'src', 'top', 'deep', 'deeper', 'deepest.v'),
      join(cwd, 'src', 'top', 'mid.v'),
    ])
    expect(await matchArtifactFiles(cwd, ['**/*.v'])).toEqual([
      join(cwd, 'outside.v'),
      join(cwd, 'src', 'root.v'),
      join(cwd, 'src', 'top', 'deep', 'deep.v'),
      join(cwd, 'src', 'top', 'deep', 'deeper', 'deepest.v'),
      join(cwd, 'src', 'top', 'mid.v'),
    ])
  })

  it('skips hidden entries unless the pattern segment starts with a dot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, '.git'))
    writeFileSync(join(cwd, '.git', 'config'), 'x')
    writeFileSync(join(cwd, 'visible.log'), 'x')
    writeFileSync(join(cwd, '.hidden.log'), 'x')

    expect(await matchArtifactFiles(cwd, ['**'])).toEqual([join(cwd, 'visible.log')])
    expect(await matchArtifactFiles(cwd, ['*.log'])).toEqual([join(cwd, 'visible.log')])
    expect(await matchArtifactFiles(cwd, ['.hidden.log'])).toEqual([join(cwd, '.hidden.log')])
    expect(await matchArtifactFiles(cwd, ['.git/**'])).toEqual([join(cwd, '.git', 'config')])
  })

  it('caps the result and deduplicates overlapping patterns', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, 'batch'))
    for (let i = 0; i < 150; i += 1) writeFileSync(join(cwd, 'batch', `f${String(i).padStart(3, '0')}.log`), 'x')
    const capped = await matchArtifactFiles(cwd, ['batch/**'])
    expect(capped).toHaveLength(MAX_NODE_ARTIFACT_FILES)

    const both = await matchArtifactFiles(cwd, ['batch/*.log', 'batch/**'])
    expect(both.length).toBe(Math.min(150, MAX_NODE_ARTIFACT_FILES))
  })

  it('resolves nothing for missing directories and files', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    expect(await matchArtifactFiles(cwd, ['doc/*.md'])).toEqual([])
    expect(await matchArtifactFiles(cwd, ['ghost.txt'])).toEqual([])
    expect(await matchArtifactFiles(cwd, [])).toEqual([])
  })
})

describe('renderedArtifactPatterns', () => {
  it('renders agent and script declarations and ignores other kinds', () => {
    const worker = DOC.nodes.find((node) => node.id === 'worker')
    const sim = DOC.nodes.find((node) => node.id === 'sim')
    const done = DOC.nodes.find((node) => node.id === 'done')
    expect(worker && renderedArtifactPatterns(worker, FRAME)).toEqual(['demo/*.design.md'])
    expect(sim && renderedArtifactPatterns(sim, FRAME)).toEqual(['reports/*.log'])
    expect(done && renderedArtifactPatterns(done, FRAME)).toEqual([])
  })
})

describe('matchArtifactDeclarations', () => {
  it('attributes each file to the first declaration that matches it, in order', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'a.md'), 'a')
    writeFileSync(join(cwd, 'doc', 'b.md'), 'b')

    const matched = await matchArtifactDeclarations(cwd, [
      { glob: 'doc/b.md', title: 'B doc', summary: 'read me', role: 'handoff' },
      { glob: 'doc/*.md', role: 'inplace' },
    ])
    expect(matched.map((entry) => entry.path)).toEqual([
      join(cwd, 'doc', 'b.md'),
      join(cwd, 'doc', 'a.md'),
    ])
    expect(matched[0]).toMatchObject({ role: 'handoff', title: 'B doc', summary: 'read me' })
    expect(matched[1]).toMatchObject({ role: 'inplace' })
    expect(matched[1]?.path).toBe(join(cwd, 'doc', 'a.md'))
  })

  it('skips draft declarations entirely', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'a.md'), 'a')
    writeFileSync(join(cwd, 'doc', 'b.md'), 'b')

    const matched = await matchArtifactDeclarations(cwd, [
      { glob: 'doc/a.md', role: 'draft' },
      { glob: 'doc/*.md', role: 'handoff' },
    ])
    expect(matched.map((entry) => entry.role)).toEqual(['handoff', 'handoff'])
    expect(matched.map((entry) => entry.path)).toEqual([
      join(cwd, 'doc', 'a.md'),
      join(cwd, 'doc', 'b.md'),
    ])
  })

  it('caps the result across declarations without re-counting a claimed file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-artifacts-'))
    mkdirSync(join(cwd, 'batch'))
    for (let i = 0; i < 150; i += 1) writeFileSync(join(cwd, 'batch', `f${String(i).padStart(3, '0')}.log`), 'x')
    const matched = await matchArtifactDeclarations(cwd, [
      { glob: 'batch/*.log', role: 'handoff' },
      { glob: 'batch/**', role: 'inplace' },
    ])
    expect(matched).toHaveLength(MAX_NODE_ARTIFACT_FILES)
    expect(new Set(matched.map((entry) => entry.path)).size).toBe(MAX_NODE_ARTIFACT_FILES)
  })
})

describe('renderedArtifactDeclarations', () => {
  it('renders object-form globs, titles, and summaries against the frame', () => {
    const objectDoc = parseWorkflowDocument({
      schemaVersion: 1,
      id: 'object-decl',
      name: 'Object Decl',
      entry: 'start',
      nodes: [
        { kind: 'input', id: 'start', params: [{ name: 'chiplet', required: true }] },
        {
          kind: 'agent',
          id: 'worker',
          agent: 'researcher',
          task: 't',
          artifacts: [{ glob: '{{input.chiplet}}/*.md', title: '{{input.chiplet}} design', summary: 'read', role: 'inplace' }],
        },
        { kind: 'output', id: 'done', value: '{{nodes.worker}}' },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'worker', kind: 'flow' },
        { id: 'e2', from: 'worker', to: 'done', kind: 'flow' },
      ],
    })
    const worker = objectDoc.nodes.find((node) => node.id === 'worker')
    expect(worker && renderedArtifactDeclarations(worker, FRAME)).toEqual([
      { glob: 'demo/*.md', title: 'demo design', summary: 'read', role: 'inplace' },
    ])
  })
})
