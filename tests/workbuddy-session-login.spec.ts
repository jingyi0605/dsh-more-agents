import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SpawnOptions, spawn } from 'node:child_process'
import { WorkBuddyCliDriver } from '../data/build/dist/host/cli-adapters/codebuddy-driver.js'
import {
  WORKBUDDY_SUPPRESSED_BROWSER_VALUE,
  inferWorkBuddyDefaultLoginMethod,
  isWorkBuddyAuthRequiredError,
  resolveWorkBuddyAuthCandidates,
  resolveWorkBuddyAuthFilePath,
  sanitizeWorkBuddyLoginError,
} from '../data/build/dist/host/cli-adapters/workbuddy-auth.js'
import { JsonRpcRequestError } from '../data/build/dist/host/cli-adapters/json-rpc-process.js'
import { sanitizeWorkBuddyAuthUrl } from '../data/build/dist/shared/contracts/workbuddy-login.js'
import { isPeerHostHttpRoute } from '../data/build/dist/shared/peer-host-http-routes.js'
import { classifyPeerHostPlane } from '../data/build/dist/shared/contracts/cross-host-agent.js'

function createFixture(t: { after(fn: () => void): void }, productJson?: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'codingns-wb-login-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'WorkBuddy')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const dist = join(app, 'resources/app.asar.unpacked/cli/dist')
  const configRoot = join(root, 'config')
  mkdirSync(dirname(entry), { recursive: true })
  mkdirSync(dist, { recursive: true })
  mkdirSync(configRoot, { recursive: true })
  writeFileSync(entry, '')
  writeFileSync(join(dist, 'codebuddy-headless.js'), '')
  if (productJson !== undefined) {
    writeFileSync(join(app, 'resources/app.asar.unpacked/cli/product.json'), JSON.stringify(productJson), 'utf8')
  }
  return { root, app, entry, configRoot }
}

function detected() {
  return { status: 0, stdout: '2.181.0\n--acp  Start ACP', stderr: '' } as never
}

interface FakeProcessRecord {
  readonly index: number
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
  readonly requests: Array<{ id?: number | string; method?: string; params?: Record<string, unknown> }>
  readonly sendNotification: (method: string, params: Record<string, unknown>) => void
  readonly resolvePendingAuth: (result?: unknown) => void
  readonly rejectPendingAuth: (code: number, message: string, data?: unknown) => void
  closed: boolean
}

