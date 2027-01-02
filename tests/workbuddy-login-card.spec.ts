import assert from 'node:assert/strict'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { registerAgentProgressUi } from '../src/client/agent-progress.js'
import { createInteractionPresentationBridge } from '../src/dsh-capabilities/client/interaction-presentation-adapter.js'
import { publishSessionAdapter, removeSessionAdapter } from '../src/client/session-adapter-cache.js'
import { en as wbEn, zh as wbZh } from '../src/client/locales/workbuddyLogin.js'
import {
  WORKBUDDY_LOGIN_ACTIVE_POLL_MS,
  WORKBUDDY_LOGIN_DOCK_ID,
  WORKBUDDY_LOGIN_SUCCEEDED_DISMISS_MS,
  WorkBuddyLoginCard,
  parseWorkBuddyLoginState,
  registerWorkBuddyLoginUi,
} from '../src/client/workbuddy-login-card.js'
import { subscribeSubscriptionUsageRefresh } from '../src/client/subscription-refresh.js'
import { invalidateSubscriptionUsageCacheForHost } from '../src/client/subscription-slot.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import type { WorkBuddyLoginState } from '../src/shared/contracts/workbuddy-login.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

function makeTranslator(dict: Record<string, string>) {
  return (key: string, params?: Record<string, unknown>) => {
    const template = dict[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
  }
}

function makeLocale(dict: Record<string, string>) {
  const t = makeTranslator(dict)
  return {
    bind: () => t,
    getSnapshot: () => ({ revision: 0 }),
    subscribe: () => () => undefined,
    register: () => () => undefined,
  }
}

function makeState(overrides: Partial<WorkBuddyLoginState> = {}): WorkBuddyLoginState {
  return {
    sessionId: 'wb-1',
    status: 'pending',
    methodId: 'internal',
    authUrl: 'https://www.workbuddy.cn/login?state=abc%2B123',
    browserAutoOpened: false,
    startedAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:01.000Z',
    availableMethods: ['internal', 'external', 'iOA', 'selfhosted'],
    ...overrides,
  }
}

function collectElements(node: ReactNode, out: ReactElement<any>[] = []): ReactElement<any>[] {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  if (isValidElement(node)) {
    const element = node as ReactElement<any>
    out.push(element)
    collectElements(element.props?.children, out)
  }
  return out
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (isValidElement(node)) return collectText((node as ReactElement<any>).props?.children)
  return ''
}

function installFakeDocument(hidden = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let isHidden = hidden
  const doc = new EventTarget() as EventTarget & { hidden: boolean }
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => isHidden })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  return {
    doc,
    setHidden(value: boolean) {
      isHidden = value
      doc.dispatchEvent(new Event('visibilitychange'))
    },
    restore() {
      if (previous) Object.defineProperty(globalThis, 'document', previous)
      else Reflect.deleteProperty(globalThis, 'document')
    },
  }
}

