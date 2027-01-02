import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { spawn as realSpawn } from 'node:child_process'
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { CodeBuddySubscriptionService } from '../data/build/dist/host/cli-adapters/codebuddy-subscription.js'
import { ProviderSubscriptionService } from '../data/build/dist/host/cli-adapters/provider-subscription.js'
import { resolveWorkBuddyElectronExecutable } from '../data/build/dist/host/cli-adapters/codebuddy-driver.js'
import {
  buildWorkBuddyElectronEnv,
  inspectWorkBuddyAuthFiles,
} from '../data/build/dist/host/cli-adapters/workbuddy-billing.js'

function writeAuth(domain: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-codebuddy-subscription-'))
  const path = join(directory, 'auth.json')
  writeFileSync(path, JSON.stringify({
    account: { uid: 'cn-user-1' },
    auth: { domain, accessToken: 'secret-token' },
  }), 'utf8')
  return path
}

test('CodeBuddy 自动识别 CN 并读取 summary 与免费/付费套餐', async () => {
  const authFile = writeAuth('www.codebuddy.cn')
  const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    origins: { cn: ['https://billing.example.test'] },
    fetch: (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      requests.push({ url, body, headers: new Headers(init?.headers) })
      if (url.endsWith('get-user-resource-summary')) return Response.json({ data: {
        SubscriptionPackageCode: 'TCACA_code_008',
        SubscriptionPackageName: '体验版',
        IsPaidUser: false,
        Packages: [{ PackageCode: 'TCACA_code_008', CycleTotalCapacity: '500', CycleRemainCapacity: '492.94', CycleUsedCapacity: '7.06' }],
      } })
      if (url.endsWith('get-user-resource-paid-packages')) return Response.json({ data: { Accounts: [] } })
      return Response.json({ data: { Accounts: [{ PackageCode: 'TCACA_code_008', PackageName: '体验版', CapacityType: 4, SlicePeriodUsageDetails: [{ CycleCapacitySizePrecise: '500', CycleCapacityRemainPrecise: '492.94', CycleCapacityUsedPrecise: '7.06', CycleEndTime: '2026-10-04T00:00:00Z' }] }] } })
    }) as typeof fetch,
  })

  const result = await service.read('codebuddy')
  assert.equal(requests.length, 3)
  assert.equal(requests[0]?.headers.get('authorization'), 'Bearer secret-token')
  assert.equal(requests[0]?.headers.get('x-user-id'), 'cn-user-1')
  assert.equal(requests[0]?.headers.get('accept-language'), 'zh')
  assert.deepEqual(requests[1]?.body.Status, [0, 3])
  assert.equal(result?.providerBalance?.total, 500)
  assert.equal(result?.providerBalance?.remaining, 492.94)
  assert.equal(result?.providerBalance?.used, 7.06)
  assert.equal(result?.planType, '体验版')
  assert.doesNotMatch(JSON.stringify(result), /secret-token/u)
})

test('CodeBuddy 统一适配器按认证域名读取 CN，WorkBuddy 继续按认证域名选择 CN', async () => {
  const authFile = writeAuth('www.codebuddy.cn')
  let calls = 0
  const fetch = (async () => { calls += 1; return Response.json({ data: { Packages: [] } }) }) as typeof globalThis.fetch
  const service = new CodeBuddySubscriptionService({ authFiles: [authFile], origins: { cn: ['https://billing.example.test'] }, fetch })
  assert.equal((await service.read('codebuddy'))?.providerBalance, undefined)
  assert.equal(calls, 1)
  assert.equal(await service.read('workbuddy'), null, 'fixture 没有 summary 套餐时应安全降级')
  assert.equal(calls, 2)
})

