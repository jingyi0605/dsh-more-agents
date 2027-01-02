import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerCliConversationSlots } from '../src/client/cli-slots.js'
import { WorkspaceSessionEnhancementPanel } from '../src/client/features/workspace-session-enhancement-panel.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import { clearSessionAdapters, sessionAdapterId, sessionRoleSnapshot } from '../src/client/session-adapter-cache.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'
import { createSessionActivator } from '../src/dsh-capabilities/host/session-activation-adapter.js'
import { FeatureResourceScopeImpl } from '../src/features/index.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { installCreateAdapterBinding } from '../src/host/cli-adapters/create-session-agent-binding.js'
import { LastSessionAgentStore, resolveLastSessionAgentFilePath } from '../src/host/cli-adapters/last-session-agent-store.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'
import { setPeerWorkspaceBridge } from '../src/host/cli-bridge/peer-workspace-bridge-holder.js'
import { createPeerHostFeature } from '../src/host/features/peer-host.js'
import { createTemporarySessionsFeature } from '../src/host/features/temporary-sessions.js'
import { CrossHostCoordinator } from '../src/host/modules/peer-host/cross-host-coordinator.js'
import { CrossHostAgentRuntime } from '../src/host/modules/peer-host/cross-host-agent-runtime.js'
import { WorkspaceAnchorStore } from '../src/host/modules/peer-host/workspace-anchor-store.js'
import { createCodingNsSettingsRpcHandler } from '../src/host/rpc.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { isDefaultSessionAgentSuppressed } from '../src/host/session-agent-context.js'
import { CodingNsSettingsSchema } from '../src/host/settings.js'
import { TemporarySessionService } from '../src/host/temporary-sessions/service.js'
import { FileTemporarySessionStore } from '../src/host/temporary-sessions/store.js'
import { createWorkspaceMcpToolHandlers } from '../src/host/workspace-mcp/tools.js'
import type { AgentRole } from '../src/shared/contracts/agent-role.js'
import { toCliProviderId } from '../src/shared/cli-provider-route.js'
import type { CodingNsCliDriver } from '../src/shared/contracts/cli-adapter.js'
import {
  DEFAULT_CODINGNS_SETTINGS,
  DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS,
  type CodingNsSettings,
} from '../src/shared/contracts/config.js'

function createFakeDriver(
  id: string,
  options: {
    readonly installed?: boolean
    readonly detectError?: Error
  } = {},
): CodingNsCliDriver {
  let installed = options.installed ?? true
  let detectError = options.detectError
  return {
    descriptor: {
      id,
      name: `Fake ${id}`,
      protocol: 'acp',
      capabilities: {
        stream: true,
        cancel: true,
        resume: true,
        modelSelection: true,
        effortSelection: true,
      },
    },
    async detect() {
      if (detectError !== undefined) throw detectError
      return installed
        ? { installed: true, version: '1.0.0', command: id }
        : { installed: false, version: null, command: null }
    },
    async listModels() {
      return {
        groups: [{
          id,
          name: id,
          models: [
            { id: 'model-a', name: 'Model A', efforts: ['low', 'high'] },
            { id: 'model-b', name: 'Model B', efforts: ['medium'] },
          ],
        }],
        currentModel: 'model-a',
        currentEffort: 'high',
      }
    },
    async *executeTurn() {
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    },
    async interrupt() {
      return undefined
    },
    dispose() {},
    // Test helpers attached below via closure in harness.
    __setInstalled(value: boolean) { installed = value },
    __setDetectError(value: Error | undefined) { detectError = value },
  } as unknown as CodingNsCliDriver
}

