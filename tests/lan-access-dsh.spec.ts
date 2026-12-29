import assert from 'node:assert/strict'
import test from 'node:test'
import { createECDH, randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { connect as connectTcp, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeatureRegistry } from '../data/build/dist/features/index.js'
import { createLanAccessDshFeature } from '../data/build/dist/host/features/index.js'
import {
  LanAccessDshProxy,
  LanAccessDshRequestTransform,
  PEER_HOST_AUTH_PATHS,
  DEFAULT_LOGIN_PROTECTION_COOKIE_NAME,
  InMemoryLanAccessDshLoginStore,
  createLanAccessDshRpcHandler,
  createLoginProtectionConfig,
  createNodeLanAccessDshRuntime,
  isAllowedWebSocketUpgradePath,
  isPeerHostRouteRequest,
  registerWorkspaceMcpLanRoute,
  refreshLoginProtectionSession,
  resolveLanAccessDshStartPort,
  resolvePeerHostAuthResponse,
  synthLanResponse,
  verifyPeerHostAccessToken,
  verifyLoginProtectionSession,
  normalizeLanAccessDshConfig,
  normalizeLanAccessDshRpcBody,
  resolveLoginProtectionCookieName,
  rewriteLanAccessDshRequestHeaders,
  type LanAccessDshRuntime,
  type LanAccessDshStream,
} from '../data/build/dist/host/lan-access-dsh.js'
import { PwaPushService, createLanAccessDshPwaProvider } from '../data/build/dist/host/modules/pwa/index.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { isLocalUpdateRequest } from '../data/build/dist/host/rpc.js'
import { DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS, type CodingNsSettings } from '../data/build/dist/shared/contracts/config.js'
import { isPeerHostHttpRoute } from '../data/build/dist/shared/peer-host-http-routes.js'
import { PEER_HOST_HTTP_PROXY_RULES } from '../data/build/dist/host/modules/peer-host/host-api-proxy-service.js'

class FakeStream implements LanAccessDshStream {
  readonly pipes: LanAccessDshStream[] = []
  destroyed = false
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()

  pipe(destination: LanAccessDshStream): LanAccessDshStream { this.pipes.push(destination); return destination }
  destroy(): void { this.destroyed = true; this.emit('close') }
  once(event: 'error' | 'close' | 'connect', listener: (...args: unknown[]) => void): LanAccessDshStream {
    const wrapped = (...args: unknown[]): void => { this.listeners.get(event)?.delete(wrapped); listener(...args) }
    const listeners = this.listeners.get(event) ?? new Set()
    listeners.add(wrapped)
    this.listeners.set(event, listeners)
    return this
  }
  emit(event: 'error' | 'close' | 'connect', ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
  }
}

class FakeRuntime implements LanAccessDshRuntime {
  readonly accepted = new Map<string, (socket: LanAccessDshStream) => void>()
  readonly connected: number[] = []
  readonly closed: number[] = []
  detected: readonly number[] = [9080]

  listListenHosts(): readonly string[] { return ['0.0.0.0', '192.168.1.10'] }
  async detectDshPorts(): Promise<readonly number[]> { return this.detected }
  async listen(config: { listenHost: string; listenPort: number }, onConnection: (socket: LanAccessDshStream) => void): Promise<{ actualPort: number; close: () => Promise<void> }> {
    this.accepted.set(config.listenHost, onConnection)
    return { actualPort: config.listenPort || 43123, close: async () => { this.closed.push(config.listenPort) } }
  }
  connect(dshPort: number, onConnect: (socket: LanAccessDshStream) => void): void { this.connected.push(dshPort); onConnect(new FakeStream()) }
  accept(host = '0.0.0.0'): FakeStream { const socket = new FakeStream(); this.accepted.get(host)?.(socket); return socket }
}

class FakeSettings {
  private readonly listeners = new Set<(next: CodingNsSettings, prev: CodingNsSettings) => void | Promise<void>>()
  private value: CodingNsSettings

  constructor(value: CodingNsSettings) { this.value = value }

  get(): CodingNsSettings { return this.value }

  watch(listener: (next: CodingNsSettings, prev: CodingNsSettings) => void | Promise<void>): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async commit(value: CodingNsSettings): Promise<void> {
    const previous = this.value
    this.value = value
    await Promise.all([...this.listeners].map((listener) => listener(value, previous)))
  }

  async update(patch: object): Promise<void> {
    const next = patch as Partial<CodingNsSettings>
    await this.commit({
      ...this.value,
      ...next,
      lanAccessDsh: { ...this.value.lanAccessDsh, ...(next.lanAccessDsh ?? {}) },
    })
  }
}

test('登录保护 Cookie 名称支持按 DSH 实例隔离', () => {
  assert.equal(DEFAULT_LOGIN_PROTECTION_COOKIE_NAME, 'dsh_codingns_session')
  assert.equal(resolveLoginProtectionCookieName('dsh_codingns_stage0'), 'dsh_codingns_stage0')
  assert.equal(resolveLoginProtectionCookieName(''), DEFAULT_LOGIN_PROTECTION_COOKIE_NAME)
  assert.equal(resolveLoginProtectionCookieName('invalid cookie name'), DEFAULT_LOGIN_PROTECTION_COOKIE_NAME)
})

test('配置只包含监听地址、监听端口和 DSH 本地端口', () => {
  assert.deepEqual(normalizeLanAccessDshConfig({ listenHost: '0.0.0.0', listenPort: 13080, dshPort: 9080 }), { listenHost: '0.0.0.0', listenPort: 13080, dshPort: 9080 })
  assert.equal(normalizeLanAccessDshConfig({ listenHost: '10.0.0.8', listenPort: 13080, dshPort: 9080 }, ['0.0.0.0', '10.0.0.8']).listenHost, '10.0.0.8')
  assert.throws(() => normalizeLanAccessDshConfig({ listenHost: '10.0.0.2', listenPort: 13080, dshPort: 9080 }), /监听地址/u)
  assert.throws(() => normalizeLanAccessDshConfig({ listenHost: '0.0.0.0', listenPort: 13080, dshPort: 0 }), /dshPort/u)
})

test('自动探测单个 DSH 端口并始终转发到该端口', async () => {
  const runtime = new FakeRuntime()
  const proxy = new LanAccessDshProxy(runtime)
  const snapshot = await proxy.start({ listenHost: '0.0.0.0', listenPort: 13080 })
  assert.equal(snapshot.dshPort, 9080)
  const local = runtime.accept()
  assert.deepEqual(runtime.connected, [9080])
  assert.equal(local.pipes.length, 1)
  await proxy.stop()
  assert.deepEqual(runtime.closed, [13080])
  assert.equal(local.destroyed, true)
})

test('多个 DSH 实例要求手动指定端口', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = [9080, 9081]
  const proxy = new LanAccessDshProxy(runtime)
  await assert.rejects(() => proxy.start({ listenPort: 13080 }), /多个 DSH/u)
  const snapshot = await proxy.start({ listenPort: 13080, dshPort: 9081 })
  assert.equal(snapshot.dshPort, 9081)
})

test('启动前按探测结果选择 DSH Web 端口', () => {
  assert.equal(resolveLanAccessDshStartPort(18789, [18789]), 18789)
  assert.equal(resolveLanAccessDshStartPort(18789, [19234]), 19234)
  assert.equal(resolveLanAccessDshStartPort(0, [19234]), 19234)
  assert.equal(resolveLanAccessDshStartPort(undefined, [19234]), 19234)
  assert.equal(resolveLanAccessDshStartPort(18789, []), 18789)
  assert.equal(resolveLanAccessDshStartPort(9081, [9080, 9081]), 9081)
  assert.throws(() => resolveLanAccessDshStartPort(undefined, []), /未能自动探测/u)
  assert.throws(() => resolveLanAccessDshStartPort(9082, [9080, 9081]), /多个 DSH/u)
})

test('启动前探测到唯一新端口时改用新端口', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = [19234]
  const proxy = new LanAccessDshProxy(runtime)
  const snapshot = await proxy.start({ listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789 })
  assert.equal(snapshot.dshPort, 19234)
  runtime.accept()
  assert.deepEqual(runtime.connected, [19234])
  await proxy.stop()
})