test('WorkBuddy 独立读取 WorkBuddy 认证与计费域名，不串用 CodeBuddy 用量', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns-workbuddy-subscription-'))
  const authDirectory = join(homeDirectory, 'Library/Application Support/CodeBuddyExtension/Data/Public/auth')
  mkdirSync(authDirectory, { recursive: true })
  writeFileSync(join(authDirectory, 'Tencent-Cloud.coding-copilot.info'), JSON.stringify({
    account: { uid: 'codebuddy-user' },
    auth: { domain: 'www.codebuddy.cn', accessToken: 'codebuddy-token' },
  }), 'utf8')
  writeFileSync(join(authDirectory, 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: 'workbuddy-user' },
    auth: { domain: 'www.workbuddy.cn', accessToken: 'workbuddy-token' },
  }), 'utf8')
  const requests: Array<{ url: string; headers: Headers }> = []
  const service = new CodeBuddySubscriptionService({
    homeDirectory,
    // 显式给出 WorkBuddy 认证文件：默认路径按 process.platform 推导，Linux CI 上
    // 会落到 .local/share，与本用例准备的 macOS 目录不一致。
    authFiles: [join(authDirectory, 'workbuddy-desktop.info')],
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({ url, headers: new Headers(init?.headers) })
      if (url.endsWith('get-user-resource-summary')) return Response.json({ data: {
        SubscriptionPackageName: 'WorkBuddy 体验版',
        Packages: [{ PackageCode: 'workbuddy-credit', CycleTotalCapacity: 100, CycleRemainCapacity: 80 }],
      } })
      return Response.json({ data: { Accounts: [] } })
    }) as typeof fetch,
  })

  const result = await service.read('workbuddy')
  assert.equal(requests.length, 3)
  assert.equal(requests[0]?.url, 'https://www.workbuddy.cn/billing/meter/get-user-resource-summary')
  assert.equal(requests[0]?.headers.get('authorization'), 'Bearer workbuddy-token')
  assert.equal(requests[0]?.headers.get('x-user-id'), 'workbuddy-user')
  assert.equal(requests[0]?.headers.get('x-product'), 'WorkBuddy')
  assert.equal(result?.provider?.id, 'workbuddy')
  assert.equal(result?.providerBalance?.total, 100)
  assert.equal(result?.providerBalance?.remaining, 80)
  assert.doesNotMatch(JSON.stringify(result), /codebuddy/u)
})

test('计费接口失败时按 origin 回退并安全返回空值', async () => {
  const authFile = writeAuth('www.codebuddy.ai')
  const calls: string[] = []
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    origins: { international: ['https://first.example.test', 'https://second.example.test'] },
    fetch: (async (url: string) => {
      calls.push(url)
      return new Response('{}', { status: 403 })
    }) as typeof fetch,
  })
  assert.equal(await service.read('codebuddy'), null)
  assert.deepEqual(calls, [
    'https://first.example.test/billing/meter/get-user-resource-summary',
    'https://second.example.test/billing/meter/get-user-resource-summary',
  ])
})

test('CodeBuddy 国际版默认不会回退到 WorkBuddy 计费域名', async () => {
  const authFile = writeAuth('www.codebuddy.ai')
  const calls: string[] = []
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    fetch: (async (url: string) => {
      calls.push(url)
      return new Response('{}', { status: 403 })
    }) as typeof fetch,
  })
  assert.equal(await service.read('codebuddy'), null)
  assert.deepEqual(calls, [
    'https://www.codebuddy.ai/billing/meter/get-user-resource-summary',
    'https://staging-codebuddy.tencent.com/billing/meter/get-user-resource-summary',
  ])
  assert.doesNotMatch(calls.join('\n'), /workbuddy/u)
})

test('企业账号优先读取企业月度额度接口', async () => {
  const authFile = writeAuth('www.codebuddy.cn')
  const calls: string[] = []
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile.replace('auth.json', 'enterprise-auth.json')],
    origins: { cn: ['https://billing.example.test'] },
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push(url)
      assert.equal(new Headers(init?.headers).get('x-enterprise-id'), 'enterprise-1')
      return Response.json({ data: { limitNum: 1000, credit: 125, cycleResetTime: '2026-11-01T00:00:00Z' } })
    }) as typeof fetch,
  })
  // 用单独文件覆盖 writeAuth 的个人账号结构，避免把企业字段放入公共 fixture。
  writeFileSync(authFile.replace('auth.json', 'enterprise-auth.json'), JSON.stringify({
    account: { uid: 'cn-user-1', enterpriseId: 'enterprise-1' },
    auth: { domain: 'www.codebuddy.cn', accessToken: 'secret-token' },
  }), 'utf8')
  const result = await service.read('codebuddy')
  assert.deepEqual(calls, ['https://billing.example.test/billing/meter/get-enterprise-user-usage'])
  assert.equal(result?.providerBalance?.total, 1000)
  assert.equal(result?.providerBalance?.used, 125)
  assert.equal(result?.providerBalance?.remaining, 875)
})

