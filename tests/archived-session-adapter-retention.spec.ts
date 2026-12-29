import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { FeatureRegistry } from '../data/build/dist/features/index.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import {
  CODINGNS_CLI_SESSION_REMOVED_EVENT,
  CODINGNS_CLI_SESSION_RESTORED_EVENT,
  CodingNsCliSessionStore,
} from '../data/build/dist/host/cli-adapters/session-store.js'
import { createArchivedSessionAdapterBackfill } from '../data/build/dist/host/cli-adapters/archived-session-backfill.js'

test('api-session/removed (memory eviction) preserves sessionStore bindings while permanent removal/restore syncs them', async () => {
  const bus = new EventEmitter()
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  sessionStore.upsert('archived-antigravity', {
    adapterId: 'antigravity',
    providerSessionId: 'conv-1',
    cwd: '/work/demo',
    status: 'idle',
  })
  const registry = new CodingNsCliAdapterRegistry([], undefined, { sessionStore })
  const features = new FeatureRegistry({
    rpc: table,
    events: {
      on: (name: string, listener: (...args: unknown[]) => void) => {
        bus.on(name, listener)
        return () => { bus.off(name, listener) }
      },
      emit: (name: string, ...args: unknown[]) => bus.emit(name, ...args),
    },
  } as never)
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    const adapterMapRoute = table.resolve('cli/session/adapter-map')
    assert.ok(adapterMapRoute !== null)

    // Simulates DSH emitting api-session/removed when ArchivedSessionAutoEvictor evicts a live handle.
    bus.emit('api-session/removed', 'archived-antigravity')
    assert.equal(sessionStore.get('archived-antigravity')?.adapterId, 'antigravity')
    assert.deepEqual(
      await adapterMapRoute.handler(adapterMapRoute.action, {}),
      [{ sessionId: 'archived-antigravity', adapterId: 'antigravity' }],
    )

    // Explicit permanent deletion / move-to-trash event removes the record.
    const savedRecord = sessionStore.get('archived-antigravity')!
    bus.emit(CODINGNS_CLI_SESSION_REMOVED_EVENT, 'archived-antigravity')
    assert.equal(sessionStore.get('archived-antigravity'), undefined)
    assert.deepEqual(await adapterMapRoute.handler(adapterMapRoute.action, {}), [])

    // Restoring from Trash re-inserts the record into sessionStore.
    bus.emit(CODINGNS_CLI_SESSION_RESTORED_EVENT, savedRecord)
    assert.equal(sessionStore.get('archived-antigravity')?.adapterId, 'antigravity')
    assert.equal(sessionStore.get('archived-antigravity')?.providerSessionId, 'conv-1')
    assert.deepEqual(
      await adapterMapRoute.handler(adapterMapRoute.action, {}),
      [{ sessionId: 'archived-antigravity', adapterId: 'antigravity' }],
    )
  } finally {
    await features.disable('cliAdapters')
  }
})