test('探测失败时沿用已保存的 DSH 端口', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = []
  const proxy = new LanAccessDshProxy(runtime)
  const snapshot = await proxy.start({ listenPort: 13080, dshPort: 18789 })
  assert.equal(snapshot.dshPort, 18789)
  await proxy.stop()
})

test('当前进程 DSH Web 端口存在时探测不再混入环境变量端口', async () => {
  const previous = process.env.PORT
  process.env.PORT = '18789'
  try {
    const runtime = createNodeLanAccessDshRuntime(19234)
    assert.deepEqual([...await runtime.detectDshPorts()], [19234])
  } finally {
    if (previous === undefined) delete process.env.PORT
    else process.env.PORT = previous
  }
})

test('启动时探测到 DSH 端口变化则回写设置', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = [19234]
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: false, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789, pwa: DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS },
  })
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(runtime), settings)
  const snapshot = await handler('start', { listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789 }) as { dshPort: number }
  assert.equal(snapshot.dshPort, 19234)
  assert.equal(settings.get().lanAccessDsh.dshPort, 19234)
  assert.equal(settings.get().lanAccessDsh.pwa.enabled, DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS.enabled)
})

test('启动时探测端口未变化则不改写设置', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = [18789]
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: true, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789, pwa: DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS },
  })
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(runtime), settings)
  const snapshot = await handler('start', { listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789 }) as { dshPort: number }
  assert.equal(snapshot.dshPort, 18789)
  assert.equal(settings.get().lanAccessDsh.dshPort, 18789)
  assert.equal(settings.get().lanAccessDsh.autoStart, true)
})

test('局域网代理改写上游 Host/Origin 并保留 WebSocket 升级', () => {
  const request = new TextEncoder().encode([
    'POST /api/session/list HTTP/1.1',
    'Host: 10.255.0.83:13080',
    'Origin: http://10.255.0.83:13080',
    'Connection: keep-alive',
    '',
    '',
  ].join('\r\n'))
  const rewritten = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(request, '127.0.0.1:3080'))
  assert.match(rewritten, /Host: 127\.0\.0\.1:3080/u)
  assert.match(rewritten, /Origin: http:\/\/127\.0\.0\.1:3080/u)
  assert.match(rewritten, /Connection: close/u)

  const upgrade = new TextEncoder().encode([
    'GET /api/remote.mux HTTP/1.1',
    'Host: 10.255.0.83:13080',
    'Origin: http://10.255.0.83:13080',
    'Connection: Upgrade',
    'Upgrade: websocket',
    '',
    '',
  ].join('\r\n'))
  const rewrittenUpgrade = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(upgrade, '127.0.0.1:3080'))
  assert.match(rewrittenUpgrade, /Connection: Upgrade/u)
  assert.match(rewrittenUpgrade, /Upgrade: websocket/u)
})

test('局域网代理为无 Origin 的服务端请求补齐 loopback Origin', () => {
  const request = new TextEncoder().encode([
    'HEAD /api/session.export?sessionId=session-1 HTTP/1.1',
    'Host: 10.255.0.83:13080',
    'Connection: keep-alive',
    '',
    '',
  ].join('\r\n'))
  const rewritten = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(request, '127.0.0.1:3080'))
  assert.match(rewritten, /Host: 127\.0\.0\.1:3080/u)
  assert.match(rewritten, /Origin: http:\/\/127\.0\.0\.1:3080/u)
})

test('局域网代理兼容未包装 args 的 Connection RPC 请求', () => {
  const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))
  const decode = (value: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(value)) as unknown
  const oldBody = encode({ type: 'client-request', rpcId: 'rpc-1', method: 'session/list', payload: { _request: {} } })
  assert.deepEqual(decode(normalizeLanAccessDshRpcBody('/api/session/list', 'POST', oldBody)), {
    type: 'client-request',
    rpcId: 'rpc-1',
    method: 'session/list',
    payload: { args: { _request: {} } },
  })

  const wrapped = encode({ type: 'client-request', payload: { args: { _request: {} } } })
  assert.deepEqual(normalizeLanAccessDshRpcBody('/api/session/list', 'POST', wrapped), wrapped)
  assert.deepEqual(normalizeLanAccessDshRpcBody('/api/session/list', 'GET', oldBody), oldBody)
  assert.deepEqual(normalizeLanAccessDshRpcBody('/workspace/list', 'POST', oldBody), oldBody)
  assert.deepEqual(normalizeLanAccessDshRpcBody('/api/session/list', 'POST', encode({ payload: { _request: {} } })), encode({ payload: { _request: {} } }))
  const codingNsBody = encode({ type: 'client-request', rpcId: 'rpc-codingns', method: 'codingns/settings/get', payload: {} })
  assert.deepEqual(normalizeLanAccessDshRpcBody('/api/codingns/settings/get', 'POST', codingNsBody), codingNsBody)
})

test('局域网代理重写 RPC 正文时同步更新 Content-Length', async () => {
  const body = new TextEncoder().encode(JSON.stringify({ type: 'client-request', rpcId: 'rpc-2', method: 'session/list', payload: { _request: {} } }))
  const request = new TextEncoder().encode([
    'POST /api/session/list HTTP/1.1',
    'Host: 10.255.0.83:13080',
    'Content-Length: ' + body.length,
    'Connection: keep-alive',
    '',
    '',
  ].join('\r\n'))
  const transform = new LanAccessDshRequestTransform('127.0.0.1:3080')
  const chunks: Uint8Array[] = []
  await new Promise<void>((resolve, reject) => {
    transform.on('data', (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)))
    transform.once('end', resolve)
    transform.once('error', reject)
    transform.end(new Uint8Array([...request, ...body]))
  })
  const output = new TextDecoder().decode(new Uint8Array(chunks.reduce<number[]>((all, chunk) => [...all, ...chunk], [])))
  const [head, outputBody] = output.split('\r\n\r\n', 2)
  assert.match(head ?? '', /Content-Length: \d+/u)
  assert.equal(Number(head?.match(/Content-Length: (\d+)/u)?.[1]), new TextEncoder().encode(outputBody ?? '').length)
  assert.deepEqual(JSON.parse(outputBody ?? '{}'), { type: 'client-request', rpcId: 'rpc-2', method: 'session/list', payload: { args: { _request: {} } } })
})

test('Host 模块独立登记 lanAccessDsh RPC，停用后注销', async () => {
  const table = new CodingNsRpcTable()
  const registry = new FeatureRegistry({ rpc: table })
  registry.register(createLanAccessDshFeature({ runtime: new FakeRuntime() }))
  await registry.reconcile(['lanAccessDsh'])
  assert.deepEqual(table.namespaces(), ['lanAccessDsh'])
  assert.notEqual(table.resolve('lanAccessDsh/addresses'), null)
  await registry.disable('lanAccessDsh')
  assert.deepEqual(table.namespaces(), [])
})

test('局域网访问设置通过 Host RPC 持久化并可刷新回读', async () => {
  const runtime = new FakeRuntime()
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: false, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 0, pwa: DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS },
  })
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(runtime), settings)
  const next = { autoStart: true, listenHost: '192.168.1.10', listenPort: 13081, dshPort: 3080, pwa: { enabled: true, serviceWorker: true, installPrompt: false, notifications: 'push' as const } }

  assert.deepEqual(await handler('settings/get', {}), settings.get().lanAccessDsh)
  assert.deepEqual(await handler('settings/set', next), next)
  assert.deepEqual(settings.get().lanAccessDsh, next)
})

test('PWA 设置未携带时保留当前档位，显式非法枚举回落到最保守档位', async () => {
  const runtime = new FakeRuntime()
  // 移动端卡片保存过的档位：局域网卡片只改监听映射时必须原样保留。
  const savedPwa = { enabled: true, serviceWorker: true, installPrompt: false, notifications: 'local' as const }
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: false, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 0, pwa: savedPwa },
  })
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(runtime), settings)
  const saved = await handler('settings/set', { autoStart: true, listenHost: '0.0.0.0', listenPort: 13081, dshPort: 0 }) as { pwa: unknown }
  assert.deepEqual(saved.pwa, savedPwa)
  const normalized = await handler('settings/set', {
    autoStart: false, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 0,
    pwa: { enabled: true, serviceWorker: true, installPrompt: true, notifications: 'silent' },
  }) as { pwa: { notifications: string; serviceWorker: boolean } }
  assert.equal(normalized.pwa.notifications, 'off')
  assert.equal(normalized.pwa.serviceWorker, true)
})

