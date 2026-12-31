import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_CODINGNS_SETTINGS, type CodingNsSettings } from '../src/shared/contracts/config.js'
import type { CodingNsCliSessionConfig, CodingNsCliSessionRecord } from '../src/shared/contracts/cli-adapter.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import { TemporarySessionError } from '../src/shared/contracts/temporary-session.js'
import { TemporarySessionService } from '../src/host/temporary-sessions/service.js'
import { createTemporarySessionsFeature } from '../src/host/features/temporary-sessions.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'

function createTestResources() {
  const disposers: Array<() => void | Promise<void>> = []
  return {
    add(disposer: () => void | Promise<void>) { disposers.push(disposer) },
    async dispose() {
      for (const fn of disposers.reverse()) await fn()
    },
  }
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-temp-svc-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createFakeDshContext(options: {
  readonly workspaces?: Array<{
    readonly id: string
    readonly path: string
    readonly sessionIds: string[]
    readonly attachSession?: (id: string) => Promise<void>
  }>
  readonly onCreate?: (req: { readonly workspaceId?: string; readonly cwd?: string }) => Promise<{ readonly sessionId: string }>
  readonly onRename?: (req: { readonly sessionId: string; readonly title: string }) => Promise<void>
  readonly onSelectModel?: (req: { readonly sessionId: string; readonly provider: string; readonly model: string; readonly reasoningEffort?: string }) => Promise<void>
  readonly onCancel?: (req: { readonly sessionId: string }) => unknown
  readonly connection?: unknown
} = {}) {
  const workspaces = options.workspaces ?? [{
    id: 'ws-1',
    path: '/repo/app',
    sessionIds: ['parent-1'],
    attachSession: async function (this: { sessionIds: string[] }, id: string) {
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
    },
  }]
  const services: Record<string, unknown> = {
    workspaceRegistry: {
      list: () => workspaces,
      defaultWorkspaceId: workspaces[0]?.id,
      archivedSessionIds: [],
    },
    sessionController: {
      create: options.onCreate ?? (async () => ({ sessionId: 'temp-1' })),
      rename: options.onRename ?? (async () => undefined),
      selectModel: options.onSelectModel ?? (async () => undefined),
      cancel: options.onCancel ?? (async () => undefined),
    },
    // Mimics real DSH workingDirectory.get(session) which checks `'readonlyView' in session` and throws on strings.
    workingDirectory: {
      get: (session: unknown) => {
        if (typeof session !== 'object' || session === null || !('readonlyView' in session)) {
          throw new TypeError(`Cannot use 'in' operator to search for 'readonlyView' in ${String(session)}`)
        }
        return (session as { readonly header?: { readonly cwd?: string } }).header?.cwd
      },
    },
    ...(options.connection === undefined ? {} : { connection: options.connection }),
  }
  return {
    get: (name: string) => services[name],
    workspaces,
  }
}

test('creates temporary session inheriting enabled external Agent config and falls back when disabled', async () => {
  await withTempDir(async (stateDirectory) => {
    let createdIndex = 0
    const createRequests: Array<{ readonly workspaceId?: string; readonly cwd?: string }> = []
    const setConfigs = new Map<string, CodingNsCliSessionConfig>()
    const selectedModels: Array<{ sessionId: string; provider: string; model: string }> = []
    const dshContext = createFakeDshContext({
      onCreate: async (req) => {
        createRequests.push(req)
        createdIndex += 1
        return { sessionId: `temp-${createdIndex}` }
      },
      onSelectModel: async (req) => {
        selectedModels.push({ sessionId: req.sessionId, provider: req.provider, model: req.model })
      },
    })
    let settings: CodingNsSettings = {
      ...DEFAULT_CODINGNS_SETTINGS,
      agentAdapters: { 'claude-code': true, codex: false },
    }
    const parentConfigs = new Map<string, CodingNsCliSessionConfig>([
      ['parent-1', { adapterId: 'claude-code', modelId: 'sonnet', effortId: 'high', translationEnabled: true }],
    ])

    const service = new TemporarySessionService({
      stateDirectory,
      dshContext,
      nativeSessions: {
        available: true,
        supportsEvents: false,
        store: undefined,
        controller: undefined,
        get: () => undefined,
        list: () => [],
        listRemote: async () => [],
        ensure: async () => null,
        flush: async () => undefined,
        subscribe: () => () => undefined,
        modelSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }),
      },
      readSettings: () => settings,
      getCliSessionConfig: async (id) => parentConfigs.get(id) ?? setConfigs.get(id),
      setCliSessionConfig: async (id, config) => {
        setConfigs.set(id, config)
        return config
      },
    })

    // 1. Enabled external adapter is inherited cleanly.
    const first = await service.create({
      parentSessionId: 'parent-1',
      selectedText: 'Check why auth middleware skips refresh',
      clientId: 'cid-1',
    })
    assert.equal(first.duplicate, false)
    assert.equal(first.record.sessionId, 'temp-1')
    assert.equal(first.record.cwd, '/repo/app')
    assert.equal(first.inheritedConfig.adapterId, 'claude-code')
    assert.equal(first.inheritedConfig.modelId, 'sonnet')
    // Must bind to parent's workspace via `workspaceId` (never passing both `workspaceId` and `cwd`).
    assert.deepEqual(createRequests, [{ workspaceId: 'ws-1' }])
    assert.equal(setConfigs.get('temp-1')?.adapterId, 'claude-code')

    // 2. Duplicate clientId is idempotent and does not call sessionController.create again.
    const dup = await service.create({
      parentSessionId: 'parent-1',
      selectedText: 'Check why auth middleware skips refresh',
      clientId: 'cid-1',
    })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.record.sessionId, 'temp-1')
    assert.equal(createdIndex, 1)

    // 3. Disabled external adapter falls back to DSH native + native model selection.
    parentConfigs.set('parent-1', { adapterId: 'codex', modelId: 'gpt-5' })
    const second = await service.create({
      parentSessionId: 'parent-1',
      selectedText: 'Verify fallback',
      clientId: 'cid-2',
    })
    assert.equal(second.record.sessionId, 'temp-2')
    assert.equal(second.inheritedConfig.adapterId, 'dsh')
    assert.deepEqual(selectedModels, [{ sessionId: 'temp-2', provider: 'deepseek', model: 'deepseek-reasoner' }])

    // 4. Rejects nesting & remote virtual sessions.
    await assert.rejects(
      () => service.create({ parentSessionId: 'temp-1', selectedText: 'nested', clientId: 'cid-3' }),
      (error: unknown) => error instanceof TemporarySessionError && error.code === 'TEMP_SESSION_NESTING_FORBIDDEN',
    )
    await assert.rejects(
      () => service.create({ parentSessionId: createVirtualSessionId('win', 's1'), selectedText: 'remote', clientId: 'cid-4' }),
      (error: unknown) => error instanceof TemporarySessionError && error.code === 'TEMP_SESSION_REMOTE_UNSUPPORTED',
    )
  })
})