test('CodeBuddy 配置第三方 New-API 时不回退官方区域套餐', async () => {
  const authFile = writeAuth('www.codebuddy.cn')
  let officialCalls = 0
  const service = new ProviderSubscriptionService({
    codebuddy: {
      authFiles: [authFile],
      origins: { cn: ['https://billing.example.test'] },
      fetch: (async () => { officialCalls += 1; return Response.json({ data: { Packages: [] } }) }) as typeof fetch,
    },
    newApi: {
      sources: { codebuddy: { baseUrl: 'https://new-api.example.test', apiKey: 'upstream-secret' } },
      fetch: (async () => Response.json({ data: { object: 'token_usage', total_available: 80, total_used: 20, total_granted: 100, unit: 'credits' } })) as typeof fetch,
    },
  })
  const result = await service.read('codebuddy')
  assert.equal(result?.provider?.capability, 'new-api')
  assert.equal(result?.providerBalance?.remaining, 80)
  assert.equal(officialCalls, 0)
})

function lp(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(bytes.length, 0)
  return Buffer.concat([len, bytes])
}

function buildTestAad(magic: string, keyId: string, framingByte: number, suite = 1): Buffer {
  const suiteBuf = Buffer.alloc(4)
  suiteBuf.writeUInt32BE(suite, 0)
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    lp(magic),
    lp('sym-v1'),
    suiteBuf,
    lp(keyId),
    Buffer.from([framingByte]),
    Buffer.from([0]),
    Buffer.from([0]),
  ])
}

function deriveTestKey(secretBase64: string): { readonly key: Buffer; readonly keyId: string } {
  const key = createHash('sha256').update(secretBase64, 'utf8').digest()
  const keyId = createHash('sha256').update(key).digest('hex').slice(0, 16)
  return { key, keyId }
}

function encryptSymV1(plaintext: string, key: Buffer, keyId: string, magic: 'WBEV1' | 'WBEF1', framingByte: 1 | 2): Record<string, unknown> {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(buildTestAad(magic, keyId, framingByte, 1))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    suite: 1,
    keyId,
    nonce: nonce.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

function encryptField(plaintext: string, key: Buffer, keyId: string): { readonly $wbEncrypted: 1; readonly envelope: string } {
  const envJson = JSON.stringify(encryptSymV1(plaintext, key, keyId, 'WBEV1', 2))
  return { $wbEncrypted: 1, envelope: Buffer.from(envJson, 'utf8').toString('base64') }
}

function createRealSubprocessMockSpawn(options: {
  readonly secretBase64: string
  readonly captureLogPath: string
  readonly billingResponses: Record<string, unknown>
}): typeof realSpawn {
  const preloadCode = [
    `const fs = require('node:fs');`,
    `const capturePath = process.env.__WB_TEST_CAPTURE__;`,
    `const responses = JSON.parse(process.env.__WB_TEST_RESPONSES__);`,
    `process._linkedBinding = (name) => {`,
    `  if (name === 'electron_browser_workbuddy_storage') {`,
    `    return { loggerGet: () => JSON.stringify({ version: 1, atRestSecretKey: process.env.__WB_TEST_SECRET__ }) };`,
    `  }`,
    `  throw new Error('unexpected binding: ' + name);`,
    `};`,
    `globalThis.fetch = async (url, init) => {`,
    `  fs.appendFileSync(capturePath, JSON.stringify({ url: String(url), headers: init?.headers ?? {}, body: init?.body ?? '' }) + '\\n');`,
    `  for (const [suffix, payload] of Object.entries(responses)) {`,
    `    if (String(url).endsWith(suffix)) return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });`,
    `  }`,
    `  return new Response('{}', { status: 404 });`,
    `};`,
  ].join('\n')
  return ((_command: string, args: readonly string[], spawnOptions: Parameters<typeof realSpawn>[2]) => {
    const script = args[1] ?? ''
    return realSpawn(process.execPath, ['--eval', `${preloadCode}\n${script}`], {
      ...spawnOptions,
      env: {
        ...spawnOptions?.env,
        __WB_TEST_SECRET__: options.secretBase64,
        __WB_TEST_CAPTURE__: options.captureLogPath,
        __WB_TEST_RESPONSES__: JSON.stringify(options.billingResponses),
      },
    })
  }) as typeof realSpawn
}

function readCapturedRequests(logPath: string): Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> {
  const text = readFileSync(logPath, 'utf8')
  return text.split(/\r?\n/u).filter(Boolean).map((line) => {
    const parsed = JSON.parse(line) as { url: string; headers: Record<string, string>; body: string }
    return { url: parsed.url, headers: parsed.headers, body: JSON.parse(parsed.body || '{}') as Record<string, unknown> }
  })
}

test('WBEV1 字段加密通过 Electron 子进程真实 AES-256-GCM 解密并脱敏返回 accountName', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codingns-wb-wbev1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secretBase64 = randomBytes(32).toString('base64')
  const { key, keyId } = deriveTestKey(secretBase64)
  const fakeToken = 'wb-virtual-secret-token-123'
  const authFile = join(dir, 'workbuddy-desktop.info')
  const capturePath = join(dir, 'requests.jsonl')
  writeFileSync(authFile, JSON.stringify({
    account: { uid: 'wb-uid-1', nickname: encryptField('测试昵称', key, keyId) },
    auth: { domain: 'www.workbuddy.cn', accessToken: encryptField(fakeToken, key, keyId) },
  }), 'utf8')
  writeFileSync(capturePath, '', 'utf8')

  assert.equal(inspectWorkBuddyAuthFiles([authFile]), 'encrypted')
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    electronPath: process.execPath,
    spawn: createRealSubprocessMockSpawn({
      secretBase64,
      captureLogPath: capturePath,
      billingResponses: {
        'get-user-resource-summary': { data: { SubscriptionPackageName: 'WorkBuddy 体验版', Packages: [{ PackageCode: 'pkg-1', CycleTotalCapacity: 500, CycleRemainCapacity: 350, CycleUsedCapacity: 150 }] } },
        'get-user-resource-paid-packages': { data: { Accounts: [] } },
        'get-user-resource-free-packages': { data: { Accounts: [] } },
      },
    }),
  })
  t.after(() => service.dispose())

  const usage = await service.read('workbuddy')
  assert.ok(usage)
  assert.equal(usage.authenticated, true)
  assert.equal(usage.accountName, '测试昵称')
  assert.equal(usage.planType, 'WorkBuddy 体验版')
  assert.equal(usage.provider?.baseUrl, 'https://www.workbuddy.cn')
  assert.equal(usage.providerBalance?.total, 500)
  assert.equal(usage.providerBalance?.used, 150)
  assert.equal(usage.providerBalance?.remaining, 350)
  assert.doesNotMatch(JSON.stringify(usage), new RegExp(fakeToken, 'u'))
  assert.doesNotMatch(JSON.stringify(usage), /atRestSecretKey/u)

  const requests = readCapturedRequests(capturePath)
  assert.equal(requests.length, 3)
  assert.equal(requests[0]?.url, 'https://www.workbuddy.cn/billing/meter/get-user-resource-summary')
  assert.equal(requests[0]?.headers.Authorization, `Bearer ${fakeToken}`)
  assert.equal(requests[0]?.headers['X-User-Id'], 'wb-uid-1')
  assert.equal(requests[0]?.headers['Accept-Language'], 'zh')
  assert.equal(requests[0]?.headers['X-Product'], 'WorkBuddy')
})