function makeRole(overrides: Partial<AgentRole> & Pick<AgentRole, 'slug' | 'adapterId'>): AgentRole {
  return {
    name: overrides.name ?? `Role ${overrides.slug}`,
    description: overrides.description ?? 'Custom role description',
    avatar: overrides.avatar ?? 'builtin:lead',
    accentColor: overrides.accentColor ?? 'mist',
    instructions: overrides.instructions ?? 'Follow strict instructions.',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

async function createFeatureHarness(options: {
  readonly stateDirectory: string
  readonly settings?: Partial<CodingNsSettings>
  readonly drivers?: readonly CodingNsCliDriver[]
  readonly roles?: Map<string, AgentRole>
  readonly lateController?: boolean
  readonly nativeSessionsMap?: Map<string, Record<string, unknown>>
  readonly liveModelSelections?: Map<string, Array<{ readonly provider: string; readonly model: string; readonly reasoningEffort?: string }>>
}) {
  let currentSettings: CodingNsSettings = structuredClone({
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: {
      workspaceSessionEnhancement: true,
      agentRoles: true,
      ...(options.settings?.modules ?? {}),
    },
    workspaceSessionEnhancement: {
      ...DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS,
      rememberLastSessionAgent: true,
      ...(options.settings?.workspaceSessionEnhancement ?? {}),
    },
    agentAdapters: { ...(options.settings?.agentAdapters ?? {}) },
    agentAdapterPreferences: { ...(options.settings?.agentAdapterPreferences ?? {}) },
  })
  const watchListeners = new Set<(next: CodingNsSettings, prev: CodingNsSettings) => void | Promise<void>>()
  const settingsScope = {
    get: () => currentSettings,
    watch: (listener: (next: CodingNsSettings, prev: CodingNsSettings) => void | Promise<void>) => {
      watchListeners.add(listener)
      return () => { watchListeners.delete(listener) }
    },
    update: async (patch: Partial<CodingNsSettings>) => {
      const prev = currentSettings
      currentSettings = {
        ...currentSettings,
        ...patch,
        modules: patch.modules ? { ...currentSettings.modules, ...patch.modules } : currentSettings.modules,
        workspaceSessionEnhancement: patch.workspaceSessionEnhancement
          ? { ...currentSettings.workspaceSessionEnhancement, ...patch.workspaceSessionEnhancement }
          : currentSettings.workspaceSessionEnhancement,
        agentAdapters: patch.agentAdapters
          ? { ...patch.agentAdapters, }
          : currentSettings.agentAdapters,
        agentAdapterPreferences: patch.agentAdapterPreferences
          ? { ...patch.agentAdapterPreferences }
          : currentSettings.agentAdapterPreferences,
      }
      for (const listener of [...watchListeners]) await listener(currentSettings, prev)
    },
    replace: async (section: CodingNsSettings) => {
      const prev = currentSettings
      currentSettings = structuredClone(section)
      for (const listener of [...watchListeners]) await listener(currentSettings, prev)
    },
  }

  const drivers = options.drivers ?? [createFakeDriver('codex'), createFakeDriver('claude-code'), createFakeDriver('codebuddy')]
  const sessionStore = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry(drivers, currentSettings.agentAdapters, {
    sessionStore,
    settings: settingsScope as never,
  })
  const rpc = new CodingNsRpcTable()
  const rolesMap = options.roles ?? new Map<string, AgentRole>()
  const eventListeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const events = {
    on(name: string, listener: (...args: any[]) => unknown) {
      const list = eventListeners.get(name) ?? []
      list.push(listener)
      eventListeners.set(name, list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(name: string, ...args: unknown[]) {
      for (const listener of [...(eventListeners.get(name) ?? [])]) listener(...args)
    },
  }
  const nativeSessionsMap = options.nativeSessionsMap ?? new Map<string, Record<string, unknown>>()
  const liveModelSelections = options.liveModelSelections ?? new Map()
  let nextSeq = 1
  const controller: {
    create(request?: Record<string, unknown>): Promise<{ readonly sessionId: string }>
    fork(request: { readonly sessionId: string }): Promise<{ readonly sessionId: string }>
  } = {
    async create(request) {
      const requestedId = typeof request?.sessionId === 'string' && request.sessionId.trim() !== ''
        ? request.sessionId.trim()
        : undefined
      const sessionId = requestedId ?? `created-session-${nextSeq++}`
      if (!nativeSessionsMap.has(sessionId)) {
        nativeSessionsMap.set(sessionId, { id: sessionId, header: { id: sessionId }, events: [] })
      }
      return { sessionId }
    },
    async fork() {
      const sessionId = `forked-session-${nextSeq++}`
      return { sessionId }
    },
  }
  const nativeSessions = {
    get: (sessionId: string) => nativeSessionsMap.get(sessionId),
    list: () => [...nativeSessionsMap.values()],
    subscribe: () => () => {},
    controller: options.lateController ? undefined : controller,
  }
  const agents = {
    get(sessionId: string) {
      return {
        id: sessionId,
        model: {
          current: () => {
            const list = liveModelSelections.get(sessionId)
            return list?.[list.length - 1]
          },
          select(selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }) {
            const list = liveModelSelections.get(sessionId) ?? []
            list.push(selection)
            liveModelSelections.set(sessionId, list)
          },
        },
      }
    },
  }
  const injectCallbacks: Array<{ readonly names: readonly string[]; readonly fn: (scoped: any) => unknown }> = []
  const dshContextListeners = new Map<string, Array<(...args: any[]) => unknown>>()
  const dshContext = {
    get(name: string) {
      if (name === 'agents') return agents
      if (name === 'sessionController') return controller
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
      }
      return undefined
    },
    on(name: string, listener: (...args: any[]) => unknown) {
      const list = dshContextListeners.get(name) ?? []
      list.push(listener)
      dshContextListeners.set(name, list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    inject(names: readonly string[], fn: (scoped: any) => unknown) {
      injectCallbacks.push({ names, fn })
      if (!options.lateController && names.includes('sessionController')) {
        fn({ get: (name: string) => (name === 'sessionController' ? controller : undefined) })
      }
      return { dispose() {} }
    },
  }
  const agentRoles = {
    list: async () => ({ roles: [...rolesMap.values()], diagnostics: [] }),
    getCached: (slug: string) => rolesMap.get(slug) ?? null,
    get: async (slug: string) => rolesMap.get(slug) ?? null,
  }
  const resources = new FeatureResourceScopeImpl()
  const feature = createCliAdaptersFeature({
    registry,
    stateDirectory: options.stateDirectory,
    magpieDetection: { detect: async () => ({ installed: false, version: null, command: null }) } as never,
    magpieCommandStore: { read: async () => null, write: async () => {} } as never,
  })
  await feature.start({
    services: {
      settings: settingsScope as never,
      rpc,
      events: events as never,
      nativeSessions: nativeSessions as never,
      dshContext: dshContext as never,
      agentRoles: agentRoles as never,
    } as never,
    resources,
  } as never)

  const callCli = async (action: string, payload: unknown) => {
    const target = rpc.resolve(`cli/${action}`)
    assert.ok(target, `Missing RPC handler cli/${action}`)
    return await target.handler(target.action, payload)
  }
  const runLlmStream = async (options: Record<string, unknown>) => {
    const listeners = eventListeners.get('llm/stream') ?? []
    assert.ok(listeners.length > 0, 'Missing llm/stream listener')
    const chunks: unknown[] = []
    const next = async function* () {
      yield { type: 'text-delta', index: 0, text: 'dsh-reply' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    for await (const chunk of listeners[0]!(options, next) as AsyncIterable<unknown>) {
      chunks.push(chunk)
    }
    return chunks
  }
  const deliverLateController = () => {
    for (const entry of injectCallbacks) {
      if (entry.names.includes('sessionController')) {
        entry.fn({ get: (name: string) => (name === 'sessionController' ? controller : undefined) })
      }
    }
  }

  const triggerScheduleResolve = async (sessionId: string): Promise<unknown> => {
    const listeners = dshContextListeners.get('schedule/resolve-agent') ?? []
    let index = 0
    const next = async (): Promise<unknown> => {
      const current = listeners[index++]
      if (current === undefined) return { id: sessionId }
      return await current(sessionId, next)
    }
    return await next()
  }

  return {
    controller,
    registry,
    sessionStore,
    settingsScope,
    nativeSessionsMap,
    liveModelSelections,
    rolesMap,
    rpc,
    callCli,
    runLlmStream,
    deliverLateController,
    triggerScheduleResolve,
    updateSettings: (patch: Partial<CodingNsSettings>) => settingsScope.update(patch),
    dispose: () => resources.dispose(),
  }
}

test('设置契约、Host schema 默认值、RPC 白名单读写与面板渲染切换', async () => {
  assert.equal(DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.rememberLastSessionAgent, false)
  assert.equal(DEFAULT_CODINGNS_SETTINGS.workspaceSessionEnhancement.rememberLastSessionAgent, false)
  const parsedDefault = CodingNsSettingsSchema({})
  assert.equal(parsedDefault.workspaceSessionEnhancement.rememberLastSessionAgent, false)
  const parsedEnabled = CodingNsSettingsSchema({
    workspaceSessionEnhancement: { rememberLastSessionAgent: true },
  })
  assert.equal(parsedEnabled.workspaceSessionEnhancement.rememberLastSessionAgent, true)

  let current = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  const rpcHandler = createCodingNsSettingsRpcHandler({
    writable: true,
    describe: () => [{ ns: '@jingyi0605/dsh-more-agents', revision: 1, writable: true, value: current }],
    get: () => current,
    mutate: async (_ns, ops) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path[0] === 'workspaceSessionEnhancement' && op.path[1] === 'rememberLastSessionAgent') {
          current = {
            ...current,
            workspaceSessionEnhancement: {
              ...current.workspaceSessionEnhancement,
              rememberLastSessionAgent: Boolean(op.value),
            },
          }
        }
      }
    },
  } as never)

  const enableRes = await rpcHandler('set', {
    ops: [{ op: 'set', path: ['workspaceSessionEnhancement', 'rememberLastSessionAgent'], value: true }],
  }) as { value: CodingNsSettings }
  assert.equal(enableRes.value.workspaceSessionEnhancement.rememberLastSessionAgent, true)

  const disableRes = await rpcHandler('set', {
    ops: [{ op: 'set', path: ['workspaceSessionEnhancement', 'rememberLastSessionAgent'], value: false }],
  }) as { value: CodingNsSettings }
  assert.equal(disableRes.value.workspaceSessionEnhancement.rememberLastSessionAgent, false)

  const services = {
    locale: { bind: () => resolveCodingNsTranslator(), subscribe: () => () => {}, getSnapshot: () => ({ revision: 1 }) },
    settings: { mutate: async () => true },
  } as any
  for (const [enabled, writable, checked] of [[true, true, true], [false, true, true], [true, false, false]] as const) {
    const value = structuredClone(DEFAULT_CODINGNS_SETTINGS)
    value.workspaceSessionEnhancement.rememberLastSessionAgent = checked
    const markup = renderToStaticMarkup(createElement(WorkspaceSessionEnhancementPanel, {
      services,
      enabled,
      snapshot: { value, status: 'ready', writable, revision: 1 },
      notify: () => {},
    }))
    const input = markup.match(/<input[^>]+aria-label="新建会话沿用上次使用的 Agent"[^>]*>/u)?.[0]
    assert.ok(input, 'panel must render rememberLastSessionAgent toggle')
    assert.equal(input.includes('checked'), checked)
    assert.equal(input.includes('disabled'), !enabled || !writable)
  }
})

test('开关关闭、模块关闭或尚无记录时新建会话保持默认 dsh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-off-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  try {
    // 尚无记录
    const first = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(first.sessionId).adapterId, 'dsh')

    // 即使开关关闭，仍记录上次使用
    await harness.updateSettings({
      workspaceSessionEnhancement: { ...DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS, rememberLastSessionAgent: false },
    })
    await harness.callCli('session/set', { sessionId: 's-user-1', adapterId: 'codex' })

    const whileOff = await harness.controller.create({ workspaceId: 'ws-2' })
    assert.equal(harness.registry.getSession(whileOff.sessionId).adapterId, 'dsh')

    // 模块关闭
    await harness.updateSettings({
      modules: { workspaceSessionEnhancement: false, agentRoles: true },
      workspaceSessionEnhancement: { ...DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS, rememberLastSessionAgent: true },
    })
    const moduleOff = await harness.controller.create({ workspaceId: 'ws-2' })
    assert.equal(harness.registry.getSession(moduleOff.sessionId).adapterId, 'dsh')

    // 打开开关与模块后，之前记录立刻生效
    await harness.updateSettings({
      modules: { workspaceSessionEnhancement: true, agentRoles: true },
      workspaceSessionEnhancement: { ...DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS, rememberLastSessionAgent: true },
    })
    const afterOn = await harness.controller.create({ workspaceId: 'ws-2' })
    assert.equal(harness.registry.getSession(afterOn.sessionId).adapterId, 'codex')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('外部 Agent 与偏好继承、跨工作区沿用、虚拟 Provider 同步与冷启动延迟注入', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-ext-'))
  const harness = await createFeatureHarness({
    stateDirectory: dir,
    lateController: true,
    settings: {
      agentAdapterPreferences: {
        codex: { modelId: 'model-b', effortId: 'medium', serviceTierId: 'fast' },
      },
    },
  })
  try {
    // 冷启动后 sessionController 晚到
    harness.deliverLateController()

    await harness.callCli('session/set', { sessionId: 's-ws1', adapterId: 'codex' })
    const created = await harness.controller.create({ workspaceId: 'ws-other' })
    const config = harness.registry.getSession(created.sessionId)
    assert.equal(config.adapterId, 'codex')
    assert.equal(config.modelId, 'model-b')
    assert.equal(config.effortId, 'medium')
    assert.equal(config.serviceTierId, 'fast')

    const selected = harness.liveModelSelections.get(created.sessionId)
    assert.ok(selected && selected.length > 0)
    assert.deepEqual(selected[selected.length - 1], {
      provider: toCliProviderId('codex'),
      model: 'model-b',
    })
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('切回原生 DSH（显式 session/set 与直接发人类消息）后新建会话回到 dsh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-dsh-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  try {
    await harness.callCli('session/set', { sessionId: 's-ext', adapterId: 'codex' })
    const extCreated = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(extCreated.sessionId).adapterId, 'codex')

    // 显式切回 dsh
    await harness.callCli('session/set', { sessionId: 's-ext', adapterId: 'dsh' })
    const afterSetDsh = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterSetDsh.sessionId).adapterId, 'dsh')

    // 再切到外部 Agent
    await harness.callCli('session/set', { sessionId: 's-ext-2', adapterId: 'claude-code' })
    const extAgain = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(extAgain.sessionId).adapterId, 'claude-code')

    // 在原生 DSH 会话不点下拉框直接发人类消息
    await harness.runLlmStream({
      sessionId: 's-native-direct',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    })
    const afterDirectDsh = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterDirectDsh.sessionId).adapterId, 'dsh')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('自定义角色（外部 Agent 角色与 DSH 原生角色）沿用最新定义与快照', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-role-'))
  const roles = new Map<string, AgentRole>([
    ['ext-role', makeRole({
      slug: 'ext-role',
      name: 'Ext Role V1',
      adapterId: 'codex',
      modelId: 'model-a',
      effortId: 'low',
    })],
    ['dsh-role', makeRole({
      slug: 'dsh-role',
      name: 'DSH Role V1',
      adapterId: 'dsh',
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      effortId: 'high',
    })],
  ])
  const harness = await createFeatureHarness({ stateDirectory: dir, roles })
  try {
    // 选择外部自定义角色
    await harness.callCli('session/set', { sessionId: 's-role-1', adapterId: 'codex', roleSlug: 'ext-role' })
    // 角色后续更新，新建会话应沿用最新定义与快照
    roles.set('ext-role', makeRole({
      slug: 'ext-role',
      name: 'Ext Role V2',
      adapterId: 'claude-code',
      modelId: 'model-b',
      effortId: 'medium',
      serviceTierId: 'fast',
    }))
    const createdExtRole = await harness.controller.create({ workspaceId: 'ws-1' })
    const extCfg = harness.registry.getSession(createdExtRole.sessionId)
    assert.equal(extCfg.adapterId, 'claude-code')
    assert.equal(extCfg.modelId, 'model-b')
    assert.equal(extCfg.effortId, 'medium')
    assert.equal(extCfg.serviceTierId, 'fast')
    assert.equal(extCfg.roleSlug, 'ext-role')
    assert.equal(extCfg.roleSnapshot?.name, 'Ext Role V2')
    assert.equal(harness.liveModelSelections.get(createdExtRole.sessionId)?.at(-1)?.provider, toCliProviderId('claude-code'))

    // 清空角色后只记录 adapterId
    await harness.callCli('session/set', { sessionId: 's-role-1', adapterId: 'codex', roleSlug: '' })
    const createdCleared = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(createdCleared.sessionId).adapterId, 'codex')
    assert.equal(harness.registry.getSession(createdCleared.sessionId).roleSlug, undefined)

    // 选择 DSH 原生自定义角色
    await harness.callCli('session/set', { sessionId: 's-dsh-role', adapterId: 'dsh', roleSlug: 'dsh-role' })
    const createdDshRole = await harness.controller.create({ workspaceId: 'ws-1' })
    const dshCfg = harness.registry.getSession(createdDshRole.sessionId)
    assert.equal(dshCfg.adapterId, 'dsh')
    assert.equal(dshCfg.roleSlug, 'dsh-role')
    assert.equal(dshCfg.roleSnapshot?.name, 'DSH Role V1')
    assert.equal(dshCfg.providerId, 'deepseek')
    assert.equal(dshCfg.modelId, 'deepseek-reasoner')
    assert.equal(dshCfg.effortId, 'high')

    // 验证重启/仅从 sessionStore 懒加载时 DSH 角色仍能读回 roleSlug/roleSnapshot，且与二次调用结果一致（均含 mergeDshNativeSelection）
    const lazySessionId = 's-dsh-role-lazy'
    const freshRegistry = new CodingNsCliAdapterRegistry([], {}, {
      sessionStore: harness.sessionStore,
      nativeSessions: {
        get: (id: string) => (id === lazySessionId
          ? { id, modelSelection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' } }
          : undefined),
      } as never,
    })
    // Simulate a record added to sessionStore after Registry construction so getSession takes the lazy-load branch.
    harness.sessionStore.upsert(lazySessionId, {
      adapterId: 'dsh',
      roleSlug: 'dsh-role',
      roleSnapshot: dshCfg.roleSnapshot,
    })
    const reloadedFirst = freshRegistry.getSession(lazySessionId)
    const reloadedSecond = freshRegistry.getSession(lazySessionId)
    assert.deepEqual(reloadedFirst, reloadedSecond)
    assert.equal(reloadedFirst.roleSlug, 'dsh-role')
    assert.equal(reloadedFirst.roleSnapshot?.name, 'DSH Role V1')
    assert.equal(reloadedFirst.providerId, 'deepseek')
    assert.equal(reloadedFirst.modelId, 'deepseek-chat')
    assert.equal(reloadedFirst.effortId, 'medium')
    assert.equal(freshRegistry.getSession(createdDshRole.sessionId).roleSlug, 'dsh-role')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('回退路径：外部 Agent 停用/未安装/不存在、角色删除、agentRoles 模块关闭均回退默认 dsh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-fallback-'))
  const codexDriver = createFakeDriver('codex', { installed: true }) as CodingNsCliDriver & {
    __setInstalled(value: boolean): void
  }
  const roles = new Map<string, AgentRole>([
    ['role-codex', makeRole({ slug: 'role-codex', adapterId: 'codex' })],
  ])
  const harness = await createFeatureHarness({ stateDirectory: dir, drivers: [codexDriver], roles })
  try {
    try {
      await harness.callCli('session/set', { sessionId: 's-1', adapterId: 'codex' })

      // 停用外部 Agent
      await harness.updateSettings({ agentAdapters: { codex: false } })
      const disabledCreated = await harness.controller.create({ workspaceId: 'ws-1' })
      assert.equal(harness.registry.getSession(disabledCreated.sessionId).adapterId, 'dsh')

      // 重新启用但本机未安装
      await harness.updateSettings({ agentAdapters: { codex: true } })
      codexDriver.__setInstalled(false)
      await harness.registry.refreshCatalog('codex')
      const missingCreated = await harness.controller.create({ workspaceId: 'ws-1' })
      assert.equal(harness.registry.getSession(missingCreated.sessionId).adapterId, 'dsh')
    } finally {
      // 先 flush 并卸载第一个 harness，避免其后台异步写盘覆盖下面手工写入的 removed-agent
      await harness.dispose()
    }

    // 恢复安装，记录未知适配器
    codexDriver.__setInstalled(true)
    const persistedPath = resolveLastSessionAgentFilePath(dir)
    await writeFile(persistedPath, JSON.stringify({ version: 1, adapterId: 'removed-agent', updatedAt: '2026-12-01T00:00:00.000Z' }), 'utf8')
    const unknownHarness = await createFeatureHarness({ stateDirectory: dir, drivers: [codexDriver], roles })
    try {
      await unknownHarness.registry.refreshCatalog('codex')
      const unknownCreated = await unknownHarness.controller.create({ workspaceId: 'ws-1' })
      assert.equal(unknownHarness.registry.getSession(unknownCreated.sessionId).adapterId, 'dsh')

      // 记录自定义角色后关闭 agentRoles 模块
      await unknownHarness.callCli('session/set', { sessionId: 's-r', adapterId: 'codex', roleSlug: 'role-codex' })
      await unknownHarness.updateSettings({ modules: { workspaceSessionEnhancement: true, agentRoles: false } })
      const rolesOff = await unknownHarness.controller.create({ workspaceId: 'ws-1' })
      assert.equal(unknownHarness.registry.getSession(rolesOff.sessionId).adapterId, 'dsh')
      assert.equal(unknownHarness.registry.getSession(rolesOff.sessionId).roleSlug, undefined)

      // 恢复 agentRoles 模块但删除角色
      await unknownHarness.updateSettings({ modules: { workspaceSessionEnhancement: true, agentRoles: true } })
      roles.delete('role-codex')
      const deletedRole = await unknownHarness.controller.create({ workspaceId: 'ws-1' })
      assert.equal(unknownHarness.registry.getSession(deletedRole.sessionId).adapterId, 'dsh')
      assert.equal(unknownHarness.registry.getSession(deletedRole.sessionId).roleSlug, undefined)
    } finally {
      await unknownHarness.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('持久化与重启恢复，并兼容 codebuddy-cn 到 codebuddy 归一化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-persist-'))
  const filePath = resolveLastSessionAgentFilePath(dir)
  const store = new LastSessionAgentStore({ filePath })
  store.record({ adapterId: 'codebuddy-cn', roleSlug: 'my-role' })
  await store.flush()
  const raw = JSON.parse(await readFile(filePath, 'utf8')) as { adapterId: string; roleSlug: string }
  assert.equal(raw.adapterId, 'codebuddy')
  assert.equal(raw.roleSlug, 'my-role')

  const roles = new Map<string, AgentRole>([
    ['my-role', makeRole({ slug: 'my-role', adapterId: 'codebuddy', name: 'Buddy Role' })],
  ])
  const harness1 = await createFeatureHarness({ stateDirectory: dir, roles })
  try {
    const c1 = await harness1.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness1.registry.getSession(c1.sessionId).adapterId, 'codebuddy')
    assert.equal(harness1.registry.getSession(c1.sessionId).roleSlug, 'my-role')
    // 切换为普通 codex 并重启
    await harness1.callCli('session/set', { sessionId: 's-persist', adapterId: 'codex' })
  } finally {
    await harness1.dispose()
  }

  const harness2 = await createFeatureHarness({ stateDirectory: dir, roles })
  try {
    const c2 = await harness2.controller.create({ workspaceId: 'ws-2' })
    assert.equal(harness2.registry.getSession(c2.sessionId).adapterId, 'codex')
    assert.equal(harness2.registry.getSession(c2.sessionId).roleSlug, undefined)
  } finally {
    await harness2.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('污染与豁免保护：子代理、Team、schedule、助理、临时会话、MCP、锚点、跨Host、激活、预设与既有会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-guards-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  try {
    // 基准：普通用户会话使用 codex
    await harness.callCli('session/set', { sessionId: 's-base', adapterId: 'codex' })

    // 1. 子代理（header origin & parentSession）
    harness.nativeSessionsMap.set('s-sub', { id: 's-sub', header: { id: 's-sub', origin: 'subagent', parentSession: 's-base' }, events: [] })
    await harness.runLlmStream({
      sessionId: 's-sub',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'subtask' }] }],
    })
    harness.registry.setSession('s-sub-2', { adapterId: 'codex', origin: 'subagent', parentSessionId: 's-base' })
    await harness.callCli('session/set', { sessionId: 's-sub-2', adapterId: 'claude-code' })

    // 2. Team 成员
    harness.registry.setSession('s-team', { adapterId: 'codex', teamId: 'team-1' })
    await harness.callCli('session/set', { sessionId: 's-team', adapterId: 'claude-code' })

    // 3. 定时任务消息（schedule）
    await harness.runLlmStream({
      sessionId: 's-sched',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [
        { role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'reminder' }] },
      ],
    })

    // 4. 上一轮有人类消息、当前轮只有 schedule/notice 消息 -> 不得覆盖
    await harness.runLlmStream({
      sessionId: 's-sched-2',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'old human' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
        { role: 'user', source: { kind: 'plugin', form: 'notice' }, content: [{ type: 'text', text: 'system notice' }] },
      ],
    })

    // 5. 全局助理会话
    await harness.callCli('session/set', { sessionId: 'codingns-assistant-main', adapterId: 'dsh' })
    const assistantCreated = await harness.controller.create({ sessionId: 'codingns-assistant-new' })
    assert.equal(harness.registry.getSession(assistantCreated.sessionId).adapterId, 'dsh')

    // 6. 跨 Host 远端代理会话
    setPeerWorkspaceBridge({ getSessionMeta: (id: string) => (id === 's-remote' ? ({ bindingId: 'b1' } as never) : undefined) } as never)
    try {
      await harness.callCli('session/set', { sessionId: 's-remote', adapterId: 'claude-code' })
    } finally {
      setPeerWorkspaceBridge(undefined)
    }

    // 确认基准仍是 codex
    const verifyBase = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(verifyBase.sessionId).adapterId, 'codex')

    // 7. 临时会话：创建豁免默认值，继承写入不污染全局记录
    harness.nativeSessionsMap.set('s-parent-dsh', { id: 's-parent-dsh', header: { id: 's-parent-dsh', cwd: dir }, events: [] })
    const tempService = new TemporarySessionService({
      stateDirectory: dir,
      nativeSessions: {
        get: (id: string) => harness.nativeSessionsMap.get(id),
        controller: harness.controller,
      } as never,
      getCliSessionConfig: async (id) => harness.registry.getSession(id),
      setCliSessionConfig: async (id, config) => await harness.callCli('session/set', { sessionId: id, ...config }) as never,
    })
    const tempCreated = await tempService.create({
      parentSessionId: 's-parent-dsh',
      clientId: 'client-1',
      selectedText: 'Explain this',
    })
    assert.equal(harness.registry.getSession(tempCreated.record.sessionId).adapterId, 'dsh')

    // 父会话为 claude-code，临时会话继承但不覆盖全局 codex
    harness.nativeSessionsMap.set('s-parent-cc', { id: 's-parent-cc', header: { id: 's-parent-cc', cwd: dir }, events: [] })
    harness.registry.setSession('s-parent-cc', { adapterId: 'claude-code' })
    const tempCc = await tempService.create({
      parentSessionId: 's-parent-cc',
      clientId: 'client-2',
      selectedText: 'Explain cc',
    })
    assert.equal(harness.registry.getSession(tempCc.record.sessionId).adapterId, 'claude-code')
    const afterTemp = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterTemp.sessionId).adapterId, 'codex')

    // 8. Workspace MCP session_create 豁免默认值且不覆盖全局记录
    const mcpHandlers = createWorkspaceMcpToolHandlers({
      resolveManagedWorkspaceRoot: (id: string) => (id === 'ws-mcp' ? dir : undefined),
      dshContext: {
        get: (name: string) => (name === 'workspaceRegistry'
          ? { archivedSessionIds: [], list: () => [{ id: 'ws-mcp', name: 'MCP WS', cwd: dir, sessionIds: [] }] }
          : undefined),
      },
    } as never, {
      getAdapterRegistry: () => ({
        catalogForUse: (ids: readonly string[]) => harness.registry.catalogForUse(ids),
        models: (id: string) => harness.registry.models(id),
        setSession: (sessionId: string, config: { readonly adapterId: string; readonly modelId?: string }, opts?: { readonly rememberPreference?: boolean; readonly inheritSelection?: boolean }) => harness.registry.setSession(sessionId, config, opts),
        flushSessionBindings: async () => undefined,
        getSession: (sessionId: string) => harness.registry.getSession(sessionId),
      }) as never,
      sessionControl: {
        listWorkspaces: () => [{ id: 'ws-mcp', name: 'MCP WS', sessionIds: [] }],
        listSessions: () => [],
        create: async () => await harness.controller.create({ workspaceId: 'ws-mcp' }),
        prepareSession: async () => undefined,
        selectModel: async () => undefined,
        modelCatalog: async () => ({ groups: [] }),
        prompt: async () => ({ accepted: true }),
      } as never,
    })
    const mcpDsh = await mcpHandlers.callTool('session_create', { workspaceId: 'ws-mcp', adapterId: 'dsh' }, AbortSignal.timeout(5_000)) as { structuredContent?: { sessionId?: string }; content?: Array<{ text?: string }> }
    const mcpSessionId = mcpDsh.structuredContent?.sessionId
    assert.ok(mcpSessionId, `MCP session_create failed: ${JSON.stringify(mcpDsh)}`)
    assert.equal(harness.registry.getSession(mcpSessionId).adapterId, 'dsh')

    // 9. Workspace anchor session 豁免
    const anchorStore = new WorkspaceAnchorStore(join(dir, 'anchors.json'))
    const anchor = await anchorStore.ensureAnchor({
      workspaceId: 'ws-anchor',
      resolveWorkspaceRoot: () => dir,
      nativeDispatch: {
        rpc: async (method) => {
          if (method === 'session/create') return await harness.controller.create({ workspaceId: 'ws-anchor' })
          return {}
        },
      } as never,
    })
    assert.equal(harness.registry.getSession(anchor.workspaceAnchorSessionId).adapterId, 'dsh')

    // 10. Cross-host agent runtime & coordinator 豁免
    const runtime = new CrossHostAgentRuntime(join(dir, 'cross-host-runtime'))
    const remoteAgent = await runtime.registerSession({
      bindingId: 'b-test',
      workspaceHostId: 'peer-w',
      workspaceHostLabel: 'Workspace Host',
      workspaceId: 'ws-remote',
      workspacePath: '/remote/ws',
      workspacePlatform: 'linux',
      relayMode: 'hub-direct',
      nativeDispatch: {
        rpc: async () => await harness.controller.create({ cwd: dir }),
      } as never,
    })
    assert.equal(harness.registry.getSession(remoteAgent.sessionId).adapterId, 'dsh')

    const coordinator = new CrossHostCoordinator({
      localHostId: 'local',
      store: {} as never,
      bindingStore: {
        subscribe: () => () => {},
        list: () => [],
        removeByUiSessionId: async () => null,
      } as never,
      dshNativeDispatch: {
        rpc: async () => await harness.controller.create({ workspaceId: 'ws-switch' }),
      } as never,
      httpProxy: {} as never,
      agentRuntime: runtime,
      anchorStore,
      toolExecutor: {} as never,
      resolveLocalWorkspaceRoot: () => dir,
    })
    const switched = await coordinator.createWorkspaceSession({
      workspaceHostId: 'local',
      workspaceId: 'ws-switch',
    })
    assert.equal(harness.registry.getSession(switched.uiSessionId).adapterId, 'dsh')

    // 11. 显式 session activation 豁免
    const activate = createSessionActivator(undefined, harness.controller)
    const activatedId = await activate('explicit-activate-1', dir)
    assert.equal(activatedId, 'explicit-activate-1')
    assert.equal(harness.registry.getSession('explicit-activate-1').adapterId, 'dsh')

    // 12. 显式非默认 agentPreset 跳过
    const presetCreated = await harness.controller.create({ workspaceId: 'ws-1', agentPreset: 'architect' })
    assert.equal(harness.registry.getSession(presetCreated.sessionId).adapterId, 'dsh')

    // 13. DSH 工作区“新建会话”复用已有空白会话时，对齐到最新默认 Agent（含切回 DSH 重置）
    harness.registry.setSession('s-reused', { adapterId: 'claude-code' })
    const reusedToCodex = await harness.controller.create({ workspaceId: 'ws-1', sessionId: 's-reused' })
    assert.equal(harness.registry.getSession(reusedToCodex.sessionId).adapterId, 'codex')
    // 切回默认 dsh 后再复用空白会话，应重置回 dsh 并恢复原生默认模型
    await harness.callCli('session/set', { sessionId: 's-base', adapterId: 'dsh' })
    const reusedToDsh = await harness.controller.create({ workspaceId: 'ws-1', sessionId: 's-reused' })
    assert.equal(harness.registry.getSession(reusedToDsh.sessionId).adapterId, 'dsh')
    assert.equal(harness.liveModelSelections.get('s-reused')?.at(-1)?.provider, 'deepseek')
    // 还原基准为 codex
    await harness.callCli('session/set', { sessionId: 's-base', adapterId: 'codex' })

    // 14. 非空白原生会话不得覆盖
    harness.nativeSessionsMap.set('s-nonblank', {
      id: 's-nonblank',
      header: { id: 's-nonblank' },
      events: [{ type: 'turn/start' }],
    })
    harness.registry.setSession('s-nonblank', { adapterId: 'claude-code' })
    const nonBlank = await harness.controller.create({ sessionId: 's-nonblank' })
    assert.equal(harness.registry.getSession(nonBlank.sessionId).adapterId, 'claude-code')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('自动绑定过程中抛出异常时 sessionController.create 仍正常返回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-err-'))
  const brokenDriver = createFakeDriver('codex') as CodingNsCliDriver & {
    __setDetectError(value: Error | undefined): void
  }
  const harness = await createFeatureHarness({ stateDirectory: dir, drivers: [brokenDriver] })
  try {
    await harness.callCli('session/set', { sessionId: 's-ok', adapterId: 'codex' })
    brokenDriver.__setDetectError(new Error('probe boom'))
    await harness.registry.refreshCatalog('codex').catch(() => undefined)
    const created = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.ok(created.sessionId.startsWith('created-session-'))
    assert.equal(harness.registry.getSession(created.sessionId).adapterId, 'dsh')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('普通用户分叉会话（含 parentSessionId / header.parentSession）正常更新记录，subagent 与 plugin 仍被排除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-fork-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  try {
    await harness.callCli('session/set', { sessionId: 's-orig', adapterId: 'codex' })

    // 普通用户分叉会话（带 parentSessionId 与 header.parentSession + isSeeded，非 subagent）
    harness.nativeSessionsMap.set('s-user-fork', {
      id: 's-user-fork',
      header: { id: 's-user-fork', parentSession: 's-orig', isSeeded: true },
      events: [],
    })
    harness.registry.setSession('s-user-fork', { adapterId: 'codex', parentSessionId: 's-orig' })
    await harness.callCli('session/set', { sessionId: 's-user-fork', adapterId: 'claude-code' })
    const afterForkSwitch = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterForkSwitch.sessionId).adapterId, 'claude-code')

    // 普通分叉会话直接发送人类消息切回 dsh 也能更新记录
    harness.nativeSessionsMap.set('s-user-fork-dsh', {
      id: 's-user-fork-dsh',
      header: { id: 's-user-fork-dsh', parentSession: 's-orig', isSeeded: true },
      events: [],
    })
    await harness.runLlmStream({
      sessionId: 's-user-fork-dsh',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fork msg' }] }],
    })
    const afterForkDsh = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterForkDsh.sessionId).adapterId, 'dsh')

    // origin: 'plugin' 会话不得覆盖
    await harness.callCli('session/set', { sessionId: 's-base-ext', adapterId: 'codex' })
    harness.nativeSessionsMap.set('s-plugin', {
      id: 's-plugin',
      header: { id: 's-plugin', origin: 'plugin' },
      events: [],
    })
    await harness.runLlmStream({
      sessionId: 's-plugin',
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plugin msg' }] }],
    })
    harness.registry.setSession('s-plugin-2', { adapterId: 'codex', origin: 'plugin' })
    await harness.callCli('session/set', { sessionId: 's-plugin-2', adapterId: 'claude-code' })
    const afterPlugin = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterPlugin.sessionId).adapterId, 'codex')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('agentPreset 按 agentPresets.resolve(undefined) 与 standard/default 规则判断是否跳过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-preset-'))
  try {
    const store = new LastSessionAgentStore({ filePath: resolveLastSessionAgentFilePath(dir) })
    store.record({ adapterId: 'codex' })
    await store.flush()

    const sessionStore = new CodingNsCliSessionStore()
    const registry = new CodingNsCliAdapterRegistry([createFakeDriver('codex')], {}, { sessionStore })
    await registry.refreshCatalog('codex')
    let seq = 1
    let resolvedDefaultPreset: string | undefined
    const controller = {
      async create(_req?: { readonly agentPreset?: string }) {
        return { sessionId: `p-${seq++}` }
      },
    }
    const dshContext = {
      get(name: string) {
        if (name === 'agentPresets' && resolvedDefaultPreset !== undefined) {
          return { resolve: () => ({ id: resolvedDefaultPreset }) }
        }
        return undefined
      },
    }
    const settings: CodingNsSettings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
    settings.modules.workspaceSessionEnhancement = true
    settings.workspaceSessionEnhancement.rememberLastSessionAgent = true

    const dispose = installCreateAdapterBinding({
      controller,
      nativeSessions: undefined,
      sessionStore,
      registry,
      lastSessionAgentStore: store,
      readSettings: () => settings,
      activeAgentRoles: () => undefined,
      dshContext: dshContext as never,
      isAssistantSession: () => false,
      selectExternalModelForSession: () => {},
    })
    assert.ok(dispose)
    try {
      // 无 agentPresets 服务时，standard 和 default 均视为默认预设，允许沿用
      const stdCreated = await controller.create({ agentPreset: 'standard' })
      assert.equal(registry.getSession(stdCreated.sessionId).adapterId, 'codex')
      const defCreated = await controller.create({ agentPreset: 'default' })
      assert.equal(registry.getSession(defCreated.sessionId).adapterId, 'codex')
      const minCreated = await controller.create({ agentPreset: 'minimal' })
      assert.equal(registry.getSession(minCreated.sessionId).adapterId, 'dsh')

      // 有 agentPresets 服务返回自定义默认预设时，以它为准
      resolvedDefaultPreset = 'custom-default'
      const customCreated = await controller.create({ agentPreset: 'custom-default' })
      assert.equal(registry.getSession(customCreated.sessionId).adapterId, 'codex')
      const nonCustomStd = await controller.create({ agentPreset: 'standard' })
      assert.equal(registry.getSession(nonCustomStd.sessionId).adapterId, 'dsh')
    } finally {
      dispose()
      await registry.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('冷启动探测挂起时按 catalogTimeoutMs 超时回退 dsh，已就绪则不重复探测', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-timeout-'))
  try {
    const store = new LastSessionAgentStore({ filePath: resolveLastSessionAgentFilePath(dir) })
    store.record({ adapterId: 'codex' })
    await store.flush()

    let catalogForUseCalls = 0
    const sessionStore = new CodingNsCliSessionStore()
    let detectionState: 'pending' | 'ready' = 'pending'
    const fakeRegistry = {
      isEnabled: () => true,
      hasExplicitSession: (id: string) => sessionStore.get(id) !== undefined,
      catalog: async () => [{
        id: 'codex',
        name: 'Codex',
        enabled: true,
        installed: true,
        version: '1.0.0',
        command: 'codex',
        detectionState,
      }],
      catalogForUse: () => {
        catalogForUseCalls += 1
        return new Promise<never>(() => { /* intentionally hang */ })
      },
      setSession: (sessionId: string, config: { readonly adapterId: string }) => {
        sessionStore.upsert(sessionId, { adapterId: config.adapterId, status: 'idle' })
        return config
      },
    }
    let seq = 1
    const controller = {
      async create() { return { sessionId: `t-${seq++}` } },
    }
    const settings: CodingNsSettings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
    settings.modules.workspaceSessionEnhancement = true
    settings.workspaceSessionEnhancement.rememberLastSessionAgent = true

    const dispose = installCreateAdapterBinding({
      controller,
      nativeSessions: undefined,
      sessionStore,
      registry: fakeRegistry as never,
      lastSessionAgentStore: store,
      readSettings: () => settings,
      activeAgentRoles: () => undefined,
      dshContext: undefined,
      isAssistantSession: () => false,
      selectExternalModelForSession: () => {},
      catalogTimeoutMs: 40,
    })
    assert.ok(dispose)
    try {
      const start = Date.now()
      const timedOut = await controller.create()
      const elapsed = Date.now() - start
      assert.equal(catalogForUseCalls, 1)
      assert.equal(sessionStore.get(timedOut.sessionId), undefined)
      assert.ok(elapsed < 1_000, `expected bounded timeout, got ${elapsed}ms`)

      // 已经 ready 时直接返回结果，不再调用 catalogForUse
      detectionState = 'ready'
      const readyCreated = await controller.create()
      assert.equal(catalogForUseCalls, 1)
      assert.equal(sessionStore.get(readyCreated.sessionId)?.adapterId, 'codex')
    } finally {
      dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('自定义角色查询优先调用 roles.get，不被陈旧 getCached 误导', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-fresh-role-'))
  try {
    const store = new LastSessionAgentStore({ filePath: resolveLastSessionAgentFilePath(dir) })
    store.record({ adapterId: 'codex', roleSlug: 'my-role' })
    await store.flush()

    const cachedRole = makeRole({ slug: 'my-role', name: 'Stale V1', adapterId: 'codex' })
    let diskRole: AgentRole | null = makeRole({ slug: 'my-role', name: 'Fresh V2', adapterId: 'claude-code' })
    const sessionStore = new CodingNsCliSessionStore()
    const registry = new CodingNsCliAdapterRegistry(
      [createFakeDriver('codex'), createFakeDriver('claude-code')],
      {},
      { sessionStore },
    )
    await registry.refreshCatalog()
    let seq = 1
    const controller = { async create() { return { sessionId: `r-${seq++}` } } }
    const settings: CodingNsSettings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
    settings.modules.workspaceSessionEnhancement = true
    settings.workspaceSessionEnhancement.rememberLastSessionAgent = true

    const dispose = installCreateAdapterBinding({
      controller,
      nativeSessions: undefined,
      sessionStore,
      registry,
      lastSessionAgentStore: store,
      readSettings: () => settings,
      activeAgentRoles: () => ({
        list: async () => ({ roles: diskRole ? [diskRole] : [], diagnostics: [] }),
        getCached: () => cachedRole,
        get: async () => diskRole,
      }) as never,
      dshContext: undefined,
      isAssistantSession: () => false,
      selectExternalModelForSession: () => {},
    })
    assert.ok(dispose)
    try {
      const updated = await controller.create()
      assert.equal(registry.getSession(updated.sessionId).adapterId, 'claude-code')
      assert.equal(registry.getSession(updated.sessionId).roleSnapshot?.name, 'Fresh V2')

      // 磁盘已删但 getCached 仍有旧角色 -> 回退默认 dsh
      diskRole = null
      const deleted = await controller.create()
      assert.equal(registry.getSession(deleted.sessionId).adapterId, 'dsh')
      assert.equal(registry.getSession(deleted.sessionId).roleSlug, undefined)
    } finally {
      dispose()
      await registry.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PeerHost 远端切回工作区路径传 suppressDefaultSessionAgent 并由 nativeLocal 豁免', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-peer-'))
  const captured: Array<{ readonly body: Record<string, unknown> }> = []
  try {
    const runtime = new CrossHostAgentRuntime(join(dir, 'rt'))
    const anchorStore = new WorkspaceAnchorStore(join(dir, 'anchors.json'))
    const coordinator = new CrossHostCoordinator({
      localHostId: 'local',
      store: {} as never,
      bindingStore: { subscribe: () => () => {}, list: () => [], removeByUiSessionId: async () => null } as never,
      agentRuntime: runtime,
      anchorStore,
      toolExecutor: {} as never,
      resolveLocalWorkspaceRoot: () => dir,
      httpProxy: {
        request: async (_hostId, req) => {
          const parsed = JSON.parse(String(req.body)) as { payload: Record<string, unknown> }
          captured.push({ body: parsed.payload })
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              type: 'server-response',
              rpcId: 'workspace-session-1',
              result: {
                ok: true,
                value: { sessionId: 'remote-ws-s1' },
              },
            }),
          }
        },
      } as never,
    })
    const switched = await coordinator.createWorkspaceSession({
      workspaceHostId: 'peer-w',
      workspaceId: 'ws-remote',
    })
    assert.ok(switched.uiSessionId.endsWith('remote-ws-s1'))
    assert.equal(captured.length, 1)
    assert.equal(captured[0]!.body.suppressDefaultSessionAgent, true)
    assert.equal(
      (captured[0]!.body.payload as { args?: { request?: Record<string, unknown> } })?.args?.request?.suppressDefaultSessionAgent,
      undefined,
    )

    // 验证 peerHost/nativeLocal 处理 suppressDefaultSessionAgent
    const rpc = new CodingNsRpcTable()
    const resources = new FeatureResourceScopeImpl()
    const observed: Array<{ readonly method: string; readonly suppressed: boolean; readonly payload: unknown }> = []
    const gateway = {
      invoke: async (request: { namespace: string; method: string; args: unknown }) => {
        observed.push({ method: `${request.namespace}/${request.method}`, suppressed: isDefaultSessionAgentSuppressed(), payload: request.args })
        return { ok: true, value: { sessionId: 'created-remote-1' } }
      },
      stream: async () => (async function* () {})(),
    }
    await createPeerHostFeature({
      stateDirectory: join(dir, 'peer-feature'),
      ownerUserId: 'local',
      encryptionKey: new Uint8Array(32).fill(7),
    }).start({
      services: { rpc, dshContext: { get: (name: string) => (name === 'typertGateway' ? gateway : undefined) } },
      resources,
    } as never)
    try {
      const nativeLocal = rpc.resolve('peerHost/nativeLocal')
      assert.ok(nativeLocal)
      const scope = { hostId: 'local', targetHostId: 'local', workspaceId: 'ws-1', sessionId: null, scopeGeneration: 0 }
      await nativeLocal.handler(nativeLocal.action, {
        method: 'session/create',
        scope,
        payload: { args: { request: { workspaceId: 'ws-1' } } },
        suppressDefaultSessionAgent: true,
      })
      await nativeLocal.handler(nativeLocal.action, {
        method: 'session/create',
        scope,
        payload: { args: { request: { workspaceId: 'ws-1' } } },
      })
      assert.equal(observed[0]?.suppressed, true)
      assert.equal(observed[1]?.suppressed, false)
    } finally {
      await resources.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('临时会话运行期间切 Agent 与发人类消息均不污染全局记录，promote 后恢复正常记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-temp-guard-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  const tempResources = new FeatureResourceScopeImpl()
  try {
    // 准备一个可 attachSession 的工作区
    const attachedIds: string[] = []
    const tempDshContext = {
      get(name: string) {
        if (name === 'workspaceRegistry') {
          return {
            defaultWorkspaceId: 'ws-1',
            list: () => [{
              id: 'ws-1',
              cwd: dir,
              sessionIds: ['s-parent-dsh', ...attachedIds],
              attachSession: async (id: string) => { attachedIds.push(id) },
            }],
          }
        }
        return undefined
      },
    }
    const tempFeature = createTemporarySessionsFeature({ stateDirectory: dir })
    await tempFeature.start({
      services: {
        rpc: harness.rpc,
        settings: harness.settingsScope as never,
        dshContext: tempDshContext as never,
        nativeSessions: {
          get: (id: string) => harness.nativeSessionsMap.get(id),
          controller: harness.controller,
        } as never,
      } as never,
      resources: tempResources,
    } as never)

    await harness.callCli('session/set', { sessionId: 's-main', adapterId: 'codex' })
    harness.nativeSessionsMap.set('s-parent-dsh', { id: 's-parent-dsh', header: { id: 's-parent-dsh', cwd: dir }, events: [] })

    const createTarget = harness.rpc.resolve('temporarySessions/create')
    const promoteTarget = harness.rpc.resolve('temporarySessions/promote')
    assert.ok(createTarget && promoteTarget)
    const created = await createTarget.handler(createTarget.action, {
      parentSessionId: 's-parent-dsh',
      clientId: 'temp-guard-1',
      selectedText: 'Check this',
    }) as { record: { sessionId: string } }
    const tempSessionId = created.record.sessionId

    // 验证新实例 FileTemporarySessionStore 启动时同步预热 temporarySessionIds
    const reopenedStore = new FileTemporarySessionStore({ stateDirectory: dir })
    assert.equal(reopenedStore.isTemporarySession(tempSessionId), true)

    // 在临时会话内切 Agent 与发人类消息均不得覆盖全局 codex
    await harness.callCli('session/set', { sessionId: tempSessionId, adapterId: 'claude-code' })
    await harness.runLlmStream({
      sessionId: tempSessionId,
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'temp message' }] }],
    })
    const whileTemp = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(whileTemp.sessionId).adapterId, 'codex')

    // promote 为普通会话后，切换 Agent 与发消息可正常更新全局记录
    await promoteTarget.handler(promoteTarget.action, { sessionId: tempSessionId, workspaceId: 'ws-1' })
    await harness.callCli('session/set', { sessionId: tempSessionId, adapterId: 'claude-code' })
    const afterPromoteSet = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterPromoteSet.sessionId).adapterId, 'claude-code')

    // 直接通过 registry 改回 dsh（不走 cli/session/set），验证 promote 后 llm/stream 人类消息能更新全局记录
    harness.registry.setSession(tempSessionId, { adapterId: 'dsh' })
    await harness.runLlmStream({
      sessionId: tempSessionId,
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'now regular' }] }],
    })
    const afterPromoteDsh = await harness.controller.create({ workspaceId: 'ws-1' })
    assert.equal(harness.registry.getSession(afterPromoteDsh.sessionId).adapterId, 'dsh')
  } finally {
    await tempResources.dispose()
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSH Schedule new_once 与 new 目标保持原生 DSH 预设，且不破坏 this_session 外部 Agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-last-agent-schedule-'))
  const harness = await createFeatureHarness({ stateDirectory: dir })
  try {
    await harness.callCli('session/set', { sessionId: 's-user-codex', adapterId: 'codex' })

    // 1. new_once：DSH Schedule 先调 schedule/resolve-agent 再调 sessionController.create({ sessionId })
    await harness.triggerScheduleResolve('sched-once-1')
    await harness.controller.create({ workspaceId: 'ws-1', sessionId: 'sched-once-1' })
    assert.equal(harness.registry.getSession('sched-once-1').adapterId, 'dsh')

    // 2. new：DSH Schedule 先调 sessionController.create({ sessionId }) 再立即调 schedule/resolve-agent
    await harness.controller.create({ workspaceId: 'ws-1', sessionId: 'sched-new-1' })
    assert.equal(harness.registry.getSession('sched-new-1').adapterId, 'codex')
    await harness.triggerScheduleResolve('sched-new-1')
    assert.equal(harness.registry.getSession('sched-new-1').adapterId, 'dsh')
    assert.equal(harness.liveModelSelections.get('sched-new-1')?.at(-1)?.provider, 'deepseek')

    // 3. this_session：用户已有外部 Agent 会话被 Schedule 激活时必须保留原外部 Agent
    await harness.triggerScheduleResolve('s-user-codex')
    assert.equal(harness.registry.getSession('s-user-codex').adapterId, 'codex')
  } finally {
    await harness.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Client 复用已有空白会话重挂载时强制重读 Host 配置，并同步清理侧边栏旧角色与旧外部 Agent 缓存', async (t) => {
  clearSessionAdapters()
  t.after(() => clearSessionAdapters())

  const roleSnapshot = {
    slug: 'demo-role',
    name: '演示角色',
    avatar: 'builtin:lead',
    accentColor: 'mist' as const,
  }
  const hostConfigs = new Map<string, Record<string, unknown>>([
    ['blank-reuse-1', { adapterId: 'claude-code', modelId: 'sonnet', roleSlug: 'demo-role', roleSnapshot }],
    ['locked-hist-1', { adapterId: 'claude-code', modelId: 'sonnet' }],
  ])
  const getCalls: string[] = []
  const rpc = {
    async call(_channel: string, endpoint: string, payload: Record<string, unknown>) {
      if (endpoint === 'cli/session/get') {
        const sid = String(payload.sessionId)
        getCalls.push(sid)
        return { ok: true as const, value: hostConfigs.get(sid) ?? { adapterId: 'dsh' } }
      }
      if (endpoint === 'cli/catalog') {
        return {
          ok: true as const,
          value: [
            { id: 'claude-code', name: 'Claude Code', installed: true, enabled: true, version: '1.0', command: 'claude' },
            { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '1.0', command: 'codex' },
          ],
        }
      }
      if (endpoint === 'roles/list') return { ok: true as const, value: { roles: [] } }
      return { ok: true as const, value: {} }
    },
  }
  const locale = {
    bind: () => resolveCodingNsTranslator(),
    getSnapshot: () => ({ active: 'zh-CN', revision: 0 }),
    subscribe: () => () => undefined,
    register: () => () => undefined,
  } as never
  const registered = new Map<string, { component: (props: Record<string, unknown>) => ReactElement | null; inject: (sid: string) => Record<string, unknown> }>()
  const slots = {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(options: { id: string; inject: (sid: string) => Record<string, unknown> }, component: (props: Record<string, unknown>) => ReactElement | null) {
      registered.set(options.id, { component, inject: options.inject })
      return () => { registered.delete(options.id) }
    },
  }
  const disposeSlots = registerCliConversationSlots(slots as never, rpc as never, locale, undefined, undefined)
  t.after(() => disposeSlots())
  const agentEntry = registered.get('codingns4dsh-agent')!
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  }

  // 1. 首次进入空白会话 blank-reuse-1：显示 claude-code + 演示角色
  const mountBlank = (sessionId: string) => createHookRenderer(agentEntry.component, {
    ...agentEntry.inject(sessionId),
    useSession: (selector: (s: Record<string, unknown>) => unknown) => selector({ sessionId, blank: true }),
  })
  let view = mountBlank('blank-reuse-1')
  view.render()
  await flush()
  let el = view.render() as ReactElement<Record<string, unknown>>
  assert.equal(el.props['data-codingns-agent'], 'claude-code')
  assert.equal(el.props['data-codingns-role'], 'demo-role')
  assert.equal(sessionAdapterId('blank-reuse-1'), 'claude-code')
  assert.equal(sessionRoleSnapshot('blank-reuse-1')?.slug, 'demo-role')
  view.dispose()

  // 2. 5 秒 TTL 内，Host 将同一空白会话对齐为普通 codex（无角色）；重新挂载必须跳出缓存并清除旧角色快照
  hostConfigs.set('blank-reuse-1', { adapterId: 'codex', modelId: 'gpt-5-codex' })
  view = mountBlank('blank-reuse-1')
  view.render()
  await flush()
  el = view.render() as ReactElement<Record<string, unknown>>
  assert.equal(el.props['data-codingns-agent'], 'codex')
  assert.equal(el.props['data-codingns-role'], undefined)
  assert.equal(sessionAdapterId('blank-reuse-1'), 'codex')
  assert.equal(sessionRoleSnapshot('blank-reuse-1'), undefined)
  view.dispose()

  // 3. 5 秒 TTL 内，Host 将同一空白会话重置回纯 dsh；重新挂载必须更新为 dsh 并覆盖旧外部缓存
  hostConfigs.set('blank-reuse-1', { adapterId: 'dsh' })
  view = mountBlank('blank-reuse-1')
  view.render()
  await flush()
  el = view.render() as ReactElement<Record<string, unknown>>
  assert.equal(el.props['data-codingns-agent'], 'dsh')
  assert.equal(sessionAdapterId('blank-reuse-1'), 'dsh')
  assert.equal(sessionRoleSnapshot('blank-reuse-1'), undefined)
  view.dispose()

  // 4. 非空白（已锁定）历史会话在 5 秒 TTL 内重挂载仍复用缓存，不产生多余 session/get
  const mountLocked = (sessionId: string) => createHookRenderer(agentEntry.component, {
    ...agentEntry.inject(sessionId),
    useSession: (selector: (s: Record<string, unknown>) => unknown) => selector({ sessionId, blank: false, promptAttempted: true }),
  })
  const lockedCountBefore = getCalls.filter((id) => id === 'locked-hist-1').length
  let lockedView = mountLocked('locked-hist-1')
  lockedView.render()
  await flush()
  lockedView.dispose()
  lockedView = mountLocked('locked-hist-1')
  lockedView.render()
  await flush()
  lockedView.dispose()
  assert.equal(getCalls.filter((id) => id === 'locked-hist-1').length - lockedCountBefore, 1)
})