test('PWA 状态与推送 RPC：未提供推送服务时给出稳定错误，提供后覆盖订阅全流程', async () => {
  const runtime = new FakeRuntime()
  const proxy = new LanAccessDshProxy(runtime)
  proxy.setPwaProvider(createLanAccessDshPwaProvider({ readSettings: () => ({ enabled: true, serviceWorker: true, installPrompt: true, notifications: 'push' }) }))
  const handler = createLanAccessDshRpcHandler(proxy)
  const status = await handler('pwa/status', {}) as { manifest: boolean; serviceWorker: boolean; assetPaths: readonly string[] }
  assert.equal(status.manifest, true)
  assert.equal(status.serviceWorker, true)
  assert.ok(status.assetPaths.some((path) => path.endsWith('apple-touch-icon.png')))
  await assert.rejects(() => Promise.resolve(handler('pwa/vapid', {})), /推送服务未启用/u)

  const stateDir = await mkdtemp(join(tmpdir(), 'codingns4dsh-rpc-push-'))
  const push = new PwaPushService({ stateDir })
  const handlerWithPush = createLanAccessDshRpcHandler(proxy, undefined, new InMemoryLanAccessDshLoginStore(), { push })
  const vapid = await handlerWithPush('pwa/vapid', {}) as { available: boolean; publicKey: string }
  assert.equal(vapid.available, true)
  assert.equal(Buffer.from(vapid.publicKey, 'base64url').length, 65)
  const client = createECDH('prime256v1')
  client.generateKeys()
  const subscribed = await handlerWithPush('pwa/push/subscribe', {
    endpoint: 'https://push.example.com/sub/rpc',
    keys: { p256dh: client.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    label: 'test-agent',
  }) as { subscriptions: number }
  assert.equal(subscribed.subscriptions, 1)
  assert.deepEqual(await handlerWithPush('pwa/push/status', {}), { available: true, subscriptions: 1 })
  assert.deepEqual(await handlerWithPush('pwa/push/unsubscribe', { endpoint: 'https://push.example.com/sub/rpc' }), { removed: true })
  await assert.rejects(() => Promise.resolve(handlerWithPush('pwa/push/subscribe', { endpoint: 'not-a-url', keys: {} })), /推送订阅参数无效/u)
})

test('启用登录保护时同一次 RPC 返回中继会话，避免启用后立即被新规则拦截', async () => {
  const runtime = new FakeRuntime()
  const store = new InMemoryLanAccessDshLoginStore()
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(runtime), undefined, store)
  const result = await handler('login/set', {
    enabled: true,
    username: 'jackson',
    password: 'password123',
    timeoutSeconds: 1800,
    scopes: { lan: true, relay: true },
  }) as { enabled: boolean; scopes: { lan: boolean; relay: boolean }; relaySession?: { token?: string } }
  assert.equal(result.enabled, true)
  assert.deepEqual(result.scopes, { lan: true, relay: true })
  assert.equal(typeof result.relaySession?.token, 'string')
})

test('登录保护中继票据可在有效期内滚动续签', async () => {
  const store = new InMemoryLanAccessDshLoginStore()
  const handler = createLanAccessDshRpcHandler(new LanAccessDshProxy(new FakeRuntime()), undefined, store)
  const result = await handler('login/set', {
    enabled: true,
    username: 'jackson',
    password: 'password123',
    timeoutSeconds: 1800,
    scopes: { lan: true, relay: true },
  }) as { relaySession: { token: string; expiresAt: string } }
  const refreshed = await handler('login/session/refresh', { token: result.relaySession.token, scope: 'relay' }) as { token: string; expiresAt: string }
  assert.notEqual(refreshed.token, result.relaySession.token)
  assert.ok(Date.parse(refreshed.expiresAt) > Date.parse(result.relaySession.expiresAt) - 1000)
  assert.equal(await verifyLoginProtectionSession(store, refreshed.token, 'relay'), true)
})

test('自动启动时若已保存端口与探测结果不一致则更新配置', async () => {
  const runtime = new FakeRuntime()
  runtime.detected = [19234]
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: true, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 18789, pwa: DEFAULT_LAN_ACCESS_DSH_PWA_SETTINGS },
  })
  const registry = new FeatureRegistry({ rpc: new CodingNsRpcTable(), settings, dshWebPort: 19234 })
  registry.register(createLanAccessDshFeature({ runtime }))
  await registry.reconcile(['lanAccessDsh'])
  runtime.accept()
  assert.deepEqual(runtime.connected, [19234])
  assert.equal(settings.get().lanAccessDsh.dshPort, 19234)
  await registry.disable('lanAccessDsh')
})

test('Host 启动时按持久化配置自动启动映射，运行中修改选项不会重启映射', async () => {
  const runtime = new FakeRuntime()
  const settings = new FakeSettings({
    controlBaseUrl: 'https://channel.codingns.com:1443',
    controlBaseUrls: ['https://channel.codingns.com:1443'],
    modules: {},
    lanAccessDsh: { autoStart: true, listenHost: '0.0.0.0', listenPort: 13080, dshPort: 0 },
  })
  const services = { rpc: new CodingNsRpcTable(), settings, dshWebPort: 3080 }
  const registry = new FeatureRegistry({ ...services })
  registry.register(createLanAccessDshFeature({ runtime }))
  await registry.reconcile(['lanAccessDsh'])
  runtime.accept()
  assert.deepEqual(runtime.connected, [9080])
  assert.equal(runtime.accepted.has('0.0.0.0'), true)

  await settings.commit({ ...settings.get(), lanAccessDsh: { ...settings.get().lanAccessDsh, autoStart: false } })
  assert.deepEqual(runtime.closed, [])
  await registry.disable('lanAccessDsh')
  assert.deepEqual(runtime.closed, [13080])
})

function peerHostAuthRequest(path: string, body: unknown, authorization?: string): { method: string; path: string; headers: Record<string, string>; body: Uint8Array } {
  return {
    method: 'POST',
    path,
    headers: authorization === undefined ? {} : { authorization },
    body: new TextEncoder().encode(JSON.stringify(body ?? {})),
  }
}

function readAuthResponse(response: Uint8Array | undefined): { status: number; body: Record<string, unknown> } {
  assert.ok(response !== undefined)
  const [head, body] = new TextDecoder().decode(response).split('\r\n\r\n', 2)
  return { status: Number(/^HTTP\/1\.1 (\d+)/u.exec(head ?? '')?.[1] ?? '0'), body: JSON.parse(body ?? '{}') as Record<string, unknown> }
}

test('PeerHost 目标侧登录端点只在校验通过时签发票据', () => {
  const config = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const accepted = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }),
    config,
    new Set(),
  ))
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.expiresIn, 1800)
  assert.equal(typeof accepted.body.accessToken, 'string')
  assert.equal(accepted.body.accessToken, verifyPeerHostAccessToken(config, String(accepted.body.accessToken)) ? accepted.body.accessToken : '')
  assert.equal(verifyPeerHostAccessToken(config, 'forged-token'), false)
  assert.equal(verifyPeerHostAccessToken(null, 'forged-token'), true)

  assert.equal(readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'wrong-password' }),
    config,
    new Set(),
  )).status, 401)
  assert.equal(readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson' }),
    config,
    new Set(),
  )).status, 401)

  const notProtected = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'anyone', password: 'anything' }),
    null,
    new Set(),
  ))
  assert.equal(notProtected.status, 200)
  assert.match(String(notProtected.body.accessToken), /^open\./u)
})