test('promotes temporary session to regular workspace session and detaches from parent deletion cascade', async () => {
  await withTempDir(async (stateDirectory) => {
    let idx = 0
    const renamed: Array<{ sessionId: string; title: string }> = []
    const deletedDshIds: string[] = []
    const dshContext = createFakeDshContext({
      onCreate: async () => ({ sessionId: `temp-${++idx}` }),
      onRename: async (req) => { renamed.push(req) },
    })

    const service = new TemporarySessionService({
      stateDirectory,
      dshContext,
      deleteDshSession: async (id) => {
        deletedDshIds.push(id)
        return 'deleted'
      },
    })

    const promotedTarget = await service.create({
      parentSessionId: 'parent-1',
      selectedText: 'Keep this discussion',
      clientId: 'cid-keep',
    })
    const childToCascade = await service.create({
      parentSessionId: 'parent-1',
      selectedText: 'Throwaway side question',
      clientId: 'cid-drop',
    })

    await service.update({ sessionId: promotedTarget.record.sessionId, title: 'Architecture Deep Dive' })
    const promoted = await service.promote({ sessionId: promotedTarget.record.sessionId })
    assert.deepEqual(promoted, {
      sessionId: 'temp-1',
      workspaceId: 'ws-1',
      title: 'Architecture Deep Dive',
    })
    // Session is attached to workspace ws-1 and removed from temporary-sessions store.
    assert.equal(dshContext.workspaces[0]?.sessionIds.includes('temp-1'), true)
    assert.equal(renamed.some((item) => item.sessionId === 'temp-1' && item.title === 'Architecture Deep Dive'), true)
    assert.deepEqual((await service.list('parent-1')).items.map((item) => item.sessionId), ['temp-2'])

    // Deleting parent-1 cascades ONLY to temp-2, NOT promoted temp-1.
    const cascadeResults = await service.cascadeDeleteByParent('parent-1')
    assert.equal(cascadeResults.length, 1)
    assert.equal(cascadeResults[0]?.sessionId, childToCascade.record.sessionId)
    assert.deepEqual(deletedDshIds, ['temp-2'])
    assert.deepEqual((await service.list()).allHiddenSessionIds, [])
  })
})