test('WBEF1 整文件对称加密、企业请求头 X-Enterprise-Id + X-Tenant-Id 与国际域名路由', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codingns-wb-wbef1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secretBase64 = randomBytes(32).toString('base64')
  const { key, keyId } = deriveTestKey(secretBase64)
  const fakeToken = 'wb-ent-token-xyz'
  const authFile = join(dir, 'workbuddy-desktop.info')
  const capturePath = join(dir, 'requests.jsonl')
  const docJson = JSON.stringify({
    account: { uid: 'ent-uid-9', nickname: 'Enterprise User', enterpriseId: 'ent-1', tenantId: 'tenant-42' },
    auth: { domain: 'www.workbuddy.ai', accessToken: fakeToken },
  })
  writeFileSync(authFile, `WBEF1\n${JSON.stringify(encryptSymV1(docJson, key, keyId, 'WBEF1', 1))}`, 'utf8')
  writeFileSync(capturePath, '', 'utf8')

  assert.equal(inspectWorkBuddyAuthFiles([authFile]), 'encrypted')
  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    electronPath: process.execPath,
    spawn: createRealSubprocessMockSpawn({
      secretBase64,
      captureLogPath: capturePath,
      billingResponses: {
        'get-enterprise-user-usage': { data: { limitNum: 2000, credit: 400, cycleResetTime: '2027-02-01T00:00:00Z' } },
      },
    }),
  })
  t.after(() => service.dispose())

  const usage = await service.read('workbuddy')
  assert.ok(usage)
  assert.equal(usage.accountName, 'Enterprise User')
  assert.equal(usage.planType, '企业版')
  assert.equal(usage.provider?.baseUrl, 'https://www.workbuddy.ai')
  assert.equal(usage.providerBalance?.total, 2000)
  assert.equal(usage.providerBalance?.used, 400)
  assert.equal(usage.providerBalance?.remaining, 1600)
  assert.doesNotMatch(JSON.stringify(usage), new RegExp(fakeToken, 'u'))

  const requests = readCapturedRequests(capturePath)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.url, 'https://www.workbuddy.ai/billing/meter/get-enterprise-user-usage')
  assert.equal(requests[0]?.headers['Accept-Language'], 'en')
  assert.equal(requests[0]?.headers['X-Enterprise-Id'], 'ent-1')
  assert.equal(requests[0]?.headers['X-Tenant-Id'], 'tenant-42')
})