test('PeerHost 票据可刷新，撤销后刷新与代理校验同时失效', () => {
  const config = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }),
    config,
    new Set(),
  )).body
  const refreshed = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.refresh, { refreshToken: issued.refreshToken }),
    config,
    new Set(),
  )).body
  assert.notEqual(refreshed.accessToken, issued.accessToken)
  assert.equal(verifyPeerHostAccessToken(config, String(refreshed.accessToken)), true)

  assert.equal(readAuthResponse(resolvePeerHostAuthResponse(peerHostAuthRequest(PEER_HOST_AUTH_PATHS.refresh, {}), config, new Set())).status, 401)
  const revoked = new Set([String(refreshed.accessToken)])
  assert.equal(readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.refresh, { refreshToken: refreshed.accessToken }),
    config,
    revoked,
  )).status, 401)
  const loggedOut = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.logout, {}, `Bearer ${String(refreshed.refreshToken)}`),
    config,
    revoked,
  ))
  assert.equal(loggedOut.status, 200)
  assert.equal(verifyPeerHostAccessToken(config, String(refreshed.refreshToken), revoked), false)
})

test('PeerHost 出站白名单只覆盖固定资源路由', () => {
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/codingns/host/status' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/codingns/peerHost/nativeLocal' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/codingns/cli/session/get' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/codingns/cli/models' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'GET', path: '/api/codingns/cli/catalog' }), false)
  assert.equal(isPeerHostRouteRequest({ method: 'GET', path: '/api/workspaces' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/workspaces' }), false)
  assert.equal(isPeerHostRouteRequest({ method: 'GET', path: '/api/admin/users' }), false)
})

test('PeerHost 发送端 HTTP 路由均可进入目标 Bearer 校验，WebSocket 保持原范围', () => {
  for (const rule of PEER_HOST_HTTP_PROXY_RULES) {
    for (const method of rule.methods) assert.equal(isPeerHostRouteRequest({ method, path: rule.prefix }), true, `${method} ${rule.prefix}`)
  }
  assert.equal(isPeerHostRouteRequest({ method: 'GET', path: '/ws' }), true)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/ws' }), false)
  assert.equal(isPeerHostRouteRequest({ method: 'POST', path: '/api/codingns/debug-admin/config/get' }), false)
})

test('远端调试与文件管理经过真实 LAN 登录保护：有效票据放行，缺失、伪造、撤销与越界请求拒绝', () => {
  const config = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const proxy = new LanAccessDshProxy({} as never)
  proxy.setLoginConfig(config)
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), config, new Set(),
  )).body
  const token = String(issued.accessToken)
  // 只执行鉴权函数，不启动监听、不访问本机的真实凭据或服务。
  const authorize = (path: string, method: string, ticket?: string) => (proxy as unknown as {
    authorize(request: unknown, local: boolean, socket: unknown): Uint8Array | 'pass'
  }).authorize({ method, path, headers: ticket === undefined ? {} : { authorization: `Bearer ${ticket}` }, body: new Uint8Array() }, false, { remoteAddress: '192.0.2.1' })
  const rejected = (response: Uint8Array | 'pass') => {
    assert.notEqual(response, 'pass')
    assert.match(new TextDecoder().decode(response as Uint8Array), /^HTTP\/1\.1 401 /u)
  }
  for (const path of ['/api/codingns/debug/config/get', '/api/codingns/debug/config/save', '/api/codingns/terminal/status', '/api/codingns/git/status', '/api/codingns/fileManagement/session-changes', '/api/codingns/fileManagement/read', '/api/codingns/fileManagement/write']) {
    assert.equal(authorize(path, 'POST', token), 'pass')
    rejected(authorize(path, 'POST'))
    rejected(authorize(path, 'POST', 'forged-token'))
    rejected(authorize(path, 'GET', token))
  }
  rejected(authorize('/api/codingns/debug-admin/config/get', 'POST', token))
  rejected(authorize('/api/codingns/fileManagement-admin/read', 'POST', token))
  rejected(authorize('/api/codingns/terminal/enable', 'POST', token))
  rejected(authorize('/api/admin/users', 'POST', token))
  assert.notEqual(authorize(PEER_HOST_AUTH_PATHS.logout, 'POST', token), 'pass')
  rejected(authorize('/api/codingns/debug/config/get', 'POST', token))
  rejected(authorize('/api/codingns/fileManagement/read', 'POST', token))
})

test('LAN 代理改写请求头时剥离伪造 X-Codingns-Relayed，强制打上中继标记，并禁止非 WebSocket 路由伪造 Upgrade', () => {
  const forgedRelayed = new TextEncoder().encode([
    'POST /codingns/sessionDeletion/prepare HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Origin: http://192.168.1.10:13080',
    'X-Codingns-Relayed: 0',
    'x-codingns-relayed: false',
    'Connection: Upgrade, X-Codingns-Relayed',
    'Upgrade: websocket',
    '',
    '',
  ].join('\r\n'))
  const rewritten = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(forgedRelayed, '127.0.0.1:3080', 'dsh_session=upstream'))
  assert.match(rewritten, /^Host: 127\.0\.0\.1:3080$/mu)
  assert.match(rewritten, /^Origin: http:\/\/127\.0\.0\.1:3080$/mu)
  assert.match(rewritten, /^Cookie: dsh_session=upstream$/mu)
  assert.match(rewritten, /^Connection: close$/mu)
  assert.doesNotMatch(rewritten, /^Upgrade:/imu)
  assert.deepEqual(rewritten.match(/^X-Codingns-Relayed:.*$/gimu), ['X-Codingns-Relayed: 1'])

  const fakeManifestUpgrade = new TextEncoder().encode([
    'GET /manifest.webmanifest HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Connection: Upgrade',
    'Upgrade: websocket',
    '',
    '',
  ].join('\r\n'))
  const rewrittenManifest = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(fakeManifestUpgrade, '127.0.0.1:3080'))
  assert.match(rewrittenManifest, /^Connection: close$/mu)
  assert.doesNotMatch(rewrittenManifest, /^Upgrade:/imu)
  assert.match(rewrittenManifest, /^X-Codingns-Relayed: 1$/mu)

  const validWs = new TextEncoder().encode([
    'GET /ws/terminal HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Connection: Upgrade, X-Codingns-Relayed',
    'Upgrade: websocket',
    '',
    '',
  ].join('\r\n'))
  const rewrittenWs = new TextDecoder().decode(rewriteLanAccessDshRequestHeaders(validWs, '127.0.0.1:3080'))
  assert.match(rewrittenWs, /^Connection: Upgrade$/mu)
  assert.match(rewrittenWs, /^Upgrade: websocket$/mu)
  assert.match(rewrittenWs, /^X-Codingns-Relayed: 1$/mu)

  assert.equal(isAllowedWebSocketUpgradePath('/ws'), true)
  assert.equal(isAllowedWebSocketUpgradePath('/ws/terminal'), true)
  assert.equal(isAllowedWebSocketUpgradePath('/api/remote.mux'), true)
  assert.equal(isAllowedWebSocketUpgradePath('/manifest.webmanifest'), false)
  assert.equal(isAllowedWebSocketUpgradePath('/api/codingns/host/status'), false)
  assert.equal(isAllowedWebSocketUpgradePath('/ws/../codingns/update/apply'), false)
})

test('PeerHost 路由白名单拒绝路径穿越、双斜杠、反斜杠、编码变体和控制字符', () => {
  const maliciousPaths = [
    '/api/codingns/cli/../credentials/list',
    '/api/codingns/cli/./management/start',
    '/api/codingns/cli//management/start',
    '/api/codingns/cli/../../codingns/sessionDeletion/prepare',
    '/api/codingns/cli/%2e%2e/credentials/list',
    '/api/codingns/cli/%2E%2E/credentials/list',
    '/api/codingns/cli/.%2e/credentials/list',
    '/api/codingns/cli/%2e/management/start',
    '/api/codingns/cli/%2fmanagement/start',
    '/api/codingns/cli%2fmanagement%2fstart',
    '/api/codingns/cli/%5cmanagement/start',
    '/api/codingns/cli\\..\\credentials\\list',
    '/api/codingns/cli/management/start',
    '/api/codingns/cli/management',
    '/api/codingns/cli/models%00',
    '/api/codingns/cli/models\u0000',
    '/api/codingns/cli/models#fragment',
    '/api/codingns/cli/models%2',
    '/api/codingns/cli/',
    '//api/codingns/cli/models',
    'http://127.0.0.1:3080/api/codingns/cli/models',
  ]
  for (const path of maliciousPaths) {
    assert.equal(isPeerHostHttpRoute('POST', path), false, `expected isPeerHostHttpRoute to reject ${path}`)
    assert.equal(isPeerHostRouteRequest({ method: 'POST', path }), false, `expected isPeerHostRouteRequest to reject ${path}`)
  }
  for (const wsPath of ['/ws/../api/codingns/credentials/list', '/ws/./terminal', '/ws//terminal', '/ws/%2e%2e/codingns/update/apply', '/ws/%2fterminal', '/ws\\terminal', '/ws/']) {
    assert.equal(isPeerHostRouteRequest({ method: 'GET', path: wsPath }), false, `expected WS path to be rejected: ${wsPath}`)
  }
  assert.equal(isPeerHostHttpRoute('POST', '/api/codingns/cli/models'), true)
  assert.equal(isPeerHostHttpRoute('GET', '/api/sessions/session%201'), true)
  assert.equal(isPeerHostHttpRoute('GET', '/api/session.export'), true)
})