test('cli/session/adapter-map passively backfills wiped archived sessions once and caches native misses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-archived-backfill-'))
  try {
    const zstdPath = join(root, 'archived-zstd.v4.jsonl.zstd')
    const zstdLines = [
      JSON.stringify({ type: 'header', header: { version: 4, id: 'archived-zstd', cwd: '/work/zstd', isSeeded: false } }),
      JSON.stringify({ type: 'model/selection', data: { provider: 'codingns-cli-codex', model: 'gpt-5' } }),
    ].join('\n') + '\n'
    await writeFile(zstdPath, zstdCompressSync(Buffer.from(zstdLines)))

    const observeCalls = new Map<string, number>()
    let disposedCount = 0
    const archivedIds = [
      'archived-agy',
      'archived-switched',
      'archived-fork',
      'archived-zstd',
      'archived-native',
    ]

    const dshContext = {
      get(name: string): unknown {
        if (name === 'workspaceRegistry') {
          return {
            archivedSessionIds: archivedIds,
            list: () => [],
            unarchiveSession: async () => undefined,
            unpinSession: async () => undefined,
          }
        }
        if (name === 'sessionQuery') {
          return {
            observeSession: async (sessionId: string, options?: { projectionMode?: string }) => {
              assert.equal(options?.projectionMode, 'none')
              observeCalls.set(sessionId, (observeCalls.get(sessionId) ?? 0) + 1)
              const makeObs = (header: Record<string, unknown>, events: unknown[]) => ({
                header,
                events,
                [Symbol.dispose]() { disposedCount += 1 },
              })
              if (sessionId === 'archived-agy') {
                return makeObs(
                  { id: sessionId, cwd: '/work/agy', isSeeded: false },
                  [{ type: 'model/selection', data: { provider: 'codingns-cli-antigravity', model: 'gemini' } }],
                )
              }
              if (sessionId === 'archived-switched') {
                return makeObs(
                  { id: sessionId, cwd: '/work/switched', isSeeded: false },
                  [
                    { type: 'model/selection', data: { provider: 'codingns-cli-codex', model: 'gpt-5' } },
                    { type: 'model/selection', data: { provider: 'codingns-cli-claude-code', model: 'claude' } },
                  ],
                )
              }
              if (sessionId === 'archived-fork') {
                return makeObs(
                  { id: sessionId, cwd: '/work/fork', isSeeded: true, parentSession: 'archived-parent' },
                  [],
                )
              }
              if (sessionId === 'archived-parent') {
                return makeObs(
                  { id: sessionId, cwd: '/work/fork', isSeeded: false },
                  [{ type: 'model/selection', data: { provider: 'codingns-cli-zcode', model: 'glm' } }],
                )
              }
              if (sessionId === 'archived-native') {
                return makeObs(
                  { id: sessionId, cwd: '/work/native', isSeeded: false },
                  [{ type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } }],
                )
              }
              throw new Error(`not in sessionQuery: ${sessionId}`)
            },
          }
        }
        if (name === 'sessionPersistence') {
          return {
            stat: async (id: string) => id === 'archived-zstd'
              ? { location: { kind: 'file', path: zstdPath } }
              : undefined,
          }
        }
        return undefined
      },
    }

    const sessionStore = new CodingNsCliSessionStore()
    const table = new CodingNsRpcTable()
    const registry = new CodingNsCliAdapterRegistry([], undefined, { sessionStore })
    const features = new FeatureRegistry({
      rpc: table,
      dshContext,
    } as never)
    features.register(createCliAdaptersFeature({ registry }))
    await features.start('cliAdapters')

    try {
      const adapterMapRoute = table.resolve('cli/session/adapter-map')
      assert.ok(adapterMapRoute !== null)

      const first = await adapterMapRoute.handler(adapterMapRoute.action, {}) as Array<{ sessionId: string; adapterId: string }>
      const byId = new Map(first.map((row) => [row.sessionId, row.adapterId]))
      assert.equal(byId.get('archived-agy'), 'antigravity')
      assert.equal(byId.get('archived-switched'), 'claude-code')
      assert.equal(byId.get('archived-fork'), 'zcode')
      assert.equal(byId.get('archived-zstd'), 'codex')
      assert.equal(byId.has('archived-native'), false)
      assert.equal(sessionStore.get('archived-agy')?.status, 'archived')
      assert.equal(sessionStore.get('archived-switched')?.status, 'archived')
      assert.equal(sessionStore.get('archived-fork')?.status, 'archived')
      assert.equal(sessionStore.get('archived-zstd')?.status, 'archived')
      // Passive observation leases must be disposed immediately.
      assert.equal(disposedCount, 5)

      // Calling adapter-map again must NOT re-scan any already inspected archived session.
      const callsBeforeSecond = new Map(observeCalls)
      await adapterMapRoute.handler(adapterMapRoute.action, {})
      assert.deepEqual(observeCalls, callsBeforeSecond)
    } finally {
      await features.disable('cliAdapters')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('archived backfill does not override a session explicitly switched back to native DSH', async () => {
  const sessionStore = new CodingNsCliSessionStore()
  const dshContext = {
    get(name: string): unknown {
      if (name === 'workspaceRegistry') {
        return {
          archivedSessionIds: ['switched-back-dsh'],
          list: () => [],
          unarchiveSession: async () => undefined,
          unpinSession: async () => undefined,
        }
      }
      if (name === 'sessionQuery') {
        return {
          readSession: async () => ({
            header: { id: 'switched-back-dsh', isSeeded: false },
            events: [
              { type: 'model/selection', data: { provider: 'codingns-cli-codex', model: 'gpt-5' } },
              { type: 'model/selection', data: { provider: 'codingns-cli-claude-code', model: 'claude' } },
              { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
            ],
          }),
        }
      }
      return undefined
    },
  }

  const backfill = createArchivedSessionAdapterBackfill({ dshContext, sessionStore })
  try {
    await backfill.syncNow()
    assert.equal(sessionStore.get('switched-back-dsh'), undefined)
  } finally {
    backfill.dispose()
  }
})