test('preserves temporary session when workspace attachSession fails during promote', async () => {
  await withTempDir(async (stateDirectory) => {
    const dshContext = createFakeDshContext({
      workspaces: [{
        id: 'ws-1',
        path: '/repo/app',
        sessionIds: ['parent-1'],
        attachSession: async () => { throw new Error('disk full') },
      }],
    })
    const service = new TemporarySessionService({ stateDirectory, dshContext })
    await service.create({ parentSessionId: 'parent-1', selectedText: 'Test', clientId: 'cid-1' })

    await assert.rejects(
      () => service.promote({ sessionId: 'temp-1' }),
      (error: unknown) => error instanceof TemporarySessionError && error.code === 'TEMP_SESSION_PROMOTE_FAILED',
    )
    assert.deepEqual((await service.list('parent-1')).items.map((item) => item.sessionId), ['temp-1'])
  })
})

test('handles immediate delete, busy restart-queue delete, and owner-only RPC enforcement', async () => {
  await withTempDir(async (stateDirectory) => {
    let idx = 0
    const cancelled: string[] = []
    const ownerPeer = { principal: { id: 'owner-1', kind: 'owner' } }
    const otherPeer = { principal: { id: 'guest-1', kind: 'relay' } }
    const dshContext = createFakeDshContext({
      onCreate: async () => ({ sessionId: `temp-${++idx}` }),
      // Matches DSH 0.4.0-rc.2 where `sessionController.cancel` returns synchronously (non-Promise).
      onCancel: (req) => {
        cancelled.push(req.sessionId)
        return { accepted: true }
      },
      connection: { browserPeer: ownerPeer },
    })
    const rpc = new CodingNsRpcTable()
    let nextDeleteMode: 'immediate' | 'restart-replay' = 'immediate'
    rpc.register('sessionDeletion', async (action, payload) => {
      const rec = payload as { sessionId?: string; mode?: string }
      if (action === 'prepare') {
        return { sessionId: rec.sessionId, mode: nextDeleteMode, prepareToken: 'tok-1' }
      }
      if (action === 'commit') {
        return { status: rec.mode === 'restart-replay' ? 'queued' : 'completed' }
      }
      return undefined
    })

    const resources = createTestResources()
    const feature = createTemporarySessionsFeature({ stateDirectory })
    await feature.start({
      services: { rpc, dshContext: dshContext as never },
      resources,
    } as never)

    try {
      const createTarget = rpc.resolve('temporarySessions/create')!
      const deleteTarget = rpc.resolve('temporarySessions/delete')!
      const listTarget = rpc.resolve('temporarySessions/list')!

      await createTarget.handler(createTarget.action, {
        parentSessionId: 'parent-1',
        selectedText: 'First',
        clientId: 'c1',
      })
      await createTarget.handler(createTarget.action, {
        parentSessionId: 'parent-1',
        selectedText: 'Second',
        clientId: 'c2',
      })

      // Non-owner delete is forbidden, while authenticated Host owner may delete over both localhost and LAN.
      await assert.rejects(
        () => deleteTarget.handler(deleteTarget.action, { sessionId: 'temp-1' }, { peer: otherPeer, localRequest: true }),
        (error: unknown) => error instanceof TemporarySessionError && error.code === 'TEMP_SESSION_FORBIDDEN',
      )

      // Immediate delete over authenticated LAN request (localRequest: false) removes entry completely.
      const res1 = await deleteTarget.handler(deleteTarget.action, { sessionId: 'temp-1' }, { peer: ownerPeer, localRequest: false }) as { status: string }
      assert.equal(res1.status, 'deleted')
      assert.equal(cancelled.includes('temp-1'), true)

      // Busy session falls back to queued_restart and stays hidden in allHiddenSessionIds.
      nextDeleteMode = 'restart-replay'
      const res2 = await deleteTarget.handler(deleteTarget.action, { sessionId: 'temp-2' }, { peer: ownerPeer, localRequest: true }) as { status: string }
      assert.equal(res2.status, 'queued_restart')

      const listed = await listTarget.handler(listTarget.action, {}) as { items: unknown[]; allHiddenSessionIds: string[] }
      assert.equal(listed.items.length, 0)
      assert.deepEqual(listed.allHiddenSessionIds, ['temp-2'])
    } finally {
      await resources.dispose()
    }
  })
})

test('reports skipped external cleanup for Tier-3 unsupported adapters without failing DSH delete', async () => {
  await withTempDir(async (stateDirectory) => {
    const dshContext = createFakeDshContext()
    const cliRecord: CodingNsCliSessionRecord = {
      dshSessionId: 'temp-1',
      adapterId: 'zcode',
      providerSessionId: 'zcode-sess-1',
      updatedAt: '2026-12-31T00:00:00Z',
    }
    const service = new TemporarySessionService({
      stateDirectory,
      dshContext,
      readCliSessionRecord: async () => cliRecord,
      deleteDshSession: async () => 'deleted',
    })
    await service.create({ parentSessionId: 'parent-1', selectedText: 'Check ZCode', clientId: 'cid-z' })
    const res = await service.delete({ sessionId: 'temp-1' })
    assert.equal(res.status, 'deleted')
    assert.equal(res.externalCleanup?.status, 'skipped')
  })
})