function sendRawTcp(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    socket.once('connect', () => { socket.write(payload) })
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.once('error', reject)
    socket.setTimeout(3000, () => {
      socket.destroy()
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

test('经 LAN 代理转发的外部与 PeerHost 请求始终无法通过 isLocalUpdateRequest，本机直连不受影响', async (t) => {
  const seen: Array<{ url: string; localRequest: boolean; relayed: string | string[] | undefined; cookie: string | undefined; host: string | undefined; origin: string | undefined }> = []
  const upstream = createHttpServer((req, res) => {
    seen.push({
      url: req.url ?? '',
      localRequest: isLocalUpdateRequest(req),
      relayed: req.headers['x-codingns-relayed'],
      cookie: req.headers.cookie,
      host: req.headers.host,
      origin: req.headers.origin,
    })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')

  // Direct local access to DSH upstream still satisfies isLocalUpdateRequest.
  const direct = await fetch(`http://127.0.0.1:${upstreamAddress.port}/codingns/sessionDeletion/prepare`, {
    method: 'POST',
    headers: { origin: `http://127.0.0.1:${upstreamAddress.port}`, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(direct.status, 200)
  assert.equal(seen.at(-1)?.localRequest, true)
  assert.equal(seen.at(-1)?.relayed, undefined)

  const loginConfig = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), loginConfig, new Set(),
  )).body
  const bearerToken = String(issued.accessToken)

  let fakeRemoteAddress = '192.0.2.20'
  const baseRuntime = createNodeLanAccessDshRuntime(upstreamAddress.port)
  const proxy = new LanAccessDshProxy({
    ...baseRuntime,
    listen: (config, onConnection) => baseRuntime.listen(config, (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: fakeRemoteAddress })
      onConnection(socket)
    }),
  }, undefined, 'test_lan_relayed')
  t.after(() => proxy.stop())
  const lan = await proxy.start({ listenHost: '127.0.0.1', listenPort: 0, dshPort: upstreamAddress.port, login: loginConfig })
  const lanUrl = `http://127.0.0.1:${lan.actualListenPort}`

  // Authenticate LAN browser via login endpoint.
  const loginRes = await fetch(`${lanUrl}/__codingns/login`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ username: 'jackson', password: 'password123' }),
  })
  assert.equal(loginRes.status, 303)
  const sessionCookieHeader = loginRes.headers.getSetCookie()[0]!.split(';')[0]!

  // LAN browser request (even forging X-Codingns-Relayed: 0) must be marked relayed and fail isLocalUpdateRequest.
  const lanRes = await fetch(`${lanUrl}/codingns/sessionDeletion/prepare`, {
    method: 'POST',
    headers: {
      cookie: sessionCookieHeader,
      'x-codingns-relayed': '0',
      'content-type': 'application/json',
    },
    body: '{}',
  })
  assert.equal(lanRes.status, 200)
  const lanSeen = seen.at(-1)!
  assert.equal(lanSeen.localRequest, false)
  assert.equal(lanSeen.relayed, '1')
  assert.equal(lanSeen.host, `127.0.0.1:${upstreamAddress.port}`)
  assert.equal(lanSeen.origin, `http://127.0.0.1:${upstreamAddress.port}`)

  // PeerHost Bearer request arriving even over loopback to LAN proxy must also be marked relayed.
  fakeRemoteAddress = '127.0.0.1'
  const peerRes = await fetch(`${lanUrl}/api/codingns/host/status`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerToken}`,
      'content-type': 'application/json',
    },
    body: '{}',
  })
  assert.equal(peerRes.status, 200)
  const peerSeen = seen.at(-1)!
  assert.equal(peerSeen.localRequest, false)
  assert.equal(peerSeen.relayed, '1')
})

test('LAN 代理拒绝路径穿越、伪造 Upgrade、HTTP pipelining 与分块尾随请求绕过，且保留合法 WebSocket 升级', async (t) => {
  const received: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }> = []
  const upstream = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')

  const loginConfig = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), loginConfig, new Set(),
  )).body
  const token = String(issued.accessToken)

  const baseRuntime = createNodeLanAccessDshRuntime(upstreamAddress.port)
  const proxy = new LanAccessDshProxy({
    ...baseRuntime,
    listen: (config, onConnection) => baseRuntime.listen(config, (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.30' })
      onConnection(socket)
    }),
  }, undefined, 'test_lan_smuggling')
  t.after(() => proxy.stop())
  const lan = await proxy.start({ listenHost: '127.0.0.1', listenPort: 0, dshPort: upstreamAddress.port, login: loginConfig })

  // 1. PeerHost Bearer path traversal & encoded variants over raw TCP are rejected with 400 and never reach upstream.
  for (const path of [
    '/api/codingns/cli/../credentials/list',
    '/api/codingns/cli/./management/start',
    '/api/codingns/cli//management/start',
    '/api/codingns/cli/../../codingns/sessionDeletion/prepare',
    '/api/codingns/cli/%2e%2e/credentials/list',
    '/api/codingns/cli/%2fmanagement/start',
    '/api/codingns/cli/%5cmanagement/start',
  ]) {
    const raw = await sendRawTcp(lan.actualListenPort!, [
      `POST ${path} HTTP/1.1`,
      'Host: 192.168.1.10:13080',
      `Authorization: Bearer ${token}`,
      'Content-Length: 2',
      '',
      '{}',
    ].join('\r\n'))
    assert.match(raw, /^HTTP\/1\.1 400 /u, `expected 400 for ${path}, got: ${raw.split('\r\n', 1)[0]}`)
  }
  assert.equal(received.length, 0)

  // 2. Unauthenticated fake Upgrade + pipelined privileged request on /manifest.webmanifest must not bypass auth.
  const manifestPipelined = await sendRawTcp(lan.actualListenPort!, [
    'GET /manifest.webmanifest HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Connection: Upgrade',
    'Upgrade: websocket',
    '',
    'POST /codingns/sessionDeletion/prepare HTTP/1.1',
    'Host: 127.0.0.1:3080',
    'Content-Length: 2',
    '',
    '{}',
  ].join('\r\n'))
  assert.match(manifestPipelined, /^HTTP\/1\.1 200 /u)
  assert.equal(received.length, 1)
  assert.equal(received[0]?.url, '/manifest.webmanifest')
  assert.equal(received[0]?.headers.connection, 'close')
  assert.equal(received[0]?.headers.upgrade, undefined)
  assert.equal(received[0]?.headers['x-codingns-relayed'], '1')

  // 3. PeerHost Bearer fixed-body request with fake Upgrade + pipelined unauthorized RPC must drop the 2nd request.
  received.length = 0
  const peerPipelined = await sendRawTcp(lan.actualListenPort!, [
    'POST /api/codingns/host/status HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Content-Length: 2',
    '',
    '{}POST /api/codingns/credentials/list HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Content-Length: 2',
    '',
    '{}',
  ].join('\r\n'))
  assert.match(peerPipelined, /^HTTP\/1\.1 200 /u)
  assert.equal(received.length, 1)
  assert.equal(received[0]?.url, '/api/codingns/host/status')
  assert.equal(received[0]?.body, '{}')
  assert.equal(received[0]?.headers.connection, 'close')
  assert.equal(received[0]?.headers.upgrade, undefined)

  // 4. Chunked body followed by pipelined unauthorized request must truncate cleanly at chunk terminator.
  received.length = 0
  const chunkedPipelined = await sendRawTcp(lan.actualListenPort!, [
    'POST /api/codingns/host/status HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Transfer-Encoding: chunked',
    '',
    '2',
    '{}',
    '0',
    '',
    'POST /api/codingns/credentials/list HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Content-Length: 2',
    '',
    '{}',
  ].join('\r\n'))
  assert.match(chunkedPipelined, /^HTTP\/1\.1 200 /u)
  assert.equal(received.length, 1)
  assert.equal(received[0]?.url, '/api/codingns/host/status')
  assert.equal(received[0]?.body, '{}')

  // 5. Conflicting Content-Length / Transfer-Encoding smuggling headers are rejected with 400.
  received.length = 0
  const smuggled = await sendRawTcp(lan.actualListenPort!, [
    'POST /api/codingns/host/status HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Content-Length: 2',
    'Transfer-Encoding: chunked',
    '',
    '0\r\n\r\n',
  ].join('\r\n'))
  assert.match(smuggled, /^HTTP\/1\.1 400 /u)
  assert.equal(received.length, 0)

  // 6. Pipelined bytes on /ws upgrade request are rejected with 400 before touching upstream.
  const wsPipelined = await sendRawTcp(lan.actualListenPort!, [
    'GET /ws HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    '',
    'POST /api/codingns/credentials/list HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n'))
  assert.match(wsPipelined, /^HTTP\/1\.1 400 /u)
  assert.equal(received.length, 0)
})

test('合法 WebSocket 升级（101）保留全双工帧透传；上游拒绝升级（非 101）时完整送达响应并优雅关闭连接', async (t) => {
  const loginConfig = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), loginConfig, new Set(),
  )).body
  const token = String(issued.accessToken)

  let responseMode: '101' | '101-fragmented' | '103-101' | '103-404' | '404' = '101'
  const upstreamPayloads: string[] = []
  const upstreamSockets = new Set<import('node:net').Socket>()
  let onNextUpstreamConnection: ((socket: import('node:net').Socket) => void) | null = null
  const rawUpstream = createTcpServer((socket) => {
    upstreamSockets.add(socket)
    const onConnect = onNextUpstreamConnection
    onNextUpstreamConnection = null
    onConnect?.(socket)
    socket.once('close', () => {
      upstreamSockets.delete(socket)
    })
    let upgraded = false
    let buf = ''
    socket.on('data', (chunk: Buffer) => {
      const text = chunk.toString('latin1')
      if (!upgraded) {
        buf += text
        const headEnd = buf.indexOf('\r\n\r\n')
        if (headEnd < 0) return
        upstreamPayloads.push(buf.slice(0, headEnd + 4))
        const rest = buf.slice(headEnd + 4)
        buf = ''
        if (responseMode === '101') {
          upgraded = true
          socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
          if (rest.length > 0) upstreamPayloads.push(rest)
        } else if (responseMode === '101-fragmented') {
          upgraded = true
          socket.write('HTTP/1.1 ')
          setTimeout(() => {
            if (!socket.destroyed) socket.write('101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
          }, 10)
          if (rest.length > 0) upstreamPayloads.push(rest)
        } else if (responseMode === '103-101') {
          upgraded = true
          // Same TCP chunk containing 103 Early Hints followed by 101 Switching Protocols.
          socket.write('HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\nHTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
          if (rest.length > 0) upstreamPayloads.push(rest)
        } else if (responseMode === '103-404') {
          // Same TCP chunk containing 103 Early Hints followed by keep-alive 404 Not Found.
          socket.write('HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nNot Found')
          if (rest.length > 0) upstreamPayloads.push(rest)
        } else {
          // Intentionally keep socket open without Connection: close to verify proxy delivers full 404 body and closes both sides.
          socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nNot Found')
          if (rest.length > 0) upstreamPayloads.push(rest)
        }
        return
      }
      upstreamPayloads.push(text)
      socket.write(`echo:${text}`)
    })
  })
  await new Promise<void>((resolve) => rawUpstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const s of upstreamSockets) s.destroy()
    rawUpstream.close()
  })
  const rawAddress = rawUpstream.address()
  assert.ok(rawAddress && typeof rawAddress !== 'string')

  const baseRuntime = createNodeLanAccessDshRuntime(rawAddress.port)
  const proxy = new LanAccessDshProxy({
    ...baseRuntime,
    listen: (config, onConnection) => baseRuntime.listen(config, (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.40' })
      onConnection(socket)
    }),
  }, undefined, 'test_lan_ws_upgrade')
  t.after(() => proxy.stop())
  const lan = await proxy.start({ listenHost: '127.0.0.1', listenPort: 0, dshPort: rawAddress.port, login: loginConfig })

  // Obtain a LAN browser session cookie so /api/remote.mux upgrade can also be exercised end-to-end.
  const loginRes = await fetch(`http://127.0.0.1:${lan.actualListenPort}/__codingns/login`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ username: 'jackson', password: 'password123' }),
  })
  assert.equal(loginRes.status, 303)
  const sessionCookieHeader = loginRes.headers.getSetCookie()[0]!.split(';')[0]!

  const runWsEcho = (requestHeaders: string[], mode: '101' | '101-fragmented' | '103-101') => new Promise<string>((resolve, reject) => {
    responseMode = mode
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    let received = ''
    let sentFrame = false
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error(`WebSocket echo timed out; received=${JSON.stringify(received)}`)) }), 3000)
    socket.once('connect', () => { socket.write(`${requestHeaders.join('\r\n')}\r\n\r\n`) })
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
      if (!sentFrame && received.includes('101 Switching Protocols')) {
        sentFrame = true
        socket.write('ws-frame-payload')
      } else if (received.includes('echo:ws-frame-payload')) {
        done(() => { socket.end(); resolve(received) })
      }
    })
    socket.once('end', () => done(() => reject(new Error(`WebSocket ended prematurely; received=${JSON.stringify(received)}`))))
    socket.once('close', () => done(() => reject(new Error(`WebSocket closed prematurely; received=${JSON.stringify(received)}`))))
    socket.once('error', (error) => done(() => reject(error)))
  })

  // Case A1: Upstream responds 101 on /ws -> frame passthrough works end-to-end.
  const wsResult = await runWsEcho([
    'GET /ws HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
  ], '101')
  assert.match(wsResult, /101 Switching Protocols/u)
  assert.match(wsResult, /echo:ws-frame-payload/u)
  assert.match(upstreamPayloads[0] ?? '', /^X-Codingns-Relayed: 1$/mu)

  // Case A2: Upstream responds with fragmented 101 status line on /api/remote.mux -> still upgrades cleanly.
  upstreamPayloads.length = 0
  const muxResult = await runWsEcho([
    'GET /api/remote.mux HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Cookie: ${sessionCookieHeader}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
  ], '101-fragmented')
  assert.match(muxResult, /101 Switching Protocols/u)
  assert.match(muxResult, /echo:ws-frame-payload/u)
  assert.match(upstreamPayloads[0] ?? '', /^X-Codingns-Relayed: 1$/mu)

  // Case A3: 103 Early Hints followed by 101 Switching Protocols in the same TCP chunk -> upgrades cleanly.
  upstreamPayloads.length = 0
  const hintedUpgrade = await runWsEcho([
    'GET /ws HTTP/1.1',
    'Host: 192.168.1.10:13080',
    `Authorization: Bearer ${token}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
  ], '103-101')
  assert.match(hintedUpgrade, /103 Early Hints/u)
  assert.match(hintedUpgrade, /101 Switching Protocols/u)
  assert.match(hintedUpgrade, /echo:ws-frame-payload/u)

  // Case B1 & B2: Upstream responds 404 (or 103 -> 404 in same TCP chunk) without Connection: close ->
  // proxy delivers interim hints + final 404 body with Connection: close, closes both sides, and blocks follow-up requests.
  for (const mode of ['404', '103-404'] as const) {
    responseMode = mode
    upstreamPayloads.length = 0
    const upstreamClosed = new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
      const timer = setTimeout(() => done(() => reject(new Error(`Upstream socket did not close after rejected upgrade (${mode})`))), 3000)
      onNextUpstreamConnection = (upstreamSocket) => {
        if (upstreamSocket.closed) done(resolve)
        else upstreamSocket.once('close', () => done(resolve))
      }
    })
    const rejectedResponsePromise = new Promise<string>((resolve, reject) => {
      const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
      t.after(() => { if (!socket.destroyed) socket.destroy() })
      let received = ''
      let settled = false
      const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
      const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error(`Rejected upgrade (${mode}) did not close cleanly; received=${JSON.stringify(received)}`)) }), 3000)
      socket.once('connect', () => {
        socket.write([
          'GET /ws HTTP/1.1',
          'Host: 192.168.1.10:13080',
          `Authorization: Bearer ${token}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          '',
          '',
        ].join('\r\n'))
      })
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('latin1')
        // Try writing a follow-up request immediately; proxy must ignore it and close the socket.
        if (received.includes('Not Found') && socket.writable) {
          socket.write('POST /api/codingns/credentials/list HTTP/1.1\r\nHost: 192.168.1.10:13080\r\nContent-Length: 2\r\n\r\n{}')
        }
      })
      socket.once('end', () => done(() => resolve(received)))
      socket.once('error', (error) => done(() => reject(error)))
    })
    const [rejectedResponse] = await Promise.all([rejectedResponsePromise, upstreamClosed])
    if (mode === '103-404') assert.match(rejectedResponse, /^HTTP\/1\.1 103 Early Hints/u)
    assert.match(rejectedResponse, /HTTP\/1\.1 404 Not Found/u)
    assert.match(rejectedResponse, /^Connection: close$/mu)
    assert.match(rejectedResponse, /\r\n\r\nNot Found$/u)
    assert.equal(upstreamPayloads.length, 1)
    assert.doesNotMatch(upstreamPayloads.join(''), /credentials\/list/u)
  }
})