test('双语词典完整覆盖 WorkBuddy 登录卡片全部文案并正确渲染各状态', () => {
  const enKeys = Object.keys(wbEn).sort()
  const zhKeys = Object.keys(wbZh).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.ok(enKeys.length >= 20)

  for (const [lang, dict] of [['en', wbEn], ['zh', wbZh]] as const) {
    const t = makeTranslator(dict)

    // idle 不渲染
    assert.equal(
      WorkBuddyLoginCard({ state: makeState({ status: 'idle' }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} }),
      null,
    )

    // starting
    const startingEl = WorkBuddyLoginCard({ state: makeState({ status: 'starting', authUrl: null }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(startingEl)
    const startingText = collectText(startingEl)
    assert.ok(startingText.includes(dict['workbuddyLogin.startingTitle']!), `${lang} missing startingTitle`)
    assert.ok(startingText.includes(dict['workbuddyLogin.cancel']!), `${lang} missing cancel`)

    // pending (auto-opened = true)
    const autoEl = WorkBuddyLoginCard({ state: makeState({ browserAutoOpened: true }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(autoEl)
    assert.ok(collectText(autoEl).includes(dict['workbuddyLogin.pendingAutoOpened']!))
    const autoLink = collectElements(autoEl).find(el => el.type === 'a')
    assert.ok(autoLink)
    assert.equal(autoLink.props.href, 'https://www.workbuddy.cn/login?state=abc%2B123')
    assert.equal(autoLink.props.target, '_blank')
    assert.equal(autoLink.props.rel, 'noopener noreferrer')

    // pending (auto-opened = false)
    const manualEl = WorkBuddyLoginCard({ state: makeState({ browserAutoOpened: false }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(manualEl)
    assert.ok(collectText(manualEl).includes(dict['workbuddyLogin.pendingManual']!))

    // pending method selector contains all bilingual method names
    const options = collectElements(manualEl).filter(el => el.type === 'option').map(el => collectText(el))
    assert.deepEqual(options, [
      dict['workbuddyLogin.method.internal'],
      dict['workbuddyLogin.method.external'],
      dict['workbuddyLogin.method.iOA'],
      dict['workbuddyLogin.method.selfhosted'],
    ])

    // succeeded (active turn)
    const okEl = WorkBuddyLoginCard({ state: makeState({ status: 'succeeded', authUrl: null, willContinueSession: true }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(okEl)
    assert.ok(collectText(okEl).includes(dict['workbuddyLogin.succeededTitle']!))
    assert.ok(collectText(okEl).includes(dict['workbuddyLogin.succeededHint']!))

    // succeeded (standalone retry with no active turn waiting)
    const standaloneOkEl = WorkBuddyLoginCard({ state: makeState({ status: 'succeeded', authUrl: null, willContinueSession: false }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(standaloneOkEl)
    assert.ok(collectText(standaloneOkEl).includes(dict['workbuddyLogin.succeededTitle']!))
    assert.ok(collectText(standaloneOkEl).includes(dict['workbuddyLogin.succeededStandaloneHint']!))
    assert.equal(collectText(standaloneOkEl).includes(dict['workbuddyLogin.succeededHint']!), false)

    // pending while switching login method
    const switchingEl = WorkBuddyLoginCard({ state: makeState({ status: 'pending' }), t, busyAction: 'restart', onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(switchingEl)
    assert.ok(collectText(switchingEl).includes(dict['workbuddyLogin.switching']!))

    // failed
    const failEl = WorkBuddyLoginCard({ state: makeState({ status: 'failed', authUrl: null, error: 'timeout' }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(failEl)
    assert.equal(failEl.props.role, 'alert')
    const failText = collectText(failEl)
    assert.ok(failText.includes(dict['workbuddyLogin.failedTitle']!))
    assert.ok(failText.includes('timeout'))
    assert.ok(failText.includes(dict['workbuddyLogin.retry']!))
    assert.ok(failText.includes(dict['workbuddyLogin.close']!))

    // cancelled
    const cancelEl = WorkBuddyLoginCard({ state: makeState({ status: 'cancelled', authUrl: null }), t, onCancel: () => {}, onRestart: () => {}, onDismiss: () => {} })
    assert.ok(cancelEl)
    const cancelText = collectText(cancelEl)
    assert.ok(cancelText.includes(dict['workbuddyLogin.cancelledTitle']!))
    assert.ok(cancelText.includes(dict['workbuddyLogin.retry']!))
    assert.ok(cancelText.includes(dict['workbuddyLogin.close']!))
  }
})

test('拒绝 javascript:/data:/file: 等非 http(s) 登录链接且不在单方式时渲染切换器', () => {
  const t = makeTranslator(wbZh)
  for (const unsafeUrl of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///etc/passwd', 'not-a-url']) {
    const parsed = parseWorkBuddyLoginState(makeState({ authUrl: unsafeUrl }))
    assert.ok(parsed)
    assert.equal(parsed.authUrl, null)
    const el = WorkBuddyLoginCard({
      state: makeState({ authUrl: unsafeUrl, availableMethods: ['internal'] }),
      t,
      onCancel: () => {},
      onRestart: () => {},
      onDismiss: () => {},
    })
    assert.ok(el)
    const elements = collectElements(el)
    assert.equal(elements.find(item => item.type === 'a'), undefined, `unsafe URL must not render <a>: ${unsafeUrl}`)
    assert.equal(elements.find(item => item.type === 'select'), undefined, 'single method must not render selector')
    assert.ok(collectText(el).includes(wbZh['workbuddyLogin.pendingNoUrl']!))
  }
})

test('非 WorkBuddy 会话与 idle/null 状态不渲染卡片也不产生空闲背景轮询', async t => {
  const fakeDoc = installFakeDocument(false)
  const scheduledDelays: number[] = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    scheduledDelays.push(delay ?? 0)
    return originalSetTimeout(fn, 60_000)
  }) as typeof setTimeout
  const calls: Array<{ endpoint: string; sessionId: string }> = []
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    fakeDoc.restore()
    for (const id of ['codex-1', 'dsh-1', 'wb-idle', 'unknown-1']) removeSessionAdapter(id)
  })
  publishSessionAdapter('codex-1', 'codex')
  publishSessionAdapter('dsh-1', 'dsh')
  publishSessionAdapter('wb-idle', 'workbuddy')

  let dockComponent: any
  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc: {
      async call(_channel: string, endpoint: string, payload: { sessionId: string }) {
        calls.push({ endpoint, sessionId: payload.sessionId })
        return { ok: true, value: null }
      },
    },
  } as never)

  const props = (sessionId: string, running: boolean) => ({
    sessionId,
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(dockComponent, props('codex-1', true), { checkHookOrder: true })
  try {
    assert.equal(renderer.render(props('codex-1', true)), null)
    await setImmediate()
    assert.equal(renderer.render(props('dsh-1', true)), null)
    await setImmediate()
    assert.equal(calls.length, 0, 'non-WorkBuddy sessions must never call workbuddy login status')

    // WorkBuddy idle (running=false): checks once on mount, does NOT keep polling.
    assert.equal(renderer.render(props('wb-idle', false)), null)
    await setImmediate()
    assert.deepEqual(calls, [{ endpoint: 'cli/workbuddy/login/status', sessionId: 'wb-idle' }])
    assert.deepEqual(scheduledDelays, [], 'idle WorkBuddy session with null state must not schedule polling')

    // Unknown adapter while running=true: probes session/get first; when null, falls back to one light status probe and stops when null.
    calls.length = 0
    assert.equal(renderer.render(props('unknown-1', true)), null)
    await setImmediate()
    await setImmediate()
    assert.deepEqual(calls, [
      { endpoint: 'cli/session/get', sessionId: 'unknown-1' },
      { endpoint: 'cli/workbuddy/login/status', sessionId: 'unknown-1' },
    ])
    assert.deepEqual(scheduledDelays, [], 'unknown adapter returning null must not keep polling')
  } finally {
    renderer.dispose()
    dispose()
  }
  assert.equal(dockComponent, undefined)
})

test('支持取消、切换方式、失败重试与 running 结束补查，且主动取消后不会重新弹出', async t => {
  const fakeDoc = installFakeDocument(false)
  const scheduledTimers: Array<{ delay: number; fn: () => void; cleared: boolean }> = []
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    const entry = { delay: delay ?? 0, fn: fn as () => void, cleared: false }
    scheduledTimers.push(entry)
    return entry as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: unknown) => {
    const entry = handle as { cleared?: boolean } | undefined
    if (entry && typeof entry === 'object' && 'cleared' in entry) entry.cleared = true
  }) as typeof clearTimeout

  const rpcCalls: Array<{ endpoint: string; payload: Record<string, unknown> }> = []
  let nextStatus: WorkBuddyLoginState | null = makeState({ sessionId: 'wb-flow', status: 'pending', methodId: 'internal' })
  let dockComponent: any

  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    fakeDoc.restore()
    removeSessionAdapter('wb-flow')
  })
  publishSessionAdapter('wb-flow', 'workbuddy')

  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc: {
      async call(_channel: string, endpoint: string, payload: Record<string, unknown>) {
        rpcCalls.push({ endpoint, payload })
        if (endpoint === 'cli/workbuddy/login/status') {
          return { ok: true, value: nextStatus }
        }
        if (endpoint === 'cli/workbuddy/login/restart') {
          nextStatus = makeState({
            sessionId: 'wb-flow',
            status: 'pending',
            methodId: (payload.methodId as WorkBuddyLoginState['methodId'] | undefined) ?? 'internal',
            updatedAt: '2027-01-02T00:00:05.000Z',
          })
          return { ok: true, value: nextStatus }
        }
        if (endpoint === 'cli/workbuddy/login/cancel') {
          nextStatus = makeState({
            sessionId: 'wb-flow',
            status: 'cancelled',
            authUrl: null,
            updatedAt: '2027-01-02T00:00:06.000Z',
          })
          return { ok: true, value: nextStatus }
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`)
      },
    },
  } as never)

  const props = (running: boolean) => ({
    sessionId: 'wb-flow',
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(dockComponent, props(true), { checkHookOrder: true })
  try {
    renderer.render(props(true))
    await setImmediate()
    let rendered = renderer.render(props(true))
    assert.ok(rendered)
    assert.equal(rendered.props.state.status, 'pending')
    assert.equal(scheduledTimers.at(-1)?.delay, WORKBUDDY_LOGIN_ACTIVE_POLL_MS)

    // 切换登录方式 -> 调用 cli/workbuddy/login/restart 并传 methodId
    rendered.props.onRestart('external')
    await setImmediate()
    rendered = renderer.render(props(false))
    await setImmediate()
    assert.ok(rendered)
    assert.equal(rendered.props.state.methodId, 'external')
    assert.ok(rpcCalls.some(c => c.endpoint === 'cli/workbuddy/login/restart' && c.payload.sessionId === 'wb-flow' && c.payload.methodId === 'external'))

    // 即使 running=false，pending 状态仍保持短周期轮询
    assert.ok(scheduledTimers.some(entry => !entry.cleared && entry.delay === WORKBUDDY_LOGIN_ACTIVE_POLL_MS))

    // 点击取消 -> 调用 cli/workbuddy/login/cancel，卡片立即收起并停止轮询
    const activeTimersBeforeCancel = scheduledTimers.filter(entry => !entry.cleared)
    rendered.props.onCancel()
    await setImmediate()
    assert.ok(rpcCalls.some(c => c.endpoint === 'cli/workbuddy/login/cancel' && c.payload.sessionId === 'wb-flow'))
    for (const entry of activeTimersBeforeCancel) assert.equal(entry.cleared, true)
    assert.equal(renderer.render(props(false)), null, 'card must collapse immediately after user cancels')

    // 模拟服务器在 running true -> false 补查时返回 failed 终态，卡片重新弹出
    nextStatus = makeState({ sessionId: 'wb-flow', status: 'failed', authUrl: null, error: 'expired', updatedAt: '2027-01-02T00:00:09.000Z' })
    renderer.render(props(true))
    await setImmediate()
    rendered = renderer.render(props(true))
    assert.ok(rendered)
    assert.equal(rendered.props.state.status, 'failed')
    renderer.render(props(false))
    await setImmediate()
    assert.ok(rpcCalls.filter(c => c.endpoint === 'cli/workbuddy/login/status').length >= 3)

    // 点击重试 -> 调用 cli/workbuddy/login/restart（不带 methodId）
    rendered.props.onRestart()
    await setImmediate()
    assert.ok(rpcCalls.some(c => c.endpoint === 'cli/workbuddy/login/restart' && c.payload.sessionId === 'wb-flow' && !('methodId' in c.payload)))

    // succeeded 状态在本地定时器触发后自动收起
    nextStatus = makeState({ sessionId: 'wb-flow', status: 'succeeded', authUrl: null, updatedAt: '2027-01-02T00:00:12.000Z' })
    rendered = renderer.render(props(true))
    await setImmediate()
    rendered = renderer.render(props(false))
    await setImmediate()
    rendered = renderer.render(props(false))
    assert.ok(rendered)
    assert.equal(rendered.props.state.status, 'succeeded')
    const dismissTimer = scheduledTimers.find(entry => !entry.cleared && entry.delay === WORKBUDDY_LOGIN_SUCCEEDED_DISMISS_MS)
    assert.ok(dismissTimer)
    dismissTimer.fn()
    assert.equal(renderer.render(props(false)), null, 'succeeded card must auto-dismiss after timer')
  } finally {
    renderer.dispose()
    dispose()
  }
})

test('旧版 Host 返回 CODINGNS_RPC_NOT_FOUND 后按 Host 静默退避且不影响其他 Host', async t => {
  const fakeDoc = installFakeDocument(false)
  const scheduledDelays: number[] = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    scheduledDelays.push(delay ?? 0)
    return originalSetTimeout(fn, 60_000)
  }) as typeof setTimeout
  const oldSession1 = createVirtualSessionId('wb-legacy-host', 's1')
  const oldSession2 = createVirtualSessionId('wb-legacy-host', 's2')
  const localSession = 'wb-local-ok'
  const called: string[] = []
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    fakeDoc.restore()
    for (const id of [oldSession1, oldSession2, localSession]) removeSessionAdapter(id)
  })
  publishSessionAdapter(oldSession1, 'workbuddy')
  publishSessionAdapter(oldSession2, 'workbuddy')
  publishSessionAdapter(localSession, 'workbuddy')

  let dockComponent: any
  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc: {
      async call(_channel: string, _endpoint: string, payload: { sessionId: string }) {
        called.push(payload.sessionId)
        if (payload.sessionId === oldSession1 || payload.sessionId === oldSession2) {
          return { ok: false, error: { code: 'CODINGNS_RPC_NOT_FOUND', message: '未知 Codingns4DSH RPC: cli/workbuddy/login/status' } }
        }
        return { ok: true, value: makeState({ sessionId: 'raw-remote', status: 'pending' }) }
      },
    },
  } as never)

  const props = (sessionId: string) => ({
    sessionId,
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running: true }),
  })
  const renderer = createHookRenderer(dockComponent, props(oldSession1), { checkHookOrder: true })
  try {
    assert.equal(renderer.render(props(oldSession1)), null)
    await setImmediate()
    assert.deepEqual(called, [oldSession1])
    assert.deepEqual(scheduledDelays, [])

    // 同一旧 Host 下的其他会话不再重复探测
    assert.equal(renderer.render(props(oldSession2)), null)
    await setImmediate()
    assert.deepEqual(called, [oldSession1])
    assert.deepEqual(scheduledDelays, [])

    // 本机 Host 仍正常弹出登录卡片并开启短周期轮询
    renderer.render(props(localSession))
    await setImmediate()
    const rendered = renderer.render(props(localSession))
    assert.ok(rendered)
    assert.equal(rendered.props.state.status, 'pending')
    assert.equal(scheduledDelays.at(-1), WORKBUDDY_LOGIN_ACTIVE_POLL_MS)
  } finally {
    renderer.dispose()
    dispose()
  }
})

test('页面隐藏时暂停轮询，切回可见时立即刷新，卸载时中止 AbortSignal 并清理定时器', async t => {
  const fakeDoc = installFakeDocument(false)
  const timers: Array<{ cleared: boolean; fn: () => void; delay: number }> = []
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    const entry = { cleared: false, fn: fn as () => void, delay: delay ?? 0 }
    timers.push(entry)
    return entry as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: unknown) => {
    const entry = handle as { cleared?: boolean } | undefined
    if (entry && typeof entry === 'object' && 'cleared' in entry) entry.cleared = true
  }) as typeof clearTimeout

  const signals: AbortSignal[] = []
  let requestCount = 0
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    fakeDoc.restore()
    removeSessionAdapter('wb-vis')
  })
  publishSessionAdapter('wb-vis', 'workbuddy')

  let dockComponent: any
  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc: {
      async call(_channel: string, _endpoint: string, _payload: unknown, signal?: AbortSignal) {
        requestCount += 1
        if (signal) signals.push(signal)
        return { ok: true, value: makeState({ sessionId: 'wb-vis', status: 'starting', authUrl: null }) }
      },
    },
  } as never)

  const props = {
    sessionId: 'wb-vis',
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running: true }),
  }
  const renderer = createHookRenderer(dockComponent, props, { checkHookOrder: true })
  try {
    renderer.render(props)
    await setImmediate()
    assert.equal(requestCount, 1)
    assert.equal(timers.filter(item => !item.cleared).length, 1)

    // 隐藏页面 -> 暂停定时器
    fakeDoc.setHidden(true)
    assert.equal(timers.filter(item => !item.cleared).length, 0)

    // 切回可见 -> 立即刷新一次并恢复定时器
    fakeDoc.setHidden(false)
    await setImmediate()
    assert.equal(requestCount, 2)
    assert.equal(timers.filter(item => !item.cleared).length, 1)
  } finally {
    renderer.dispose()
    dispose()
  }
  assert.equal(timers.filter(item => !item.cleared).length, 0, 'all timers must be cleared on unmount')
  assert.ok(signals.length >= 2 && signals.every(sig => sig.aborted), 'AbortSignals must abort on unmount')
})

test('在 conversation.input.dock 中独立挂载，不破坏 TodoDock / agent-progress / session-translation 包装链，slots 缺失时安静降级', async () => {
  assert.doesNotThrow(() => registerWorkBuddyLoginUi({} as never)())

  const core = new SlotCore()
  core.register({ name: 'root', children: { 'conversation.input.dock': { kind: 'list', scope: 'session' } } } as any, () => null)
  const slots = {
    register: core.register.bind(core),
    entries: core.entries.bind(core),
    subscribe: core.subscribe.bind(core),
    inject: (_name: string, mount: () => () => void) => mount(),
  }
  const nativeTodo = () => null
  const services = {
    slots,
    locale: makeLocale(wbZh),
    rpc: { async call() { return { ok: true, value: null } } },
  } as never
  const bridge = createInteractionPresentationBridge({ slots })
  const translationMarker = (props: { original: unknown }) => createElement('div', { 'data-test-translation': true }, props.original as any)

  const stopTranslation = bridge.todos(props => createElement(translationMarker, { original: props.original }), createElement)
  const stopProgress = registerAgentProgressUi(services)
  const stopLogin = registerWorkBuddyLoginUi(services)
  const removeNative = slots.register({ name: 'conversation.input.dock', id: 'todo', order: 0 } as any, nativeTodo)
  await setImmediate()

  const entries = slots.entries('conversation.input.dock')
  const todoEntry = entries.find(entry => entry.options.id === 'todo')
  const loginEntry = entries.find(entry => entry.options.id === WORKBUDDY_LOGIN_DOCK_ID)
  assert.ok(todoEntry)
  assert.ok(loginEntry)
  assert.equal(todoEntry.options.priority, -100)
  const outer = (todoEntry.component as any)({ sessionId: 's', useProjection: () => null })
  assert.equal(outer.type, translationMarker)
  assert.notEqual(outer.props.original.type, nativeTodo)

  stopLogin()
  assert.equal(slots.entries('conversation.input.dock').find(entry => entry.options.id === WORKBUDDY_LOGIN_DOCK_ID), undefined)
  stopProgress()
  stopTranslation()
  removeNative()
})

test('adapter 未缓存且 running 时先通过 session/get 识别 WorkBuddy，避免首轮返回 null 后漏弹登录卡片', async t => {
  const fakeDoc = installFakeDocument(false)
  const scheduledTimers: Array<{ delay: number; fn: () => void; cleared: boolean }> = []
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    const entry = { delay: delay ?? 0, fn: fn as () => void, cleared: false }
    scheduledTimers.push(entry)
    return entry as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: unknown) => {
    const entry = handle as { cleared?: boolean } | undefined
    if (entry && typeof entry === 'object' && 'cleared' in entry) entry.cleared = true
  }) as typeof clearTimeout
  const calls: Array<{ endpoint: string; sessionId: string }> = []
  let wbStatusCallCount = 0
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    fakeDoc.restore()
    removeSessionAdapter('wb-uncached')
    removeSessionAdapter('codex-uncached')
  })

  let dockComponent: any
  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc: {
      async call(_channel: string, endpoint: string, payload: { sessionId: string }) {
        calls.push({ endpoint, sessionId: payload.sessionId })
        if (endpoint === 'cli/session/get') {
          return { ok: true, value: { adapterId: payload.sessionId === 'wb-uncached' ? 'workbuddy' : 'codex' } }
        }
        if (endpoint === 'cli/workbuddy/login/status') {
          wbStatusCallCount += 1
          if (wbStatusCallCount === 1) return { ok: true, value: null }
          return { ok: true, value: makeState({ sessionId: payload.sessionId, status: 'pending', willContinueSession: true }) }
        }
        return { ok: true, value: null }
      },
    },
  } as never)

  const props = (sessionId: string, running: boolean) => ({
    sessionId,
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(dockComponent, props('codex-uncached', true), { checkHookOrder: true })
  try {
    // 非 WorkBuddy 未缓存会话：session/get 返回 codex 后不再调用 workbuddy login status
    assert.equal(renderer.render(props('codex-uncached', true)), null)
    await setImmediate()
    assert.equal(renderer.render(props('codex-uncached', true)), null)
    await setImmediate()
    assert.deepEqual(calls, [{ endpoint: 'cli/session/get', sessionId: 'codex-uncached' }])
    assert.equal(wbStatusCallCount, 0)

    // WorkBuddy 未缓存会话：先 session/get 识别为 workbuddy，首轮 status 返回 null 仍保持轮询，第二轮弹出卡片
    calls.length = 0
    assert.equal(renderer.render(props('wb-uncached', false)), null)
    assert.equal(renderer.render(props('wb-uncached', true)), null)
    await setImmediate()
    assert.equal(renderer.render(props('wb-uncached', true)), null)
    await setImmediate()
    assert.equal(wbStatusCallCount, 1)
    const nextPollTimer = scheduledTimers.find((entry) => !entry.cleared && entry.delay === WORKBUDDY_LOGIN_ACTIVE_POLL_MS)
    assert.ok(nextPollTimer)

    // 触发下一次定时轮询，返回 pending 后弹出登录卡片
    nextPollTimer.fn()
    await setImmediate()
    const rendered = renderer.render(props('wb-uncached', true))
    assert.ok(rendered)
    assert.equal(rendered.props.state.status, 'pending')
    assert.equal(rendered.props.state.willContinueSession, true)
    assert.equal(wbStatusCallCount, 2)
  } finally {
    renderer.dispose()
    dispose()
  }
})

test('登录进入 succeeded 时通知用量视图刷新且同一成功态只触发一次，卸载后不再收到事件', async t => {
  const fakeDoc = installFakeDocument(false)
  t.after(() => {
    fakeDoc.restore()
    removeSessionAdapter('wb-refresh-1')
  })
  publishSessionAdapter('wb-refresh-1', 'workbuddy')

  const rpc = {
    async call(_channel: string, endpoint: string) {
      if (endpoint === 'cli/workbuddy/login/status') {
        return { ok: true, value: status }
      }
      return { ok: true, value: null }
    },
  }
  let status: WorkBuddyLoginState = makeState({ sessionId: 'wb-refresh-1', status: 'pending', updatedAt: '2027-01-02T00:00:01.000Z' })
  const events: Array<{ adapterId: string; sessionId?: string; force?: boolean }> = []
  const unsubscribe = subscribeSubscriptionUsageRefresh(rpc as never, (event) => events.push(event))

  let dockComponent: any
  const dispose = registerWorkBuddyLoginUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      register: (_options: Record<string, unknown>, component: unknown) => {
        dockComponent = component
        return () => { dockComponent = undefined }
      },
    },
    locale: makeLocale(wbZh),
    rpc,
  } as never)

  const props = (running: boolean) => ({
    sessionId: 'wb-refresh-1',
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(dockComponent, props(true), { checkHookOrder: true })
  try {
    renderer.render(props(true))
    await setImmediate()
    assert.equal(events.length, 0)

    // 进入 succeeded -> 立即触发一次 force 刷新通知
    status = makeState({ sessionId: 'wb-refresh-1', status: 'succeeded', authUrl: null, updatedAt: '2027-01-02T00:00:10.000Z' })
    renderer.render(props(false))
    await setImmediate()
    await setImmediate()
    assert.deepEqual(events, [{ adapterId: 'workbuddy', sessionId: 'wb-refresh-1', force: true }])

    // 同一 succeeded 快照再次轮询 -> 不重复触发
    renderer.render(props(true))
    await setImmediate()
    assert.equal(events.length, 1)

    // 按 Host 精准清理缓存，不误伤其他 PeerHost 或其他适配器
    const cache = new Map<string, { usage: unknown; capturedAt: number }>([
      [JSON.stringify(['workbuddy', '', '', 'wb-refresh-1', '']), { usage: {}, capturedAt: 1 }],
      [JSON.stringify(['workbuddy', '', '', createVirtualSessionId('peer-a', 'wb-remote'), '']), { usage: {}, capturedAt: 1 }],
      [JSON.stringify(['codex', '', '', 'wb-refresh-1', '']), { usage: {}, capturedAt: 1 }],
    ])
    invalidateSubscriptionUsageCacheForHost(cache, 'workbuddy', 'wb-refresh-1')
    assert.deepEqual([...cache.keys()], [
      JSON.stringify(['workbuddy', '', '', createVirtualSessionId('peer-a', 'wb-remote'), '']),
      JSON.stringify(['codex', '', '', 'wb-refresh-1', '']),
    ])

    // 退订后新成功事件不再触发旧监听器
    unsubscribe()
    status = makeState({ sessionId: 'wb-refresh-1', status: 'succeeded', authUrl: null, updatedAt: '2027-01-02T00:01:00.000Z' })
    renderer.render(props(false))
    await setImmediate()
    assert.equal(events.length, 1)
  } finally {
    unsubscribe()
    renderer.dispose()
    dispose()
  }
})