test('未登录、不支持的 scheme、明文 token 与 WBIPC 成功时均不拉起 Electron 子进程', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codingns-wb-nospawn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let spawnCalls = 0
  const spySpawn = (() => {
    spawnCalls += 1
    throw new Error('Electron must not be spawned')
  }) as unknown as typeof realSpawn

  // 1) 缺失文件
  const missingService = new CodeBuddySubscriptionService({
    authFiles: [join(dir, 'absent.info')],
    electronPath: process.execPath,
    spawn: spySpawn,
  })
  assert.equal(await missingService.read('workbuddy'), null)
  assert.equal(spawnCalls, 0)

  // 2) 不支持的 scheme（如 asym-v1）
  const asymFile = join(dir, 'asym.info')
  writeFileSync(asymFile, JSON.stringify({
    account: { uid: 'u1' },
    auth: { domain: 'www.workbuddy.cn', accessToken: { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify({ scheme: 'asym-v1', suite: 1, keyId: 'abc', nonce: 'a', authTag: 'b', ciphertext: 'c' })).toString('base64') } },
  }), 'utf8')
  assert.equal(inspectWorkBuddyAuthFiles([asymFile]), 'none')
  const asymService = new CodeBuddySubscriptionService({ authFiles: [asymFile], electronPath: process.execPath, spawn: spySpawn })
  assert.equal(await asymService.read('workbuddy'), null)
  assert.equal(spawnCalls, 0)

  // 3) 明文 token
  const plainFile = join(dir, 'plain.info')
  writeFileSync(plainFile, JSON.stringify({
    account: { uid: 'u2' },
    auth: { domain: 'www.workbuddy.cn', accessToken: 'plain-secret' },
  }), 'utf8')
  const plainService = new CodeBuddySubscriptionService({
    authFiles: [plainFile],
    electronPath: process.execPath,
    spawn: spySpawn,
    fetch: (async (url: string) => url.endsWith('get-user-resource-summary')
      ? Response.json({ data: { SubscriptionPackageName: 'Plain', Packages: [{ PackageCode: 'p', CycleTotalCapacity: 10, CycleRemainCapacity: 9 }] } })
      : Response.json({ data: { Accounts: [] } })) as typeof fetch,
  })
  assert.equal((await plainService.read('workbuddy'))?.providerBalance?.remaining, 9)
  assert.equal(spawnCalls, 0)

  // 4) WBIPC 成功（仅 POSIX/支持 unix socket path，Windows 用命名管道）
  const wbHome = join(dir, 'home')
  const configDir = join(wbHome, '.workbuddy')
  const authDir = join(configDir, 'auth')
  const ipcDir = join(configDir, 'wbipc')
  mkdirSync(authDir, { recursive: true })
  mkdirSync(ipcDir, { recursive: true })
  const secretBase64 = randomBytes(32).toString('base64')
  const { key, keyId } = deriveTestKey(secretBase64)
  writeFileSync(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: 'ipc-u1', nickname: 'IPC User' },
    auth: { domain: 'www.workbuddy.cn', accessToken: encryptField('secret-ipc', key, keyId) },
  }), 'utf8')
  const ticket = 'test-ipc-ticket'
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\codingns-wbipc-test-${process.pid}-${Date.now()}`
    : join(ipcDir, 'test.sock')
  const server = createServer((socket) => {
    let buffer = ''
    let clientNonce = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const idx = buffer.indexOf('\n')
        if (idx < 0) return
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        const frame = JSON.parse(line) as Record<string, any>
        const transcript = (role: string) => {
          const parts = [role, '1', endpoint, clientNonce, 'srv-nonce']
          return Buffer.concat(parts.map((part) => {
            const b = Buffer.from(part, 'utf8')
            const l = Buffer.alloc(4)
            l.writeUInt32BE(b.length, 0)
            return Buffer.concat([l, b])
          }))
        }
        if (frame.type === 'session_hello') {
          clientNonce = frame.client_nonce
          const serverProof = createHmac('sha256', Buffer.from(ticket, 'utf8')).update(transcript('wbipc-s')).digest('base64url')
          socket.write(`${JSON.stringify({ type: 'session_challenge', server_nonce: 'srv-nonce', server_proof: serverProof })}\n`)
        } else if (frame.type === 'session_prove') {
          socket.write(`${JSON.stringify({ type: 'session_hello_ack' })}\n`)
        } else if (frame.method === 'broker/GetPipe') {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { channel: 'req1' } })}\n`)
        } else if (frame.method === 'req1/http.fetch') {
          const body = String(frame.params?.path ?? '').endsWith('get-user-resource-summary')
            ? { data: { SubscriptionPackageName: 'IPC Plan', Packages: [{ PackageCode: 'ipc', CycleTotalCapacity: 50, CycleRemainCapacity: 40 }] } }
            : { data: { Accounts: [] } }
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { status: 200, headers: { 'content-type': 'application/json' }, body_b64: Buffer.from(JSON.stringify(body)).toString('base64') } })}\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve) })
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  writeFileSync(join(ipcDir, 'endpoint.json'), JSON.stringify({ endpoint, ticket }), 'utf8')

  const ipcService = new CodeBuddySubscriptionService({
    homeDirectory: wbHome,
    environment: { WORKBUDDY_CONFIG_DIR: configDir },
    electronPath: process.execPath,
    spawn: spySpawn,
  })
  const ipcResult = await ipcService.read('workbuddy')
  assert.equal(ipcResult?.providerBalance?.remaining, 40)
  assert.equal(ipcResult?.accountName, 'IPC User')
  assert.equal(spawnCalls, 0)
})