test('客户端提前断连或等待上游连接期间断连时，代理及时关闭上游连接不泄漏', async (t) => {
  const loginConfig = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), loginConfig, new Set(),
  )).body
  const token = String(issued.accessToken)

  let onUpstreamData: ((text: string) => void) | null = null
  let onUpstreamClose: (() => void) | null = null
  const upstreamSockets = new Set<import('node:net').Socket>()
  const rawUpstream = createTcpServer((socket) => {
    upstreamSockets.add(socket)
    socket.on('data', (chunk: Buffer) => { onUpstreamData?.(chunk.toString('latin1')) })
    socket.once('close', () => {
      upstreamSockets.delete(socket)
      onUpstreamClose?.()
    })
  })
  await new Promise<void>((resolve) => rawUpstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const s of upstreamSockets) s.destroy()
    rawUpstream.close()
  })
  const rawAddress = rawUpstream.address()
  assert.ok(rawAddress && typeof rawAddress !== 'string')

  const baseRuntime = createNodeLanAccessDshRuntime(rawAddress.port)
  let delayConnect = false
  let onDelayedConnectCaptured: ((release: () => void) => void) | null = null
  let onAcceptedClientClosed: (() => void) | null = null
  const proxy = new LanAccessDshProxy({
    ...baseRuntime,
    listen: (config, onConnection) => baseRuntime.listen(config, (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.50' })
      socket.once('close', () => { onAcceptedClientClosed?.() })
      onConnection(socket)
    }),
    connect: (dshPort, onConnect, onError) => {
      if (!delayConnect) {
        baseRuntime.connect(dshPort, onConnect, onError)
        return
      }
      baseRuntime.connect(dshPort, (socket) => {
        onDelayedConnectCaptured?.(() => onConnect(socket))
      }, onError)
    },
  }, undefined, 'test_lan_cleanup')
  t.after(() => proxy.stop())
  const lan = await proxy.start({ listenHost: '127.0.0.1', listenPort: 0, dshPort: rawAddress.port, login: loginConfig })

  const waitBounded = <T>(label: string, setup: (resolve: (value: T) => void, reject: (error: Error) => void) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false
      const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
      const timer = setTimeout(() => done(() => reject(new Error(`${label} timed out`))), 3000)
      setup((value) => done(() => resolve(value)), (error) => done(() => reject(error)))
    })

  // 1. Client disconnects mid-upload -> upstream socket closes promptly.
  const uploadClient = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
  t.after(() => { if (!uploadClient.destroyed) uploadClient.destroy() })
  await waitBounded<void>('upload header arrival', (resolve, reject) => {
    onUpstreamData = (text) => { if (text.includes('/api/files')) resolve() }
    uploadClient.once('error', reject)
    uploadClient.once('close', () => reject(new Error('Upload client closed before header reached upstream')))
    uploadClient.once('connect', () => {
      uploadClient.write([
        'PUT /api/files HTTP/1.1',
        'Host: 192.168.1.10:13080',
        `Authorization: Bearer ${token}`,
        'Content-Length: 1000',
        '',
        'partial-body',
      ].join('\r\n'))
    })
  })
  const uploadUpstreamClosed = waitBounded<void>('upload upstream close', (resolve) => { onUpstreamClose = resolve })
  uploadClient.destroy()
  await uploadUpstreamClosed

  // 2. Client disconnects during pending WebSocket handshake -> upstream socket closes promptly.
  const wsClient = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
  t.after(() => { if (!wsClient.destroyed) wsClient.destroy() })
  await waitBounded<void>('ws header arrival', (resolve, reject) => {
    onUpstreamData = (text) => { if (text.includes('GET /ws')) resolve() }
    wsClient.once('error', reject)
    wsClient.once('close', () => reject(new Error('WS client closed before header reached upstream')))
    wsClient.once('connect', () => {
      wsClient.write([
        'GET /ws HTTP/1.1',
        'Host: 192.168.1.10:13080',
        `Authorization: Bearer ${token}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        '',
        '',
      ].join('\r\n'))
    })
  })
  const wsUpstreamClosed = waitBounded<void>('ws upstream close', (resolve) => { onUpstreamClose = resolve })
  wsClient.destroy()
  await wsUpstreamClosed

  // 3. Client disconnects before runtime.connect() finishes -> late upstream socket is destroyed immediately.
  delayConnect = true
  onUpstreamData = null
  const earlyClient = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
  t.after(() => { if (!earlyClient.destroyed) earlyClient.destroy() })
  const releaseDelayedConnect = await waitBounded<() => void>('delayed connect capture', (resolve, reject) => {
    onDelayedConnectCaptured = resolve
    earlyClient.once('error', reject)
    earlyClient.once('connect', () => {
      earlyClient.write([
        'GET /api/workspaces HTTP/1.1',
        'Host: 192.168.1.10:13080',
        `Authorization: Bearer ${token}`,
        '',
        '',
      ].join('\r\n'))
    })
  })
  const proxyObservedClose = waitBounded<void>('proxy observed client close', (resolve) => { onAcceptedClientClosed = resolve })
  earlyClient.destroy()
  await proxyObservedClose
  const lateUpstreamClosed = waitBounded<void>('late upstream close', (resolve) => { onUpstreamClose = resolve })
  releaseDelayedConnect()
  await lateUpstreamClosed
})

test('定长上传与 Expect: 100-continue 流式转发，分片定长/分块/MCP/UTF-8 路径及超限登录体边界正常处理', async (t) => {
  const loginConfig = createLoginProtectionConfig({ username: 'jackson', password: 'password123', timeoutSeconds: 1800, scopes: { lan: true, relay: true } })
  const issued = readAuthResponse(resolvePeerHostAuthResponse(
    peerHostAuthRequest(PEER_HOST_AUTH_PATHS.login, { username: 'jackson', password: 'password123' }), loginConfig, new Set(),
  )).body
  const token = String(issued.accessToken)

  let firstChunkArrived: (() => void) | null = null
  let receivedChunks = ''
  const completedRequests: Array<{ method: string; url: string; body: string; expect: string | undefined }> = []
  const upstream = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      receivedChunks += chunk.toString('utf8')
      if (receivedChunks.includes('part-1--')) {
        firstChunkArrived?.()
        firstChunkArrived = null
      }
    })
    req.on('end', () => {
      completedRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
        expect: req.headers.expect,
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url, bytes: Buffer.concat(chunks).length }))
    })
  })
  upstream.on('checkContinue', (req, res) => {
    res.writeContinue()
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      completedRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
        expect: req.headers.expect,
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ continued: true }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')

  const baseRuntime = createNodeLanAccessDshRuntime(upstreamAddress.port)
  const proxy = new LanAccessDshProxy({
    ...baseRuntime,
    listen: (config, onConnection) => baseRuntime.listen(config, (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.60' })
      onConnection(socket)
    }),
  }, undefined, 'test_lan_streaming')
  t.after(() => proxy.stop())
  const lan = await proxy.start({ listenHost: '127.0.0.1', listenPort: 0, dshPort: upstreamAddress.port, login: loginConfig })

  // 1. Ordinary PUT /api/files upload streams initial bytes to upstream BEFORE client finishes sending body.
  const firstPartObserved = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream did not receive streamed upload part before body completion')), 3000)
    firstChunkArrived = () => { clearTimeout(timer); resolve() }
  })
  const streamResponse = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    let response = ''
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error('Streaming upload timed out')) }), 3000)
    socket.once('connect', () => {
      socket.write([
        'PUT /api/files HTTP/1.1',
        'Host: 192.168.1.10:13080',
        `Authorization: Bearer ${token}`,
        'Content-Length: 16',
        '',
        'part-1--',
      ].join('\r\n'))
      void firstPartObserved.then(() => {
        if (!socket.destroyed) socket.write('part-2--')
      }, (error) => done(() => reject(error)))
    })
    socket.on('data', (chunk: Buffer) => { response += chunk.toString('utf8') })
    socket.once('end', () => done(() => resolve(response)))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(streamResponse, /^HTTP\/1\.1 200 /u)
  assert.equal(completedRequests.at(-1)?.body, 'part-1--part-2--')

  // 2. Expect: 100-continue on POST /api/session/list forwards headers immediately without deadlocking.
  const loginRes = await fetch(`http://127.0.0.1:${lan.actualListenPort}/__codingns/login`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ username: 'jackson', password: 'password123' }),
  })
  const sessionCookieHeader = loginRes.headers.getSetCookie()[0]!.split(';')[0]!
  const continueResponse = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    let response = ''
    let bodySent = false
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error(`Expect 100-continue timed out; response=${JSON.stringify(response)}`)) }), 3000)
    socket.once('connect', () => {
      socket.write([
        'POST /api/session/list HTTP/1.1',
        'Host: 192.168.1.10:13080',
        `Cookie: ${sessionCookieHeader}`,
        'Expect: 100-continue',
        'Content-Length: 2',
        '',
        '',
      ].join('\r\n'))
    })
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('utf8')
      if (!bodySent && response.includes('100 Continue')) {
        bodySent = true
        socket.write('{}')
      }
    })
    socket.once('end', () => done(() => resolve(response)))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(continueResponse, /100 Continue/u)
  assert.match(continueResponse, /200 OK/u)

  // 3. Fragmented fixed-length headers/body + pipelined trailing request truncates at exact declared length.
  completedRequests.length = 0
  const fragmentedFixed = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    const chunks: Buffer[] = []
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error('Fragmented fixed request timed out')) }), 3000)
    socket.once('connect', () => {
      const parts = [
        'POST /api/codingns/host/st',
        `atus HTTP/1.1\r\nHost: 192.168.1.10:13080\r\nAuthorization: Bearer ${token}\r\n`,
        'Content-Length: 5\r\n\r\nhe',
        'lloPOST /api/codingns/credentials/list HTTP/1.1\r\nHost: 192.168.1.10:13080\r\nContent-Length: 0\r\n\r\n',
      ]
      parts.forEach((part, index) => setTimeout(() => { if (!socket.destroyed) socket.write(part) }, index * 5))
    })
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => done(() => resolve(Buffer.concat(chunks).toString('utf8'))))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(fragmentedFixed, /^HTTP\/1\.1 200 /u)
  assert.equal(completedRequests.length, 1)
  assert.equal(completedRequests[0]?.body, 'hello')

  // 4. Fragmented chunked body with chunk extension, split CRLF, trailer, and pipelined trailing request.
  completedRequests.length = 0
  const fragmentedChunked = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    const chunks: Buffer[] = []
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error('Fragmented chunked request timed out')) }), 3000)
    socket.once('connect', () => {
      const parts = [
        `POST /api/codingns/host/status HTTP/1.1\r\nHost: 192.168.1.10:13080\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\n\r\n`,
        '3;ext=1\r',
        '\nabc\r',
        '\n0;last=1\r\nX-Trailer: ok\r\n\r\nPOST /api/codingns/credentials/list HTTP/1.1\r\nHost: 192.168.1.10:13080\r\n\r\n',
      ]
      parts.forEach((part, index) => setTimeout(() => { if (!socket.destroyed) socket.write(part) }, index * 5))
    })
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => done(() => resolve(Buffer.concat(chunks).toString('utf8'))))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(fragmentedChunked, /^HTTP\/1\.1 200 /u)
  assert.equal(completedRequests.length, 1)
  assert.equal(completedRequests[0]?.body, 'abc')

  // 5. Valid UTF-8 percent-encoded path & query string passes through end-to-end.
  completedRequests.length = 0
  const utf8Path = '/api/sessions/session%20%E4%B8%AD%E6%96%87?workspaceId=ws-1'
  const utf8Res = await fetch(`http://127.0.0.1:${lan.actualListenPort}${utf8Path}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(utf8Res.status, 200)
  assert.equal(completedRequests[0]?.url, utf8Path)

  // 6. Oversized login body (> 64KB) is rejected with 400; fragmented /mcp body still works.
  const oversizedLogin = await sendRawTcp(lan.actualListenPort!, [
    'POST /__codingns/login HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Content-Length: 70000',
    '',
    '',
  ].join('\r\n'))
  assert.match(oversizedLogin, /^HTTP\/1\.1 400 /u)

  const disposeMcp = registerWorkspaceMcpLanRoute(async (request) => synthLanResponse({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ echoed: JSON.parse(new TextDecoder().decode(request.body)) }),
  }))
  t.after(disposeMcp)
  const mcpPayload = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })
  const mcpRes = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    const chunks: Buffer[] = []
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error('Fragmented MCP request timed out')) }), 3000)
    socket.once('connect', () => {
      socket.write(`POST /mcp HTTP/1.1\r\nHost: 192.168.1.10:13080\r\nContent-Length: ${mcpPayload.length}\r\n\r\n${mcpPayload.slice(0, 10)}`)
      setTimeout(() => { if (!socket.destroyed) socket.write(mcpPayload.slice(10)) }, 10)
    })
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => done(() => resolve(Buffer.concat(chunks).toString('utf8'))))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(mcpRes, /^HTTP\/1\.1 200 /u)
  assert.match(mcpRes, /"id":7/u)

  // 7. Expect: 100-continue on buffered /mcp endpoint sends interim 100 Continue so client can send body;
  // unsupported Expect value returns 417 Expectation Failed.
  const mcpContinueRes = await new Promise<string>((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port: lan.actualListenPort! })
    t.after(() => { if (!socket.destroyed) socket.destroy() })
    let response = ''
    let bodySent = false
    let settled = false
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { socket.destroy(); reject(new Error(`Buffered Expect 100-continue timed out; response=${JSON.stringify(response)}`)) }), 3000)
    socket.once('connect', () => {
      socket.write([
        'POST /mcp HTTP/1.1',
        'Host: 192.168.1.10:13080',
        'Expect: 100-continue',
        `Content-Length: ${mcpPayload.length}`,
        '',
        '',
      ].join('\r\n'))
    })
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('utf8')
      if (!bodySent && response.includes('HTTP/1.1 100 Continue\r\n\r\n')) {
        bodySent = true
        socket.write(mcpPayload)
      }
    })
    socket.once('end', () => done(() => resolve(response)))
    socket.once('error', (error) => done(() => reject(error)))
  })
  assert.match(mcpContinueRes, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /u)
  assert.match(mcpContinueRes, /"id":7/u)

  const badExpect = await sendRawTcp(lan.actualListenPort!, [
    'POST /mcp HTTP/1.1',
    'Host: 192.168.1.10:13080',
    'Expect: unknown-extension',
    'Content-Length: 2',
    '',
    '{}',
  ].join('\r\n'))
  assert.match(badExpect, /^HTTP\/1\.1 417 Expectation Failed/u)
})