function createAuthAcpHarness(behavior: {
  readonly authMethods?: readonly ({ readonly id: string; readonly name?: string } | string)[]
  readonly requireAuthOnProcess?: (procIndex: number) => boolean
  readonly failAuthAfterSuccess?: boolean
  readonly authUrlFor?: (procIndex: number, methodId: string) => string | undefined
  readonly autoCompleteAuth?: boolean
  readonly rejectAuth?: (procIndex: number) => { code: number; message: string; data?: unknown } | undefined
  readonly promptReply?: string
  readonly sessionId?: string
  readonly duplicateAuthUrl?: boolean
}) {
  const processes: FakeProcessRecord[] = []
  let authenticatedGlobally = false
  let processSeq = 0

  const run = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const index = processSeq++
    const child = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let pendingAuthId: number | string | undefined
    let authedInThisProcess = false
    const record: FakeProcessRecord = {
      index,
      command,
      args,
      options,
      requests: [],
      closed: false,
      sendNotification(method, params) {
        if (!record.closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
      },
      resolvePendingAuth(result = {}) {
        if (pendingAuthId === undefined || record.closed) return
        authedInThisProcess = true
        authenticatedGlobally = true
        const id = pendingAuthId
        pendingAuthId = undefined
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
      },
      rejectPendingAuth(code, message, data) {
        if (pendingAuthId === undefined || record.closed) return
        const id = pendingAuthId
        pendingAuthId = undefined
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } })}\n`)
      },
    }
    processes.push(record)

    const shouldRequireAuth = (): boolean => {
      if (behavior.failAuthAfterSuccess) return true
      if (authedInThisProcess) return false
      if (behavior.requireAuthOnProcess !== undefined) return behavior.requireAuthOnProcess(index)
      return !authenticatedGlobally
    }

    const stdin = {
      write(data: string) {
        const request = JSON.parse(data) as { id?: number | string; method?: string; params?: Record<string, unknown> }
        record.requests.push(request)
        if (request.id === undefined) return true

        if (request.method === 'initialize') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: {
              protocolVersion: 1,
              authMethods: behavior.authMethods ?? [
                { id: 'internal', name: 'WeChat' },
                { id: 'external', name: 'Google/GitHub' },
                { id: 'iOA', name: 'iOA' },
                { id: 'selfhosted', name: 'Self-hosted' },
              ],
            },
          })}\n`)
          return true
        }

        if (request.method === 'session/new' || request.method === 'session/load') {
          if (shouldRequireAuth()) {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: request.id,
              error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } },
            })}\n`)
            return true
          }
          const sessionId = typeof request.params?.sessionId === 'string'
            ? request.params.sessionId
            : (behavior.sessionId ?? 'wb-session-1')
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId } })}\n`)
          return true
        }

        if (request.method === 'authenticate') {
          pendingAuthId = request.id
          const methodId = String(request.params?.methodId ?? '')
          const authUrl = behavior.authUrlFor?.(index, methodId)
            ?? `https://www.workbuddy.cn/login?method=${methodId}&attempt=${index}`
          queueMicrotask(() => {
            if (record.closed) return
            record.sendNotification('_codebuddy.ai/authUrl', { authUrl, provider: methodId })
            if (behavior.duplicateAuthUrl) {
              record.sendNotification('_codebuddy.ai/authUrl', { authUrl, provider: methodId })
            }
            const rejection = behavior.rejectAuth?.(index)
            if (rejection !== undefined) {
              setTimeout(() => record.rejectPendingAuth(rejection.code, rejection.message, rejection.data), 10)
            } else if (behavior.autoCompleteAuth) {
              setTimeout(() => record.resolvePendingAuth({ ok: true }), 15)
            }
          })
          return true
        }

        if (request.method === 'session/prompt') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: behavior.promptReply ?? 'LOGIN_OK' } } },
          })}\n`)
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })}\n`)
          return true
        }

        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n`)
        return true
      },
    }

    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        if (!record.closed) {
          record.closed = true
          stdout.end()
          stderr.end()
          queueMicrotask(() => child.emit('close', 0))
        }
        return true
      },
    })
  }) as typeof spawn

  return { processes, run }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('WorkBuddy 5.13.2 认证路径对齐：新文件、.migrated 与 .logged-out 注入 CODEBUDDY_AUTH_FILE_PATH 且抑制 BROWSER', async (t) => {
  for (const marker of ['workbuddy-desktop.info', 'workbuddy-desktop.info.migrated', 'workbuddy-desktop.info.logged-out'] as const) {
    const f = createFixture(t)
    const authDir = join(f.configRoot, 'auth')
    mkdirSync(authDir, { recursive: true })
    writeFileSync(join(authDir, marker), '{}', 'utf8')
    const expectedAuthPath = join(authDir, 'workbuddy-desktop.info')
    assert.equal(resolveWorkBuddyAuthFilePath(f.configRoot), expectedAuthPath)

    const harness = createAuthAcpHarness({ requireAuthOnProcess: () => false })
    const driver = new WorkBuddyCliDriver({
      platform: 'win32',
      commandPath: f.entry,
      configRoot: f.configRoot,
      environment: { WORKBUDDY_ELECTRON_PATH: '', CODEBUDDY_AUTH_FILE_PATH: '' },
      spawnSync: detected,
      spawn: harness.run,
    })
    t.after(() => driver.dispose())
    for await (const event of driver.executeTurn({ sessionId: `marker-${marker}`, messages: [], prompt: 'hi' })) void event
    assert.equal(harness.processes[0]?.options.env?.CODEBUDDY_AUTH_FILE_PATH, expectedAuthPath)
    assert.equal(harness.processes[0]?.options.env?.BROWSER, WORKBUDDY_SUPPRESSED_BROWSER_VALUE)
  }

  // 无新路径标记时保留旧路径兼容（不注入 CODEBUDDY_AUTH_FILE_PATH），但仍抑制 BROWSER。
  const fLegacy = createFixture(t)
  assert.equal(resolveWorkBuddyAuthFilePath(fLegacy.configRoot), undefined)
  const legacyHarness = createAuthAcpHarness({ requireAuthOnProcess: () => false })
  const legacyDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: fLegacy.entry,
    configRoot: fLegacy.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '', CODEBUDDY_AUTH_FILE_PATH: '' },
    spawnSync: detected,
    spawn: legacyHarness.run,
  })
  t.after(() => legacyDriver.dispose())
  for await (const event of legacyDriver.executeTurn({ sessionId: 'legacy', messages: [], prompt: 'hi' })) void event
  assert.equal(legacyHarness.processes[0]?.options.env?.CODEBUDDY_AUTH_FILE_PATH, '')
  assert.equal(legacyHarness.processes[0]?.options.env?.BROWSER, WORKBUDDY_SUPPRESSED_BROWSER_VALUE)

  // 显式指定 CODEBUDDY_AUTH_FILE_PATH 时保持不变。
  const fExplicit = createFixture(t)
  mkdirSync(join(fExplicit.configRoot, 'auth'), { recursive: true })
  writeFileSync(join(fExplicit.configRoot, 'auth/workbuddy-desktop.info.migrated'), '', 'utf8')
  const explicitPath = join(fExplicit.root, 'custom.info')
  const explicitHarness = createAuthAcpHarness({ requireAuthOnProcess: () => false })
  const explicitDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: fExplicit.entry,
    configRoot: fExplicit.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '', CODEBUDDY_AUTH_FILE_PATH: explicitPath },
    spawnSync: detected,
    spawn: explicitHarness.run,
  })
  t.after(() => explicitDriver.dispose())
  for await (const event of explicitDriver.executeTurn({ sessionId: 'explicit', messages: [], prompt: 'hi' })) void event
  assert.equal(explicitHarness.processes[0]?.options.env?.CODEBUDDY_AUTH_FILE_PATH, explicitPath)
  assert.deepEqual(
    resolveWorkBuddyAuthCandidates(fExplicit.root, fExplicit.configRoot, 'win32', { CODEBUDDY_AUTH_FILE_PATH: explicitPath }),
    [explicitPath],
  )
  assert.deepEqual(
    resolveWorkBuddyAuthCandidates(fExplicit.root, fExplicit.configRoot, 'win32', {}),
    [join(fExplicit.configRoot, 'auth/workbuddy-desktop.info')],
  )
  assert.deepEqual(
    resolveWorkBuddyAuthCandidates(fLegacy.root, fLegacy.configRoot, 'win32', {}),
    [join(fLegacy.root, 'AppData/Local/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info')],
  )
})

test('默认登录方式从 product.json endpoint 推断：国际站 external，国内站 internal', (t) => {
  const fIntl = createFixture(t, { endpoint: 'https://www.workbuddy.ai' })
  const fCn = createFixture(t, { endpoint: 'https://www.workbuddy.cn' })
  const fCodebuddyAi = createFixture(t, { endpoint: 'https://www.codebuddy.ai' })
  const fEmpty = createFixture(t)

  assert.equal(
    inferWorkBuddyDefaultLoginMethod([join(fIntl.app, 'resources/app.asar.unpacked/cli/product.json')], readFileSync),
    'external',
  )
  assert.equal(
    inferWorkBuddyDefaultLoginMethod([join(fCodebuddyAi.app, 'resources/app.asar.unpacked/cli/product.json')], readFileSync),
    'external',
  )
  assert.equal(
    inferWorkBuddyDefaultLoginMethod([join(fCn.app, 'resources/app.asar.unpacked/cli/product.json')], readFileSync),
    'internal',
  )
  assert.equal(
    inferWorkBuddyDefaultLoginMethod([join(fEmpty.app, 'resources/app.asar.unpacked/cli/product.json')], readFileSync),
    'internal',
  )
})

test('未登录命中 -32000 自动触发 authenticate、捕获 authUrl、打开本机浏览器并无缝续跑首轮与恢复', async (t) => {
  const f = createFixture(t, { endpoint: 'https://www.workbuddy.ai' })
  const openedUrls: string[] = []
  const harness = createAuthAcpHarness({
    duplicateAuthUrl: true,
    promptReply: 'SEAMLESS_REPLY',
  })
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    openBrowser: async (url) => { openedUrls.push(url); return true },
    shouldOpenBrowser: () => true,
    loginSucceededRetentionMs: 250,
  })
  t.after(() => driver.dispose())

  const eventsPromise = (async () => {
    const collected = []
    for await (const event of driver.executeTurn({
      sessionId: 'sess-1',
      modelId: 'claude-sonnet-4',
      messages: [],
      prompt: 'hello',
    })) {
      collected.push(event)
    }
    return collected
  })()

  await waitForCondition(() => driver.getWorkBuddyLoginState('sess-1')?.status === 'pending'
    && driver.getWorkBuddyLoginState('sess-1')?.browserAutoOpened === true)
  const pending = driver.getWorkBuddyLoginState('sess-1')!
  assert.equal(pending.methodId, 'external')
  assert.equal(pending.authUrl, 'https://www.workbuddy.cn/login?method=external&attempt=0')
  assert.equal(pending.browserAutoOpened, true)
  assert.equal(pending.willContinueSession, true)
  assert.deepEqual(openedUrls, ['https://www.workbuddy.cn/login?method=external&attempt=0'])
  assert.deepEqual(pending.availableMethods, ['internal', 'external', 'iOA', 'selfhosted'])

  // 同一进程完成登录并自动续跑 session/new -> session/set_model -> session/prompt
  harness.processes[0]!.resolvePendingAuth({ ok: true })
  const events = await eventsPromise

  assert.equal(harness.processes.length, 1)
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'authenticate').length, 1)
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'session/new').length, 2)
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'session/set_model').length, 1)
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'session/prompt').length, 1)
  assert.equal(events.some((e) => e.type === 'text-delta' && e.text === 'SEAMLESS_REPLY'), true)
  assert.deepEqual(events.at(-1), { type: 'finish', reason: 'stop' })
  assert.equal(driver.getWorkBuddyLoginState('sess-1')?.status, 'succeeded')
  assert.equal(driver.getWorkBuddyLoginState('sess-1')?.willContinueSession, true)
  await waitForCondition(() => driver.getWorkBuddyLoginState('sess-1') === null, 1_000)
})

test('session/load 未登录且为远程会话时抑制 Host 浏览器弹窗，登录后自动恢复会话', async (t) => {
  const f = createFixture(t, { endpoint: 'https://www.workbuddy.cn' })
  const openedUrls: string[] = []
  const harness = createAuthAcpHarness({ autoCompleteAuth: true, promptReply: 'RESUMED_OK' })
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    openBrowser: async (url) => { openedUrls.push(url); return true },
    shouldOpenBrowser: () => false,
  })
  t.after(() => driver.dispose())

  const events = []
  for await (const event of driver.executeTurn({
    sessionId: 'remote-sess',
    providerSessionId: 'existing-wb-id',
    messages: [],
    prompt: 'continue',
  })) {
    events.push(event)
  }
  assert.equal(openedUrls.length, 0)
  assert.equal(driver.getWorkBuddyLoginState('remote-sess')?.browserAutoOpened, false)
  assert.equal(driver.getWorkBuddyLoginState('remote-sess')?.methodId, 'internal')
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'session/load').length, 2)
  assert.equal(events.some((e) => e.type === 'session-binding' && e.providerSessionId === 'existing-wb-id'), true)
  assert.equal(events.some((e) => e.type === 'text-delta' && e.text === 'RESUMED_OK'), true)
  assert.deepEqual(events.at(-1), { type: 'finish', reason: 'stop' })
})

test('登录后再次返回 -32000 不会无限循环登录', async (t) => {
  const f = createFixture(t)
  const harness = createAuthAcpHarness({ failAuthAfterSuccess: true, autoCompleteAuth: true })
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => driver.dispose())

  await assert.rejects(async () => {
    for await (const event of driver.executeTurn({ sessionId: 'loop-guard', messages: [], prompt: 'hi' })) void event
  }, /Authentication required/u)
  assert.equal(harness.processes[0]!.requests.filter((r) => r.method === 'authenticate').length, 1)
  assert.equal(harness.processes[0]!.closed, true)
})

test('并发双会话命中未登录时单飞复用，单一取消不终止另一会话，登录后各自完成', async (t) => {
  const f = createFixture(t)
  const harness = createAuthAcpHarness({ promptReply: 'COALESCED_OK' })
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => driver.dispose())

  const turnA = (async () => {
    const out = []
    for await (const e of driver.executeTurn({ sessionId: 'sess-a', messages: [], prompt: 'a' })) out.push(e)
    return out
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('sess-a')?.status === 'pending')

  const turnB = (async () => {
    const out = []
    for await (const e of driver.executeTurn({ sessionId: 'sess-b', messages: [], prompt: 'b' })) out.push(e)
    return out
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('sess-b')?.status === 'pending')

  // 两个会话只发起一次 authenticate
  assert.equal(harness.processes.flatMap((p) => p.requests).filter((r) => r.method === 'authenticate').length, 1)
  assert.equal(
    driver.getWorkBuddyLoginState('sess-a')?.authUrl,
    driver.getWorkBuddyLoginState('sess-b')?.authUrl,
  )

  harness.processes[0]!.resolvePendingAuth({ ok: true })
  const [eventsA, eventsB] = await Promise.all([turnA, turnB])
  assert.deepEqual(eventsA.at(-1), { type: 'finish', reason: 'stop' })
  assert.deepEqual(eventsB.at(-1), { type: 'finish', reason: 'stop' })
  assert.equal(harness.processes.flatMap((p) => p.requests).filter((r) => r.method === 'authenticate').length, 1)
})

test('并发双会话时单会话 AbortSignal 只取消自身，全部取消才关闭登录进程', async (t) => {
  const f = createFixture(t)
  const harness = createAuthAcpHarness({})
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => driver.dispose())

  const abortA = new AbortController()
  const abortB = new AbortController()

  const turnA = (async () => {
    for await (const e of driver.executeTurn({ sessionId: 'a', messages: [], prompt: 'a', signal: abortA.signal })) void e
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('a')?.status === 'pending')

  const turnB = (async () => {
    for await (const e of driver.executeTurn({ sessionId: 'b', messages: [], prompt: 'b', signal: abortB.signal })) void e
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('b')?.status === 'pending')

  abortA.abort()
  await assert.rejects(turnA, /取消/u)
  assert.equal(harness.processes[0]!.closed, false)
  assert.equal(driver.getWorkBuddyLoginState('b')?.status, 'pending')

  // 确认 S1 退出后 S2 仍可正常完成登录并续跑
  const abortB2 = new AbortController()
  const turnB2 = (async () => {
    const out = []
    for await (const e of driver.executeTurn({ sessionId: 'b2', messages: [], prompt: 'b2', signal: abortB2.signal })) out.push(e)
    return out
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('b2')?.status === 'pending')
  abortB.abort()
  await assert.rejects(turnB, /取消/u)
  assert.equal(harness.processes[0]!.closed, false)
  abortB2.abort()
  await assert.rejects(turnB2, /取消/u)
  assert.equal(harness.processes[0]!.closed, true)
  assert.equal(driver.getWorkBuddyLoginState('b2')?.status, 'cancelled')
})

test('restart 切换登录方式立即返回新链接，等待中的回合无缝切换到新进程续跑', async (t) => {
  const f = createFixture(t, { endpoint: 'https://www.workbuddy.cn' })
  const harness = createAuthAcpHarness({ promptReply: 'SWITCHED_OK' })
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: harness.run,
    openBrowser: async () => true,
    shouldOpenBrowser: () => true,
  })
  t.after(() => driver.dispose())

  const turnPromise = (async () => {
    const out = []
    for await (const e of driver.executeTurn({ sessionId: 'switch-sess', messages: [], prompt: 'hi' })) out.push(e)
    return out
  })()

  await waitForCondition(() => driver.getWorkBuddyLoginState('switch-sess')?.status === 'pending')
  assert.equal(driver.getWorkBuddyLoginState('switch-sess')?.methodId, 'internal')

  const restarted = await driver.restartWorkBuddyLogin('switch-sess', { methodId: 'external', allowBrowserOpen: false })
  assert.equal(restarted?.status, 'pending')
  assert.equal(restarted?.methodId, 'external')
  assert.equal(restarted?.browserAutoOpened, false)
  assert.equal(restarted?.authUrl, 'https://www.workbuddy.cn/login?method=external&attempt=1')
  assert.equal(harness.processes[0]!.closed, true)
  assert.equal(harness.processes[1]!.closed, false)

  harness.processes[1]!.resolvePendingAuth({ ok: true })
  const events = await turnPromise
  assert.equal(events.some((e) => e.type === 'text-delta' && e.text === 'SWITCHED_OK'), true)
  assert.deepEqual(events.at(-1), { type: 'finish', reason: 'stop' })
  assert.equal(harness.processes[1]!.closed, true)
})

test('cancel RPC、超时与失败均脱敏并彻底回收进程', async (t) => {
  const f = createFixture(t)
  // 1) 超时
  const timeoutHarness = createAuthAcpHarness({})
  const timeoutDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: timeoutHarness.run,
    shouldOpenBrowser: () => false,
    loginTimeoutMs: 50,
  })
  t.after(() => timeoutDriver.dispose())
  await assert.rejects(async () => {
    for await (const e of timeoutDriver.executeTurn({ sessionId: 'timeout-sess', messages: [], prompt: 'hi' })) void e
  }, /超时/u)
  assert.equal(timeoutDriver.getWorkBuddyLoginState('timeout-sess')?.status, 'failed')
  assert.equal(timeoutHarness.processes[0]!.closed, true)

  // 2) cancel RPC
  const cancelHarness = createAuthAcpHarness({})
  const cancelDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: cancelHarness.run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => cancelDriver.dispose())
  const cancelTurn = (async () => {
    for await (const e of cancelDriver.executeTurn({ sessionId: 'cancel-rpc', messages: [], prompt: 'hi' })) void e
  })()
  await waitForCondition(() => cancelDriver.getWorkBuddyLoginState('cancel-rpc')?.status === 'pending')
  const cancelledState = cancelDriver.cancelWorkBuddyLogin('cancel-rpc')
  assert.equal(cancelledState?.status, 'cancelled')
  assert.equal(cancelledState?.willContinueSession, false)
  await assert.rejects(cancelTurn, /取消/u)
  assert.equal(cancelHarness.processes[0]!.closed, true)

  // 3) 失败脱敏
  const failHarness = createAuthAcpHarness({
    rejectAuth: () => ({
      code: -32000,
      message: 'Login failed with access_token=super-secret-token and Bearer abc.def.ghi?state=secret-state',
    }),
  })
  const failDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: failHarness.run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => failDriver.dispose())
  await assert.rejects(async () => {
    for await (const e of failDriver.executeTurn({ sessionId: 'fail-sess', messages: [], prompt: 'hi' })) void e
  }, (error: Error) => {
    assert.equal(error.message.includes('super-secret-token'), false)
    assert.equal(error.message.includes('abc.def.ghi'), false)
    assert.equal(error.message.includes('secret-state'), false)
    return true
  })
  const failedState = failDriver.getWorkBuddyLoginState('fail-sess')
  assert.equal(failedState?.status, 'failed')
  assert.equal(failedState?.error?.includes('super-secret-token'), false)
  assert.equal(failedState?.error?.includes('abc.def.ghi'), false)
  assert.equal(failHarness.processes[0]!.closed, true)
})

test('URL 校验、错误识别、脱敏工具及 PeerHost 路由白名单', () => {
  assert.equal(sanitizeWorkBuddyAuthUrl('https://www.workbuddy.cn/login?a=1&b=2'), 'https://www.workbuddy.cn/login?a=1&b=2')
  assert.equal(sanitizeWorkBuddyAuthUrl('http://127.0.0.1:8080/callback'), 'http://127.0.0.1:8080/callback')
  assert.equal(sanitizeWorkBuddyAuthUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeWorkBuddyAuthUrl('file:///etc/passwd'), null)
  assert.equal(sanitizeWorkBuddyAuthUrl('https://example.com/\nfoo'), null)
  assert.equal(sanitizeWorkBuddyAuthUrl(''), null)

  assert.equal(isWorkBuddyAuthRequiredError(new JsonRpcRequestError(-32000, { category: 'auth' }, 'nope')), true)
  assert.equal(isWorkBuddyAuthRequiredError(new JsonRpcRequestError(-32000, undefined, 'Authentication required')), true)
  assert.equal(isWorkBuddyAuthRequiredError(new JsonRpcRequestError(-32001, { category: 'auth' }, 'Authentication required')), false)
  assert.equal(isWorkBuddyAuthRequiredError(new JsonRpcRequestError(-32000, { category: 'network' }, 'timeout')), false)

  const sanitized = sanitizeWorkBuddyLoginError('token=my-secret Bearer xyz123 https://u:p@example.com/auth?code=abc&state=st')
  assert.equal(sanitized.includes('my-secret'), false)
  assert.equal(sanitized.includes('xyz123'), false)
  assert.equal(sanitized.includes('u:p@'), false)
  assert.equal(sanitized.includes('=abc'), false)
  assert.equal(sanitized.includes('=st'), false)

  for (const endpoint of [
    'cli/workbuddy/login/status',
    'cli/workbuddy/login/cancel',
    'cli/workbuddy/login/restart',
  ]) {
    assert.equal(isPeerHostHttpRoute('POST', `/api/codingns/${endpoint}`), true)
    assert.equal(classifyPeerHostPlane('/codingns', endpoint), 'agent')
  }
})

test('restart 切换新 rpc 后 interrupt、权限审批与提问均绑定到新进程，standalone 重登 willContinueSession 为 false', async (t) => {
  const f = createFixture(t, { endpoint: 'https://www.workbuddy.cn' })
  const responses: Array<Record<string, unknown>> = []
  let promptSeen = false
  const procs: Array<{
    requests: Array<{ id?: number | string; method?: string; params?: Record<string, unknown> }>
    sendServerRequest: (msg: Record<string, unknown>) => void
    resolveAuth: () => void
    closed: boolean
  }> = []
  const run = ((_cmd: string, _args: readonly string[]) => {
    const child = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let pendingAuthId: number | string | undefined
    let authed = false
    const proc = {
      requests: [] as Array<{ id?: number | string; method?: string; params?: Record<string, unknown> }>,
      closed: false,
      sendServerRequest(msg: Record<string, unknown>) {
        if (!proc.closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
      },
      resolveAuth() {
        if (pendingAuthId === undefined || proc.closed) return
        authed = true
        const id = pendingAuthId
        pendingAuthId = undefined
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`)
      },
    }
    procs.push(proc)
    const stdin = {
      write(data: string) {
        const msg = JSON.parse(data) as Record<string, unknown>
        if (typeof msg.method === 'string') proc.requests.push(msg as any)
        else responses.push(msg)
        if (msg.id === undefined || typeof msg.method !== 'string') return
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'internal' }, { id: 'external' }] } })}\n`)
          return
        }
        if (msg.method === 'session/new') {
          if (!authed) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } })}\n`)
          } else {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wb-rebound' } })}\n`)
          }
          return
        }
        if (msg.method === 'authenticate') {
          pendingAuthId = msg.id as number | string
          const methodId = String((msg.params as Record<string, unknown>)?.methodId ?? 'internal')
          queueMicrotask(() => {
            if (!proc.closed) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '_codebuddy.ai/authUrl', params: { authUrl: `https://www.workbuddy.cn/login?m=${methodId}` } })}\n`)
          })
          return
        }
        if (msg.method === 'session/prompt') {
          promptSeen = true
          queueMicrotask(() => {
            proc.sendServerRequest({
              id: 901,
              method: 'session/request_permission',
              params: {
                sessionId: 'wb-rebound',
                toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
                options: [
                  { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
                  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
                ],
              },
            })
            proc.sendServerRequest({
              id: 902,
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Pick one',
                requestedSchema: { type: 'object', properties: { answer: { type: 'string', title: 'Answer' } }, required: ['answer'] },
              },
            })
          })
          return
        }
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
      },
    }
    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        if (!proc.closed) {
          proc.closed = true
          stdout.end()
          stderr.end()
          queueMicrotask(() => child.emit('close', 0))
        }
        return true
      },
    })
  }) as typeof spawn

  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    commandPath: f.entry,
    configRoot: f.configRoot,
    environment: { WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: detected,
    spawn: run,
    shouldOpenBrowser: () => false,
  })
  t.after(() => driver.dispose())

  const turnEvents: unknown[] = []
  const turnPromise = (async () => {
    for await (const e of driver.executeTurn({ sessionId: 'rebind-sess', messages: [], prompt: 'go' })) {
      turnEvents.push(e)
    }
  })()
  await waitForCondition(() => driver.getWorkBuddyLoginState('rebind-sess')?.status === 'pending')
  await driver.restartWorkBuddyLogin('rebind-sess', { methodId: 'external', allowBrowserOpen: false })
  assert.equal(procs[0]!.closed, true)
  assert.equal(procs[1]!.closed, false)

  procs[1]!.resolveAuth()
  await waitForCondition(() => promptSeen)
  await waitForCondition(() =>
    turnEvents.some((e) => (e as { type?: string }).type === 'permission-request')
    && turnEvents.some((e) => (e as { type?: string }).type === 'question-request'))

  const permEvent = turnEvents.find((e) => (e as { type?: string }).type === 'permission-request') as { requestId: string }
  const qEvent = turnEvents.find((e) => (e as { type?: string }).type === 'question-request') as { requestId: string }
  await driver.respondPermission('rebind-sess', { requestId: permEvent.requestId, approved: true })
  await driver.respondQuestion('rebind-sess', { requestId: qEvent.requestId, answers: [{ id: 'answer', selected: ['yes'] }] })
  assert.equal(responses.some((r) => r.id === 901 && (r.result as any)?.outcome?.optionId === 'allow'), true)
  assert.equal(responses.some((r) => r.id === 902 && (r.result as any)?.action === 'accept' && (r.result as any)?.content?.answer === 'yes'), true)

  await driver.interrupt('rebind-sess')
  assert.equal(procs[1]!.requests.some((r) => r.method === 'session/cancel'), true)
  await assert.rejects(turnPromise)
  assert.equal(procs[1]!.closed, true)

  // Standalone 重登（无等待续跑的 executeTurn）完成后 willContinueSession 必须为 false
  const standaloneState = await driver.restartWorkBuddyLogin('standalone-sess', { methodId: 'internal', allowBrowserOpen: false })
  assert.equal(standaloneState?.status, 'pending')
  assert.equal(standaloneState?.willContinueSession, false)
  procs[2]!.resolveAuth()
  await waitForCondition(() => driver.getWorkBuddyLoginState('standalone-sess')?.status === 'succeeded')
  assert.equal(driver.getWorkBuddyLoginState('standalone-sess')?.willContinueSession, false)
  assert.equal(procs[2]!.closed, true)
})