test('WorkBuddy 并发单飞去重、refresh 跳过缓存、invalidateWorkBuddy、null 不缓存与超时/dispose 清理子进程', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codingns-wb-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secretBase64 = randomBytes(32).toString('base64')
  const { key, keyId } = deriveTestKey(secretBase64)
  const authFile = join(dir, 'workbuddy-desktop.info')
  writeFileSync(authFile, JSON.stringify({
    account: { uid: 'cache-uid' },
    auth: { domain: 'www.workbuddy.cn', accessToken: encryptField('cache-token', key, keyId) },
  }), 'utf8')

  let spawnCount = 0
  let killedCount = 0
  let nowMs = 1_000
  let nextResponse: unknown = {
    origin: 'https://www.workbuddy.cn',
    region: 'cn',
    accountName: 'Cache User',
    enterprise: null,
    summary: { data: { SubscriptionPackageName: 'Plan A', Packages: [{ PackageCode: 'p', CycleTotalCapacity: 100, CycleRemainCapacity: 70 }] } },
    paid: { data: { Accounts: [] } },
    free: { data: { Accounts: [] } },
  }
  let hangMode = false
  const fakeSpawn = (() => {
    spawnCount += 1
    const child = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    stdin.on('finish', () => {
      if (hangMode) return
      const payload = nextResponse
      setTimeout(() => {
        stdout.write(`${JSON.stringify(payload)}\n`)
        stdout.end()
        child.emit('close', 0)
      }, 15)
    })
    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        killedCount += 1
        stdout.end()
        stderr.end()
        queueMicrotask(() => child.emit('close', null))
        return true
      },
    })
  }) as unknown as typeof realSpawn

  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    electronPath: process.execPath,
    spawn: fakeSpawn,
    cacheTtlMs: 60_000,
    timeoutMs: 80,
    now: () => nowMs,
  })

  // 并发调用只拉起一次子进程
  const [r1, r2] = await Promise.all([service.read('workbuddy'), service.read('workbuddy')])
  assert.equal(spawnCount, 1)
  assert.equal(r1?.providerBalance?.remaining, 70)
  assert.equal(r2?.providerBalance?.remaining, 70)

  // TTL 内命中缓存
  nowMs += 30_000
  assert.equal((await service.read('workbuddy'))?.providerBalance?.remaining, 70)
  assert.equal(spawnCount, 1)

  // ProviderSubscriptionService 透传 refresh: true 跳过缓存
  const provider = new ProviderSubscriptionService({ codeBuddyService: service })
  nextResponse = {
    origin: 'https://www.workbuddy.cn',
    region: 'cn',
    accountName: 'Cache User',
    enterprise: null,
    summary: { data: { SubscriptionPackageName: 'Plan B', Packages: [{ PackageCode: 'p', CycleTotalCapacity: 100, CycleRemainCapacity: 90 }] } },
    paid: { data: { Accounts: [] } },
    free: { data: { Accounts: [] } },
  }
  assert.equal((await provider.read('workbuddy', undefined, undefined, { refresh: true }))?.providerBalance?.remaining, 90)
  assert.equal(spawnCount, 2)

  // invalidateWorkBuddy 后重新拉取，且 null 不缓存
  service.invalidateWorkBuddy()
  nextResponse = null
  assert.equal(await service.read('workbuddy'), null)
  assert.equal(spawnCount, 3)
  nextResponse = {
    origin: 'https://www.workbuddy.cn',
    region: 'cn',
    accountName: 'Cache User',
    enterprise: null,
    summary: { data: { SubscriptionPackageName: 'Plan C', Packages: [{ PackageCode: 'p', CycleTotalCapacity: 100, CycleRemainCapacity: 55 }] } },
    paid: { data: { Accounts: [] } },
    free: { data: { Accounts: [] } },
  }
  assert.equal((await service.read('workbuddy'))?.providerBalance?.remaining, 55)
  assert.equal(spawnCount, 4)

  // dispose 中止挂起的子进程
  service.invalidateWorkBuddy()
  hangMode = true
  const hanging = service.read('workbuddy')
  await new Promise((resolve) => setTimeout(resolve, 10))
  service.dispose()
  assert.equal(await hanging, null)
  assert.ok(killedCount >= 1)
})

