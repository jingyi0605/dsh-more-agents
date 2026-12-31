import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildTemporarySessionQuoteSummary,
  deriveTemporarySessionTitle,
  formatFallbackQuote,
  normalizeTemporarySessionTitle,
  type TemporarySessionRecord,
} from '../src/shared/contracts/temporary-session.js'
import {
  FileTemporarySessionStore,
  resolveTemporarySessionsFilePath,
} from '../src/host/temporary-sessions/store.js'

function makeRecord(overrides: Partial<TemporarySessionRecord> = {}): TemporarySessionRecord {
  return {
    sessionId: 'temp-1',
    parentSessionId: 'parent-1',
    workspaceId: 'ws-1',
    cwd: '/tmp/project',
    title: 'Investigate bug',
    clientId: 'client-1',
    isOpen: true,
    inheritedAdapterId: 'claude-code',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-temp-sessions-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('derives clean titles and fallback quotes from selected text', () => {
  assert.equal(deriveTemporarySessionTitle('```ts\nconst x = 1\n```\n**Fix** `auth` flow  now'), 'Fix auth flow now')
  assert.equal(deriveTemporarySessionTitle('   \n\t  ', '临时会话'), '临时会话')
  assert.equal(deriveTemporarySessionTitle('这是一段超过二十四个字符的测试选中文本内容用于截断验证', '临时会话', 10), '这是一段超过二十四个…')
  assert.equal(normalizeTemporarySessionTitle('  Rename   me  '), 'Rename me')
  assert.equal(normalizeTemporarySessionTitle('   '), undefined)
  assert.equal(formatFallbackQuote('line 1\n\nline 2'), '> line 1\n>\n> line 2\n\n')
  assert.deepEqual(
    buildTemporarySessionQuoteSummary('hello\nworld', { label: 'Quote', title: 'Main' }),
    { label: 'Quote', title: 'Main', body: 'hello world' },
  )
})

test('persists records atomically with clientId idempotency and deletingAt fencing', async () => {
  await withTempDir(async (stateDir) => {
    let clock = 2_000
    const store = new FileTemporarySessionStore({ stateDirectory: stateDir, now: () => ++clock })

    const first = await store.insertIdempotent(makeRecord({ sessionId: 'temp-1', clientId: 'cid-1', createdAt: 1_000, updatedAt: 1_000 }))
    assert.equal(first.duplicate, false)

    const dup = await store.insertIdempotent(makeRecord({ sessionId: 'temp-2', clientId: 'cid-1', createdAt: 1_500, updatedAt: 1_500 }))
    assert.equal(dup.duplicate, true)
    assert.equal(dup.record.sessionId, 'temp-1')

    const updated = await store.update('temp-1', { title: 'Updated Title', isOpen: false })
    assert.equal(updated?.title, 'Updated Title')
    assert.equal(updated?.isOpen, false)

    const fenced = await store.markDeleting('temp-1')
    assert.equal(typeof fenced?.deletingAt, 'number')
    assert.equal(fenced?.isOpen, false)
    assert.equal(await store.update('temp-1', { title: 'Should Fail' }), undefined)

    const listed = await store.list('parent-1')
    assert.equal(listed.items.length, 0)
    assert.deepEqual(listed.allHiddenSessionIds, ['temp-1'])

    const removed = await store.remove('temp-1')
    assert.equal(removed?.sessionId, 'temp-1')
    assert.deepEqual((await store.list()).allHiddenSessionIds, [])
  })
})

test('serializes concurrent writes without losing records', async () => {
  await withTempDir(async (stateDir) => {
    const store = new FileTemporarySessionStore({ stateDirectory: stateDir })
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.insertIdempotent(makeRecord({
          sessionId: `temp-${idx}`,
          clientId: `cid-${idx}`,
          createdAt: 1_000 + idx,
          updatedAt: 1_000 + idx,
        })),
      ),
    )
    const listed = await store.list('parent-1')
    assert.equal(listed.items.length, 12)
    assert.equal(listed.items[0]?.sessionId, 'temp-11')
  })
})

test('backs up corrupt JSON files and resets cleanly instead of crashing', async () => {
  await withTempDir(async (stateDir) => {
    const filePath = resolveTemporarySessionsFilePath(stateDir)
    await writeFile(filePath, '{ not-valid-json', 'utf8')

    const store = new FileTemporarySessionStore({ stateDirectory: stateDir, now: () => 9_999 })
    const listed = await store.list()
    assert.deepEqual(listed.items, [])

    const files = await readdir(stateDir)
    assert.equal(files.some((name) => name.startsWith('temporary-sessions.json.corrupt.')), true)

    await store.insertIdempotent(makeRecord({ sessionId: 'temp-fresh', clientId: 'cid-fresh' }))
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as { version: number; items: TemporarySessionRecord[] }
    assert.equal(persisted.version, 1)
    assert.deepEqual(persisted.items.map((item) => item.sessionId), ['temp-fresh'])
  })
})

test('prunes stale entries whose underlying sessions no longer exist', async () => {
  await withTempDir(async (stateDir) => {
    const store = new FileTemporarySessionStore({ stateDirectory: stateDir })
    await store.insertIdempotent(makeRecord({ sessionId: 'temp-alive', clientId: 'c1' }))
    await store.insertIdempotent(makeRecord({ sessionId: 'temp-gone', clientId: 'c2' }))

    const pruned = await store.pruneMissing((id) => id === 'temp-alive')
    assert.deepEqual(pruned, ['temp-gone'])
    assert.deepEqual((await store.list()).items.map((item) => item.sessionId), ['temp-alive'])
  })
})
