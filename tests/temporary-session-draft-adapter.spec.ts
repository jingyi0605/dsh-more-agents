import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createTemporarySessionDraftAdapter,
  supportsTemporarySessionQuote,
} from '../src/dsh-capabilities/client/temporary-session-draft-adapter.js'

test('uses native insertQuote when available and never submits', async () => {
  const calls: string[] = []
  let persisted = 0
  let focused = 0
  let submitted = 0
  const context = {
    sessions: { scope: (id: string) => (id === 's-1' ? { id } : undefined) },
    conversation: {
      input: {
        for: () => ({
          state: { getSnapshot: () => ({ phase: 'plain', draftRev: 2 }) },
          insertQuote: (text: string, summary?: { label: string }) => {
            calls.push(`quote:${text}:${summary?.label ?? ''}`)
            return true
          },
          actions: { persistDraft: () => { persisted += 1 } },
          focus: () => { focused += 1 },
          submit: () => { submitted += 1 },
        }),
      },
    },
  }
  assert.equal(supportsTemporarySessionQuote(context), true)
  const adapter = createTemporarySessionDraftAdapter(context)
  const result = await adapter.insertQuoteIntoSession('s-1', 'hello world', {
    summary: { label: 'Quote', title: 'Main', body: 'hello world' },
  })
  assert.deepEqual(result, { ok: true, mode: 'quote' })
  assert.deepEqual(calls, ['quote:hello world:Quote'])
  assert.equal(persisted, 1)
  assert.equal(focused, 1)
  assert.equal(submitted, 0)
})

test('falls back to non-destructive Markdown blockquote insertion when insertQuote is absent', async () => {
  let insertedText = ''
  let insertedSpan: { start: number; end: number; draftRev: number } | undefined
  let persisted = 0
  const context = {
    sessions: { scope: () => ({ id: 'parent' }) },
    conversation: {
      input: {
        for: () => ({
          state: { getSnapshot: () => ({ phase: 'plain', draftRev: 5 }) },
          actions: {
            captureInsertion: () => ({ start: 2, end: 10, draftRev: 5 }),
            insertText: (text: string, span: { start: number; end: number; draftRev: number }) => {
              insertedText = text
              insertedSpan = span
              return true
            },
            persistDraft: () => { persisted += 1 },
          },
          focus: () => undefined,
        }),
      },
    },
  }
  const adapter = createTemporarySessionDraftAdapter(context)
  const result = await adapter.insertQuoteIntoSession('parent', 'line A\nline B')
  assert.deepEqual(result, { ok: true, mode: 'text' })
  assert.equal(insertedText, '\n\n> line A\n> line B\n\n')
  // Must insert at selection.end without replacing selected text [2..10].
  assert.deepEqual(insertedSpan, { start: 10, end: 10, draftRev: 5 })
  assert.equal(persisted, 1)
})

test('rejects archived or busy-submitting parent sessions without mutating drafts', async () => {
  const archivedContext = {
    sessions: { scope: () => ({ id: 'archived-1' }) },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: ['archived-1'] }) } },
    conversation: { input: { for: () => { throw new Error('must not touch archived input') } } },
  }
  const archivedRes = await createTemporarySessionDraftAdapter(archivedContext).insertQuoteIntoSession('archived-1', 'text')
  assert.equal(archivedRes.ok, false)
  if (!archivedRes.ok) assert.equal(archivedRes.reason, 'target-archived')

  const busyContext = {
    sessions: { scope: () => ({ id: 'busy-1' }) },
    conversation: {
      input: {
        for: () => ({
          state: { getSnapshot: () => ({ phase: 'submitting', draftRev: 1 }) },
          insertQuote: () => { throw new Error('must not mutate while submitting') },
        }),
      },
    },
  }
  const busyRes = await createTemporarySessionDraftAdapter(busyContext).insertQuoteIntoSession('busy-1', 'text')
  assert.equal(busyRes.ok, false)
  if (!busyRes.ok) assert.equal(busyRes.reason, 'busy-submitting')
})

test('waits for canInsertReferences readiness and inserts native @session reference chip before quote', async () => {
  let checks = 0
  const addedRefs: Array<{ readonly source: string; readonly ref: string; readonly label: string; readonly appearance: string }> = []
  const quotes: string[] = []
  let persisted = 0
  const context = {
    sessions: { scope: (id: string) => (id === 'temp-1' ? { id } : undefined) },
    conversation: {
      input: {
        for: () => ({
          state: { getSnapshot: () => ({ phase: 'plain', draftRev: 0 }) },
          canInsertReferences: () => {
            checks += 1
            return checks >= 3
          },
          addReferences: (refs: Array<{ readonly source: string; readonly ref: string; readonly label: string; readonly appearance: string }>) => {
            addedRefs.push(...refs)
            return true
          },
          insertQuote: (text: string) => {
            quotes.push(text)
            return true
          },
          actions: { persistDraft: () => { persisted += 1 } },
          focus: () => undefined,
        }),
      },
    },
  }
  const adapter = createTemporarySessionDraftAdapter(context)
  const outcome = await adapter.insertQuoteIntoSession('temp-1', 'quoted snippet', {
    sessionReference: { sessionId: 'parent-1', label: '对话测试' },
    waitTimeoutMs: 1_000,
  })
  assert.deepEqual(outcome, { ok: true, mode: 'quote', referenceInserted: true })
  assert.equal(checks >= 3, true)
  assert.equal(addedRefs.length, 1)
  assert.equal(addedRefs[0]?.source, 'reference')
  assert.equal(addedRefs[0]?.appearance, 'session')
  assert.equal(addedRefs[0]?.label, '对话测试')
  assert.match(addedRefs[0]?.ref ?? '', /^@\[对话测试\]\(dsh-session:[A-Za-z0-9_-]+\)$/u)
  assert.deepEqual(quotes, ['quoted snippet'])
  assert.equal(persisted, 1)

  // Direct standalone @session reference insertion works for bidirectional recall.
  const citeOutcome = await adapter.insertSessionReferenceIntoSession('temp-1', {
    sessionId: 'parent-1',
    label: '对话测试',
  })
  assert.deepEqual(citeOutcome, { ok: true, mode: 'reference', referenceInserted: true })
  assert.equal(addedRefs.length, 2)
})