test('resolveWorkBuddyElectronExecutable 优先 versions\\WorkBuddy-app.exe、支持环境变量覆盖、Linux 返回 null', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codingns-wb-resolve-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'Programs', 'WorkBuddy')
  const v513 = join(app, 'versions', '5.13.2')
  const v512 = join(app, 'versions', '5.12.3')
  mkdirSync(v513, { recursive: true })
  mkdirSync(v512, { recursive: true })
  writeFileSync(join(app, 'WorkBuddy.exe'), '')
  writeFileSync(join(v513, 'WorkBuddy-app.exe'), '')
  writeFileSync(join(v512, 'WorkBuddy-app.exe'), '')

  // Linux 不猜路径
  assert.equal(resolveWorkBuddyElectronExecutable({ platform: 'linux', environment: { WORKBUDDY_ELECTRON_PATH: '' } }), null)

  // 自动选中最高版本 WorkBuddy-app.exe，而非根目录壳启动器 WorkBuddy.exe
  assert.equal(
    resolveWorkBuddyElectronExecutable({
      platform: 'win32',
      environment: { LOCALAPPDATA: root, ProgramFiles: join(root, 'absent'), WORKBUDDY_ELECTRON_PATH: '', WORKBUDDY_CLI_PATH: '', CODINGNS_AGENT_WORKBUDDY_PATH: '' },
    }),
    win32.join(v513, 'WorkBuddy-app.exe'),
  )

  // CODINGNS_AGENT_WORKBUDDY_PATH 指向外层外壳 exe 仍优先选中 versions\5.13.2\WorkBuddy-app.exe
  assert.equal(
    resolveWorkBuddyElectronExecutable({
      platform: 'win32',
      environment: { CODINGNS_AGENT_WORKBUDDY_PATH: join(app, 'WorkBuddy.exe'), WORKBUDDY_ELECTRON_PATH: '', WORKBUDDY_CLI_PATH: '' },
    }),
    win32.join(v513, 'WorkBuddy-app.exe'),
  )

  // WORKBUDDY_ELECTRON_PATH 覆盖最高优先
  assert.equal(
    resolveWorkBuddyElectronExecutable({
      platform: 'win32',
      environment: { WORKBUDDY_ELECTRON_PATH: 'C:\\custom\\WorkBuddy-app.exe', CODINGNS_AGENT_WORKBUDDY_PATH: app },
    }),
    'C:\\custom\\WorkBuddy-app.exe',
  )

  // 代理环境注入 NODE_USE_ENV_PROXY=1，不覆盖显式 0
  assert.equal(buildWorkBuddyElectronEnv({ https_proxy: 'http://127.0.0.1:7890' }).NODE_USE_ENV_PROXY, '1')
  assert.equal(buildWorkBuddyElectronEnv({ HTTP_PROXY: 'http://127.0.0.1:7890', NODE_USE_ENV_PROXY: '0' }).NODE_USE_ENV_PROXY, '0')

  // WORKBUDDY_CLI_PATH 指向根目录内置脚本且 versions/ 存在时，仍必须选中 versions\5.13.2\WorkBuddy-app.exe
  assert.equal(
    resolveWorkBuddyElectronExecutable({
      platform: 'win32',
      environment: {
        WORKBUDDY_CLI_PATH: join(app, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'),
        WORKBUDDY_ELECTRON_PATH: '',
        CODINGNS_AGENT_WORKBUDDY_PATH: '',
      },
    }),
    win32.join(v513, 'WorkBuddy-app.exe'),
  )
})

test('WorkBuddy refresh/invalidate 竞态守卫、字段加密 uid 预检与监听器清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codingns-wb-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secretBase64 = randomBytes(32).toString('base64')
  const { key, keyId } = deriveTestKey(secretBase64)

  // 字段加密 uid/domain 搭配明文 accessToken 也必须识别为 encrypted
  const encMetaFile = join(dir, 'enc-meta.info')
  writeFileSync(encMetaFile, JSON.stringify({
    account: { uid: encryptField('u-enc', key, keyId) },
    auth: { domain: encryptField('www.workbuddy.cn', key, keyId), accessToken: 'plain-token' },
  }), 'utf8')
  assert.equal(inspectWorkBuddyAuthFiles([encMetaFile]), 'encrypted')

  const authFile = join(dir, 'workbuddy-desktop.info')
  writeFileSync(authFile, JSON.stringify({
    account: { uid: 'race-uid' },
    auth: { domain: 'www.workbuddy.cn', accessToken: encryptField('race-token', key, keyId) },
  }), 'utf8')

  const makePayload = (remaining: number) => ({
    origin: 'https://www.workbuddy.cn',
    region: 'cn',
    accountName: 'Race User',
    enterprise: null,
    summary: { data: { SubscriptionPackageName: 'Plan', Packages: [{ PackageCode: 'p', CycleTotalCapacity: 100, CycleRemainCapacity: remaining }] } },
    paid: { data: { Accounts: [] } },
    free: { data: { Accounts: [] } },
  })

  const pendingChildren: Array<{
    child: EventEmitter
    stdout: PassThrough
    stderr: PassThrough
    resolve: (remaining: number) => void
  }> = []

  const raceSpawn = (() => {
    const child = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    const entry = {
      child,
      stdout,
      stderr,
      resolve(remaining: number) {
        stdout.write(`${JSON.stringify(makePayload(remaining))}\n`)
        stdout.end()
        child.emit('close', 0)
      },
    }
    pendingChildren.push(entry)
    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        // 故意模拟子进程忽略 kill 并稍后返回陈旧响应
        return true
      },
    })
  }) as unknown as typeof realSpawn

  const service = new CodeBuddySubscriptionService({
    authFiles: [authFile],
    electronPath: process.execPath,
    spawn: raceSpawn,
    cacheTtlMs: 60_000,
    timeoutMs: 5_000,
  })
  t.after(() => service.dispose())

  // 1) 非 refresh 请求 A 先发起；refresh 请求 B 绕过 A 并先完成；随后 A 返回旧值不得覆盖缓存
  const reqA = service.read('workbuddy')
  const reqB = service.read('workbuddy', { refresh: true })
  assert.equal(pendingChildren.length, 2)
  pendingChildren[1]!.resolve(95)
  assert.equal((await reqB)?.providerBalance?.remaining, 95)
  pendingChildren[0]!.resolve(10)
  assert.equal((await reqA)?.providerBalance?.remaining, 10)
  // 命中缓存时必须仍是 B 的新值 95
  assert.equal((await service.read('workbuddy'))?.providerBalance?.remaining, 95)
  assert.equal(pendingChildren[0]!.stdout.listenerCount('data'), 0)
  assert.equal(pendingChildren[0]!.stderr.listenerCount('data'), 0)
  assert.equal(pendingChildren[0]!.child.listenerCount('close'), 0)

  // 2) invalidateWorkBuddy 后，即使旧在途请求忽略 abort 返回旧值也不得写入缓存
  service.invalidateWorkBuddy()
  const stale = service.read('workbuddy')
  assert.equal(pendingChildren.length, 3)
  service.invalidateWorkBuddy()
  pendingChildren[2]!.resolve(22)
  await stale
  const fresh = service.read('workbuddy')
  assert.equal(pendingChildren.length, 4)
  pendingChildren[3]!.resolve(88)
  assert.equal((await fresh)?.providerBalance?.remaining, 88)
})
