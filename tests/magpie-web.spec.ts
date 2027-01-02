import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { FeatureRegistry } from '../src/features/registry.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { MagpieManagementService } from '../src/host/cli-adapters/magpie-management.js'
import { MagpieUpdateService } from '../src/host/cli-adapters/magpie-update.js'
import { MagpieUsageService } from '../src/host/cli-adapters/magpie-usage.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../src/shared/contracts/config.js'
import { MagpieWebService, normalizeMagpieCommandKey } from '../src/host/cli-adapters/magpie-web.js'
import { WINDOWS } from '../src/host/cli-adapters/process-utils.js'

test('Magpie Web starts on a loopback ephemeral port, authenticates, and stops only its owned child', async () => {
  const calls: Array<{ url: URL; method: string; cookie: string | null }> = []
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => {
    child.exitCode = 0
    queueMicrotask(() => child.emit('exit', 0, null))
    return true
  }) as ChildProcess['kill']
  const service = new MagpieWebService({
    webKey: '0123456789abcdef',
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: ((command, args, options) => {
      assert.equal(command, '/mock/bin/magpie')
      assert.deepEqual(args, ['web', '--addr', '127.0.0.1:0', '--no-open'])
      assert.equal(options?.env?.MAGPIE_WEB_KEY, '0123456789abcdef')
      assert.equal(options?.env?.MAGPIE_WEB_URL, '')
      queueMicrotask(() => child.stdout.write('● magpie web on http://127.0.0.1:54321/?k=0123456789abcdef\n'))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      const cookie = new Headers(init?.headers).get('cookie')
      calls.push({ url, method, cookie })
      if (url.pathname === '/') {
        assert.equal(url.searchParams.get('k'), '0123456789abcdef')
        return new Response(null, {
          status: 303,
          headers: {
            location: '/',
            'set-cookie': 'magpie_web_54321=0123456789abcdef; Path=/; HttpOnly; SameSite=Lax',
          },
        })
      }
      assert.equal(cookie, 'magpie_web_54321=0123456789abcdef')
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.pathname === '/api/settings') return Response.json({ theme: 'dark' })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  assert.deepEqual(await service.requestJson('/api/settings'), { theme: 'dark' })
  assert.deepEqual(calls.map(call => [call.method, call.url.pathname]), [
    ['GET', '/'],
    ['GET', '/api/providers'],
    ['GET', '/api/settings'],
  ])
  await service.dispose()
  assert.equal(child.exitCode, 0)
  await assert.rejects(service.start(), /disposed/u)
})

test('Magpie Web generates an unshared API key when no valid key is configured', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  let generatedKey = ''
  const service = new MagpieWebService({
    environment: { MAGPIE_WEB_KEY: '' },
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: ((_command, _args, options) => {
      generatedKey = options?.env?.MAGPIE_WEB_KEY ?? ''
      assert.match(generatedKey, /^[A-Za-z0-9_-]{43}$/u)
      queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:54323/?k=${generatedKey}\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/') {
        assert.equal(url.searchParams.get('k'), generatedKey)
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': `magpie_web_54323=${generatedKey}; Path=/; HttpOnly` },
        })
      }
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  await service.start()
  assert.notEqual(generatedKey, '')
  await service.dispose()
})

test('Magpie Web rejects unsafe routes, redirects, and oversized JSON without returning response bodies', async () => {
  let mode: 'redirect' | 'oversized' = 'redirect'
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  const service = new MagpieWebService({
    webKey: '0123456789abcdef',
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write('magpie web on http://127.0.0.1:54322/\n'))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/') return new Response(null, {
        status: 303,
        headers: { location: '/', 'set-cookie': 'magpie_web_54322=0123456789abcdef; Path=/' },
      })
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://example.com/' } })
      return new Response(JSON.stringify({ message: 'x'.repeat(128) }), {
        headers: { 'content-type': 'application/json', 'content-length': '4194305' },
      })
    }) as typeof fetch,
  })

  await assert.rejects(service.requestJson('/api/../settings'), /Invalid Magpie Web API route/u)
  await assert.rejects(service.requestJson('/api/settings'), /Magpie Web API returned HTTP 302/u)
  mode = 'oversized'
  await assert.rejects(service.requestJson('/api/settings'), /invalid or oversized response/u)
  await service.dispose()
})

test('Magpie Web fetches only bounded image assets through the authenticated session', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  const requests: string[] = []
  const service = new MagpieWebService({
    webKey: '0123456789abcdef',
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write('magpie web on http://127.0.0.1:54324/\n'))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      requests.push(url.pathname)
      if (url.pathname === '/') return new Response(null, {
        status: 303,
        headers: { location: '/', 'set-cookie': 'magpie_web_54324=0123456789abcdef; Path=/' },
      })
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.pathname === '/icons/workbuddy-color.svg') return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
      if (url.pathname === '/icons/missing.svg') return new Response(null, { status: 404 })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  assert.equal(await service.requestAssetDataUrl('/icons/workbuddy-color.svg'), 'data:image/svg+xml;base64,PHN2Zy8+')
  assert.equal(await service.requestAssetDataUrl('/icons/missing.svg'), null)
  await assert.rejects(service.requestAssetDataUrl('/icons/%2e%2e%2fsecret.svg'), /Invalid Magpie Web asset route/u)
  assert.deepEqual(requests, ['/', '/api/providers', '/icons/workbuddy-color.svg', '/icons/missing.svg'])
  await service.dispose()
})

test('Magpie Web follows the page port Magpie announces again after an in-place update restart', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  const key = '0123456789abcdef'
  let pagePort = 54331
  const calls: Array<{ port: string; path: string; cookie: string | null }> = []
  const service = new MagpieWebService({
    webKey: key,
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write(`● magpie web on http://127.0.0.1:${pagePort}/?k=${key}\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      calls.push({ port: url.port, path: url.pathname, cookie: new Headers(init?.headers).get('cookie') })
      if (url.port !== String(pagePort)) throw connectionFailure(url.port)
      if (url.pathname === '/') {
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': `magpie_web_${pagePort}=${key}; Path=/; HttpOnly` },
        })
      }
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.pathname === '/api/settings') return Response.json({ theme: 'dark' })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  assert.deepEqual(await service.requestJson('/api/settings'), { theme: 'dark' })
  assert.equal(calls.at(-1)?.port, '54331')
  // Magpie applied an update: the same child restarted itself on a new ephemeral port and
  // announced the new link on the stdout pipe the Host still reads.
  pagePort = 54332
  child.stdout.write(`● magpie web on http://127.0.0.1:${pagePort}/?k=${key}\n`)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await service.requestJson('/api/settings'), { theme: 'dark' })
  assert.deepEqual(calls.slice(-2), [
    { port: '54332', path: '/', cookie: null },
    { port: '54332', path: '/api/settings', cookie: `magpie_web_54332=${key}` },
  ], 'the moved page is authenticated again because its cookie is named after the port')
  await service.dispose()
})

test('Magpie Web retries once against the port the restarted child announces after the request failed', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  const key = '0123456789abcdef'
  let pagePort = 54341
  const calls: Array<{ port: string; path: string; cookie: string | null }> = []
  const service = new MagpieWebService({
    webKey: key,
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write(`● magpie web on http://127.0.0.1:${pagePort}/?k=${key}\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      calls.push({ port: url.port, path: url.pathname, cookie: new Headers(init?.headers).get('cookie') })
      if (url.port !== String(pagePort)) {
        // the page moved a moment ago; its announcement reaches the Host just after this failure
        const moved = String(pagePort)
        setTimeout(() => child.stdout.write(`● magpie web on http://127.0.0.1:${moved}/?k=${key}\n`), 20)
        throw connectionFailure(url.port)
      }
      if (url.pathname === '/') {
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': `magpie_web_${pagePort}=${key}; Path=/; HttpOnly` },
        })
      }
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.pathname === '/api/settings') return Response.json({ theme: 'dark' })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  assert.deepEqual(await service.requestJson('/api/settings'), { theme: 'dark' })
  // the page restarts in place before the Host has read the new announcement
  pagePort = 54342
  assert.deepEqual(await service.requestJson('/api/settings'), { theme: 'dark' })
  assert.deepEqual(calls.slice(-3), [
    { port: '54341', path: '/api/settings', cookie: `magpie_web_54341=${key}` },
    { port: '54342', path: '/', cookie: null },
    { port: '54342', path: '/api/settings', cookie: `magpie_web_54342=${key}` },
  ])
  await service.dispose()
})

test('Magpie Web reports an HTTP failure without retrying it', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  let settingsReads = 0
  const service = new MagpieWebService({
    webKey: '0123456789abcdef',
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write('magpie web on http://127.0.0.1:54351/\n'))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/') return new Response(null, {
        status: 303,
        headers: { location: '/', 'set-cookie': 'magpie_web_54351=0123456789abcdef; Path=/' },
      })
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      settingsReads += 1
      return new Response(null, { status: 500 })
    }) as typeof fetch,
  })

  await assert.rejects(service.requestJson('/api/settings'), /Magpie Web API returned HTTP 500/u)
  assert.equal(settingsReads, 1)
  await service.dispose()
})

test('Magpie Web resends a mutation only when the connection was refused', async () => {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; pid: undefined; exitCode: number | null; signalCode: NodeJS.Signals | null }
  child.stdout = new PassThrough()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.kill = (() => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); return true }) as ChildProcess['kill']
  const key = '0123456789abcdef'
  let pagePort = 54361
  let failureCode = 'ECONNREFUSED'
  let announceOnFailure = false
  const calls: Array<{ port: string; path: string; method: string }> = []
  const service = new MagpieWebService({
    webKey: key,
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write(`● magpie web on http://127.0.0.1:${pagePort}/?k=${key}\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      calls.push({ port: url.port, path: url.pathname, method: init?.method ?? 'GET' })
      if (url.port !== String(pagePort)) {
        if (announceOnFailure) {
          announceOnFailure = false
          const moved = String(pagePort)
          setTimeout(() => child.stdout.write(`● magpie web on http://127.0.0.1:${moved}/?k=${key}\n`), 20)
        }
        throw connectionFailure(url.port, failureCode)
      }
      if (url.pathname === '/') {
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': `magpie_web_${pagePort}=${key}; Path=/; HttpOnly` },
        })
      }
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.pathname === '/api/provider/save') return Response.json({ saved: true })
      throw new Error(`unexpected path ${url.pathname}`)
    }) as typeof fetch,
  })

  await service.start()
  // a refused connection never reached the page: the mutation is sent again on the new port
  pagePort = 54362
  announceOnFailure = true
  assert.deepEqual(
    await service.requestJson('/api/provider/save', { method: 'POST', body: { id: 'synthetic' } }),
    { saved: true },
  )
  assert.deepEqual(calls.slice(-3).map(call => [call.port, call.path, call.method]), [
    ['54361', '/api/provider/save', 'POST'],
    ['54362', '/', 'GET'],
    ['54362', '/api/provider/save', 'POST'],
  ])
  // a reset may have happened after Magpie applied it: report it instead of repeating it
  pagePort = 54363
  announceOnFailure = false
  failureCode = 'ECONNRESET'
  await assert.rejects(
    service.requestJson('/api/provider/save', { method: 'POST', body: { id: 'synthetic' } }),
    /fetch failed/u,
  )
  assert.equal(calls.at(-1)?.port, '54362')
  assert.equal(calls.filter(call => call.port === '54363').length, 0)
  await service.dispose()
})

test('Magpie Web replaces an unreachable owned child once when no new port is announced', async () => {
  const key = '0123456789abcdef'
  const children: ReturnType<typeof createMockWebChild>[] = []
  let pagePort = 54371
  const service = new MagpieWebService({
    webKey: key,
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      const child = createMockWebChild()
      children.push(child)
      const port = pagePort
      queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:${port}/\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      if (url.port !== String(pagePort)) throw connectionFailure(url.port)
      if (url.pathname === '/') return mockWebLogin(url.port, key)
      assert.equal(new Headers(init?.headers).get('cookie'), `magpie_web_${pagePort}=${key}`)
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      return Response.json({ port: url.port })
    }) as typeof fetch,
  })

  try {
    assert.deepEqual(await service.requestJson('/api/settings'), { port: '54371' })
    pagePort = 54372
    assert.deepEqual(await Promise.all([
      service.requestJson('/api/settings'),
      service.requestJson('/api/usage'),
      service.requestJson('/api/provider/save', { method: 'POST', body: { id: 'synthetic' } }),
    ]), [{ port: '54372' }, { port: '54372' }, { port: '54372' }])
    assert.deepEqual(children.map(child => child.exitCode), [0, null])
  } finally {
    await service.dispose()
  }
})

test('Magpie Web authenticates the new port while a login to the old port is still in flight', async () => {
  const key = '0123456789abcdef'
  const child = createMockWebChild()
  const oldLoginStarted = Promise.withResolvers<void>()
  const oldLogin = Promise.withResolvers<Response>()
  let pagePort = 54381
  let refreshOldLogin = false
  let newLogins = 0
  const service = new MagpieWebService({
    webKey: key,
    resolveCommand: async () => '/mock/bin/magpie',
    spawn: (() => {
      queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:${pagePort}/\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/' && url.port === '54381' && refreshOldLogin) {
        oldLoginStarted.resolve()
        return oldLogin.promise
      }
      if (url.port !== String(pagePort)) throw connectionFailure(url.port)
      if (url.pathname === '/') {
        if (url.port === '54382') newLogins += 1
        return mockWebLogin(url.port, key)
      }
      assert.equal(new Headers(init?.headers).get('cookie'), `magpie_web_${pagePort}=${key}`)
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      if (url.port === '54381') return new Response(null, { status: 401 })
      return Response.json({ port: url.port })
    }) as typeof fetch,
  })

  let previousRequest: Promise<unknown> | undefined
  try {
    await assert.rejects(service.requestJson('/api/settings'), /HTTP 401/u)
    refreshOldLogin = true
    previousRequest = service.requestJson('/api/settings')
    await oldLoginStarted.promise
    pagePort = 54382
    child.stdout.write(`magpie web on http://127.0.0.1:${pagePort}/\n`)
    const restartedRequest = service.requestJson('/api/settings')
    await new Promise(resolve => setImmediate(resolve))
    oldLogin.resolve(mockWebLogin('54381', key))
    assert.deepEqual(await Promise.all([restartedRequest, previousRequest]), [{ port: '54382' }, { port: '54382' }])
    assert.equal(newLogins, 1)
  } finally {
    oldLogin.resolve(mockWebLogin('54381', key))
    await previousRequest?.catch(() => undefined)
    await service.dispose()
  }
})

function createMockWebChild(): ChildProcess & { stdout: PassThrough } {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    kill: () => {
      child.exitCode = 0
      queueMicrotask(() => child.emit('exit', 0, null))
      return true
    },
  })
  return child as unknown as ChildProcess & { stdout: PassThrough }
}

function mockWebLogin(port: string, key: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: '/', 'set-cookie': `magpie_web_${port}=${key}; Path=/; HttpOnly` },
  })
}

function connectionFailure(port: string, code = 'ECONNREFUSED'): TypeError {
  const error = new TypeError('fetch failed')
  Object.defineProperty(error, 'cause', {
    value: Object.assign(new Error(`connect ${code} 127.0.0.1:${port}`), { code }),
  })
  return error
}

test('installed Magpie Web API end-to-end in a temporary isolated profile', { skip: process.env.CODINGNS_MAGPIE_WEB_INTEGRATION !== '1' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-magpie-web-integration-'))
  const home = join(root, 'home')
  const config = join(root, 'config')
  const data = join(root, 'data')
  const cache = join(root, 'cache')
  await Promise.all([mkdir(home), mkdir(config), mkdir(data), mkdir(cache)])
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    MAGPIE_ADDR: '127.0.0.1:0',
    MAGPIE_NO_ACCOUNTS: '1',
    MAGPIE_WEB_URL: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
    http_proxy: '', https_proxy: '', all_proxy: '',
  }
  delete environment.MAGPIE_WEB_KEY
  const setupSyntheticRecord = (args: readonly string[]): void => {
    const result = spawnSync('magpie', [...args], {
      env: environment,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    })
    assert.equal(result.error, undefined, 'the installed Magpie CLI must be executable')
    assert.equal(result.status, 0, `isolated synthetic setup failed for magpie ${args[0]}`)
  }
  try {
    setupSyntheticRecord(['provider', 'add', 'synthetic', 'name=Synthetic', 'url=http://127.0.0.1:4499/v1', 'models=model-a'])
    setupSyntheticRecord(['provider', 'add', 'synthetic-other', 'name=Synthetic Other', 'url=http://127.0.0.1:4498/v1', 'models=model-b'])
    setupSyntheticRecord(['group', 'add', 'CodingNS Integration', 'models=synthetic/model-a,synthetic/*', 'routing=order', 'stays=session'])
    setupSyntheticRecord(['group', 'add', 'CodingNS Untouched', 'models=synthetic-other/model-b', 'routing=smart', 'stays=auto'])
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }

  const settings = {
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: { ...DEFAULT_CODINGNS_SETTINGS.modules, magpieManagement: true },
  }
  const rpc = new CodingNsRpcTable()
  const feature = new FeatureRegistry({
    rpc,
    settings: { get: () => settings, watch: () => () => undefined },
  } as never)
  const web = new MagpieWebService({ environment })
  feature.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieWeb: web,
    magpieUsage: new MagpieUsageService({ webApi: web }),
    magpieManagement: new MagpieManagementService({ webApi: web }),
  }))
  try {
    await feature.start('cliAdapters')
    await new Promise(resolve => setImmediate(resolve))

    const readSnapshotRpc = rpc.resolve('magpie/management/snapshot')
    const updateProviderRpc = rpc.resolve('magpie/management/provider/update')
    const updateGroupRpc = rpc.resolve('magpie/management/group/update')
    const readDashboardRpc = rpc.resolve('magpie/usage/dashboard')
    const readRequestsRpc = rpc.resolve('magpie/usage/requests')
    assert.ok(readSnapshotRpc && updateProviderRpc && updateGroupRpc && readDashboardRpc && readRequestsRpc)
    const snapshot = await readSnapshotRpc.handler(readSnapshotRpc.action, {}) as {
      providerStatus: string
      providers: Array<{ id: string; name: string; state: string; endpoints: Array<{ field: string; url: string }> }>
      accountStatus: string
      accountApiStatus: string
      accounts: unknown[]
      groupStatus: string
      groups: Array<{ id: string; name: string; routing: string | null; stays: string | null; patterns: readonly string[] }>
    }
    assert.equal(snapshot.providerStatus, 'available')
    assert.equal(snapshot.accountStatus, 'available')
    assert.equal(snapshot.accountApiStatus, 'available')
    assert.deepEqual(snapshot.accounts, [], 'the temporary profile contains no signed-in accounts')
    assert.equal(snapshot.groupStatus, 'available')
    assert.ok(snapshot.providers.some(provider => provider.id === 'synthetic'))
    assert.ok(snapshot.groups.some(group => group.name === 'CodingNS Integration'))

    const updatedProvider = await updateProviderRpc.handler(updateProviderRpc.action, {
      id: 'synthetic',
      name: 'Synthetic Edited',
      endpointField: 'chat',
      endpointUrl: 'http://127.0.0.1:4499/v2',
      models: ['synthetic/model-a'],
      on: false,
    }) as { snapshot: typeof snapshot }
    const synthetic = updatedProvider.snapshot.providers.find(provider => provider.id === 'synthetic')
    assert.equal(synthetic?.state, 'off')
    assert.equal(synthetic?.name, 'Synthetic Edited')
    assert.equal(synthetic?.endpoints[0]?.url, 'http://127.0.0.1:4499/v2')

    const reenabledProvider = await updateProviderRpc.handler(updateProviderRpc.action, { id: 'synthetic', on: true }) as { snapshot: typeof snapshot }
    assert.equal(reenabledProvider.snapshot.providers.find(provider => provider.id === 'synthetic')?.state, 'on')

    const group = snapshot.groups.find(item => item.name === 'CodingNS Integration')
    const otherGroupBefore = snapshot.groups.find(item => item.name === 'CodingNS Untouched')
    assert.ok(group && otherGroupBefore)
    const updatedGroup = await updateGroupRpc.handler(updateGroupRpc.action, {
      id: group.id,
      name: 'CodingNS Integration Edited',
      models: ['synthetic/model-a', 'synthetic/*'],
      routing: 'rotate',
      stays: 'turn',
    }) as { snapshot: typeof snapshot }
    const savedGroup = updatedGroup.snapshot.groups.find(item => item.id === group.id)
    assert.equal(savedGroup?.name, 'CodingNS Integration Edited')
    assert.equal(savedGroup?.routing, 'rotate')
    assert.equal(savedGroup?.stays, 'turn')
    assert.deepEqual(savedGroup?.patterns, ['synthetic/*'])
    assert.deepEqual(updatedGroup.snapshot.groups.find(item => item.id === otherGroupBefore.id), otherGroupBefore)
    assert.equal(updatedGroup.snapshot.providers.find(provider => provider.id === 'synthetic-other')?.state, 'on')

    const dashboard = await readDashboardRpc.handler(readDashboardRpc.action, { period: 'today' }) as {
      usageStatus: string
      quotaStatus: string
      quotaHistoryStatus: string
    }
    assert.equal(dashboard.usageStatus, 'available')
    assert.equal(dashboard.quotaStatus, 'available')
    assert.equal(dashboard.quotaHistoryStatus, 'available')
    const requestPage = await readRequestsRpc.handler(readRequestsRpc.action, { period: 'today', offset: 0, limit: 10 }) as {
      items: unknown[]
      total: number | null
    }
    assert.deepEqual(requestPage.items, [])
    assert.equal(requestPage.total, 0)

    const paths = [
      '/api/providers',
      '/api/groups',
      '/api/usage?period=today',
      '/api/usage/requests?period=today&offset=0&limit=10',
      '/api/usage/quotas',
      '/api/usage/quotas/history?days=30',
      '/api/login/usage',
    ]
    const values = await Promise.all(paths.map(path => web.requestJson(path)))
    assert.ok(values[0] && typeof values[0] === 'object' && Array.isArray((values[0] as { providers?: unknown }).providers))
    assert.ok(values[1] && typeof values[1] === 'object' && Array.isArray((values[1] as { groups?: unknown }).groups))
    assert.ok(values[2] && typeof values[2] === 'object' && 'calls' in values[2])
    assert.ok(values[3] && typeof values[3] === 'object' && Array.isArray((values[3] as { rows?: unknown }).rows))
    assert.ok(Array.isArray(values[4]))
    assert.ok(Array.isArray(values[5]))
    assert.ok(values[6] !== null && typeof values[6] === 'object', 'login usage is a structured array or per-agent object')
  } finally {
    await feature.disable('cliAdapters')
    await assert.rejects(web.requestJson('/api/providers'), /disposed/u)
    await rm(root, { recursive: true, force: true })
  }
})

test('MagpieWebService restarts when startupCommand changes and skips restart for the same normalized path', async () => {
  assert.equal(
    normalizeMagpieCommandKey('D:\\Program Files\\magpie\\magpie.exe', true),
    normalizeMagpieCommandKey('d:/program files/magpie/./magpie.exe', true),
  )
  assert.notEqual(
    normalizeMagpieCommandKey('/opt/Magpie/magpie', false),
    normalizeMagpieCommandKey('/opt/magpie/magpie', false),
  )

  const key = '0123456789abcdef'
  const commandA = WINDOWS ? 'D:\\Program Files\\magpie-a\\magpie.exe' : '/mock/magpie-a'
  const commandAEq = WINDOWS ? 'd:/program files/magpie-a/./magpie.exe' : '/mock/./magpie-a'
  const commandB = WINDOWS ? 'D:\\Program Files\\magpie-b\\magpie.exe' : '/mock/magpie-b'
  let currentCommand: string | null = commandA
  const events: string[] = []
  const spawned: Array<{ command: string; child: ReturnType<typeof createMockWebChild>; port: string }> = []
  let nextPort = 54401

  const service = new MagpieWebService({
    webKey: key,
    startupCommand: () => currentCommand,
    resolveCommand: async () => { throw new Error('resolveCommand must not run when startupCommand is set') },
    spawn: ((command) => {
      const child = createMockWebChild()
      const originalKill = child.kill
      child.kill = (() => {
        events.push(`kill:${command}`)
        return originalKill()
      }) as ChildProcess['kill']
      const port = String(nextPort++)
      events.push(`spawn:${command}`)
      spawned.push({ command: String(command), child, port })
      queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:${port}/\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input, init) => {
      const url = new URL(String(input))
      const entry = spawned.find(item => item.port === url.port)
      if (entry === undefined) throw connectionFailure(url.port)
      if (url.pathname === '/') return mockWebLogin(url.port, key)
      assert.equal(new Headers(init?.headers).get('cookie'), `magpie_web_${url.port}=${key}`)
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      return Response.json({ command: entry.command })
    }) as typeof fetch,
  })

  try {
    assert.deepEqual(await service.requestJson('/api/settings'), { command: commandA })
    assert.equal(spawned.length, 1)

    // Equivalent path (Windows casing/separators or POSIX dot segment) must not restart.
    currentCommand = commandAEq
    await service.start()
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0]!.child.exitCode, null)

    // Switching A -> B inside requestJson stops A before spawning B and returns B's response.
    currentCommand = commandB
    assert.deepEqual(await service.requestJson('/api/settings'), { command: commandB })
    assert.deepEqual(events, [
      `spawn:${commandA}`,
      `kill:${commandA}`,
      `spawn:${commandB}`,
    ])
    assert.equal(spawned[0]!.child.exitCode, 0)
    assert.equal(spawned[1]!.child.exitCode, null)

    // Clearing startupCommand stops B instead of silently keeping the stale process.
    currentCommand = null
    await assert.rejects(service.start(), /resolveCommand must not run/u)
    assert.equal(spawned[1]!.child.exitCode, 0)
  } finally {
    await service.dispose()
  }
})

test('MagpieWebService converges rapid command switches during startup and disposal without leaking children', async () => {
  const key = '0123456789abcdef'
  let currentCommand = '/mock/magpie-a'
  const children: Array<{ command: string; child: ReturnType<typeof createMockWebChild>; port: string }> = []
  const events: string[] = []
  let nextPort = 54501
  let holdAKill: (() => void) | undefined

  const service = new MagpieWebService({
    webKey: key,
    startupCommand: () => currentCommand,
    spawn: ((command) => {
      const child = createMockWebChild()
      const port = String(nextPort++)
      events.push(`spawn:${command}`)
      if (command === '/mock/magpie-a') {
        child.kill = (() => {
          events.push('kill-start:/mock/magpie-a')
          holdAKill = () => {
            events.push('kill-done:/mock/magpie-a')
            child.exitCode = 0
            queueMicrotask(() => child.emit('exit', 0, null))
          }
          return true
        }) as ChildProcess['kill']
      } else {
        const originalKill = child.kill
        child.kill = (() => {
          events.push(`kill:${command}`)
          return originalKill()
        }) as ChildProcess['kill']
      }
      children.push({ command: String(command), child, port })
      if (command !== '/mock/magpie-d') {
        queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:${port}/\n`))
      }
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      const entry = children.find(item => item.port === url.port)
      if (entry === undefined) throw connectionFailure(url.port)
      if (url.pathname === '/') return mockWebLogin(url.port, key)
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      return Response.json({ command: entry.command })
    }) as typeof fetch,
  })

  try {
    await service.start()
    assert.equal(children.length, 1)

    // Switch A -> B while A takes time to exit, then immediately switch B -> C.
    currentCommand = '/mock/magpie-b'
    const switchToB = service.start()
    await new Promise(resolve => setImmediate(resolve))
    currentCommand = '/mock/magpie-c'
    const switchToC = service.start()
    assert.ok(holdAKill, 'child A kill must be initiated immediately')
    holdAKill()

    await assert.rejects(switchToB, /cancelled/u)
    await switchToC
    assert.deepEqual(events, [
      'spawn:/mock/magpie-a',
      'kill-start:/mock/magpie-a',
      'kill-done:/mock/magpie-a',
      'spawn:/mock/magpie-c',
    ], 'B is never spawned and A exits before C spawns')
    assert.deepEqual(await service.requestJson('/api/settings'), { command: '/mock/magpie-c' })

    // Switch to slow D and dispose while D is still starting: D must be stopped.
    currentCommand = '/mock/magpie-d'
    const switchToD = service.start()
    await new Promise(resolve => setImmediate(resolve))
    await service.dispose()
    await assert.rejects(switchToD, /cancelled|stopped/u)
    assert.ok(children.every(item => item.child.exitCode === 0), 'no child process may remain alive after dispose')
    await assert.rejects(service.start(), /disposed/u)
  } finally {
    await service.dispose()
  }
})

test('switching or resetting Magpie command in feature restarts Web, clears caches, ignores invalid overrides, and stops on-demand Web when disabled', async (t) => {
  const pathA = WINDOWS ? 'D:\\Magpie\\a\\magpie.exe' : '/mock/magpie-a'
  const pathAEq = WINDOWS ? 'd:/magpie/a/./magpie.exe' : '/mock/./magpie-a'
  const pathB = WINDOWS ? 'D:\\Magpie\\b\\magpie.exe' : '/mock/magpie-b'
  const pathC = WINDOWS ? 'D:\\Magpie\\c\\magpie.exe' : '/mock/magpie-c'
  const invalidPath = WINDOWS ? 'D:\\Magpie\\missing\\magpie.exe' : '/mock/magpie-missing'

  let savedCommand: string | null = pathA
  const webEvents: string[] = []
  let activeWebCommand: string | null = null
  const usageInvalidations: number[] = []
  const managementInvalidations: number[] = []
  let autoCommand: string | null = pathC

  const fakeWeb = {
    async start() {
      const target = getStartupCommand()
      if (normalizeMagpieCommandKey(activeWebCommand) !== normalizeMagpieCommandKey(target)) {
        if (activeWebCommand !== null) webEvents.push(`stop:${activeWebCommand}`)
        activeWebCommand = target
        webEvents.push(`start:${target}`)
      }
    },
    async stop() {
      if (activeWebCommand !== null) {
        webEvents.push(`stop:${activeWebCommand}`)
        activeWebCommand = null
      }
    },
    async dispose() { await this.stop() },
    async requestJson() { return {} },
  } as unknown as MagpieWebService

  let getStartupCommand: () => string | null = () => savedCommand
  let createdWeb: MagpieWebService | undefined
  t.mock.method(MagpieWebService.prototype, 'start', async function (this: MagpieWebService) {
    createdWeb = this
    getStartupCommand = (this as unknown as { startupCommand: () => string | null }).startupCommand
    return fakeWeb.start()
  })
  t.mock.method(MagpieWebService.prototype, 'stop', async function (this: MagpieWebService) {
    createdWeb = this
    return fakeWeb.stop()
  })
  t.mock.method(MagpieWebService.prototype, 'dispose', async function (this: MagpieWebService) {
    return fakeWeb.dispose()
  })

  let magpieEnabled = true
  const rpc = new CodingNsRpcTable()
  const registry = new FeatureRegistry({
    rpc,
    settings: {
      get: () => ({ ...DEFAULT_CODINGNS_SETTINGS, modules: { magpieManagement: magpieEnabled } }),
      watch: () => () => undefined,
    },
  } as never)

  const usageService = new MagpieUsageService({ webApi: fakeWeb })
  const origUsageInvalidate = usageService.invalidateCache.bind(usageService)
  usageService.invalidateCache = () => { usageInvalidations.push(1); origUsageInvalidate() }

  const managementService = new MagpieManagementService({ webApi: fakeWeb })
  const origMgmtInvalidate = managementService.invalidateCache.bind(managementService)
  managementService.invalidateCache = () => { managementInvalidations.push(1); origMgmtInvalidate() }

  registry.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieUsage: usageService,
    magpieManagement: managementService,
    magpieCommandStore: {
      read: async () => savedCommand,
      write: async (value) => { savedCommand = value },
    },
    magpieDetectionOptions: {
      platform: WINDOWS ? 'win32' : 'linux',
      environment: {},
      pathEntries: () => '',
      resolvePath: async () => autoCommand,
      listDirectory: async () => [],
      isExecutable: async (path) => path === pathA || path === pathAEq || path === pathB || path === pathC,
      runVersion: async (path) => {
        if (path === invalidPath) return null
        return { status: 0, stdout: 'magpie 0.1.1476', stderr: '', timedOut: false }
      },
    },
  }))

  await registry.start('cliAdapters')
  t.after(() => registry.disable('cliAdapters'))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(createdWeb)
  assert.deepEqual(webEvents, [`start:${pathA}`])

  const probe = rpc.resolve('magpie/management/detection')!
  const detect = (payload: Record<string, unknown>) => probe.handler(probe.action, payload)

  // Re-detecting the same path (including equivalent Windows casing/separators) must not restart or invalidate caches.
  await detect({ force: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(webEvents, [`start:${pathA}`])
  assert.equal(savedCommand, pathA)
  assert.equal(usageInvalidations.length, 0)
  assert.equal(managementInvalidations.length, 0)

  await detect({ commandPath: pathAEq, force: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(webEvents, [`start:${pathA}`])
  assert.equal(usageInvalidations.length, 0)
  assert.equal(managementInvalidations.length, 0)

  // Invalid manual override must keep saved path, active Web, and caches intact.
  const commandBeforeInvalid = savedCommand
  const failed = await detect({ commandPath: invalidPath, force: true }) as { installed: boolean }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failed.installed, false)
  assert.equal(savedCommand, commandBeforeInvalid)
  assert.deepEqual(webEvents, [`start:${pathA}`])
  assert.equal(usageInvalidations.length, 0)
  assert.equal(managementInvalidations.length, 0)

  // Valid switch A -> B invalidates caches and restarts Web onto B.
  await detect({ commandPath: pathB, force: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(savedCommand, pathB)
  assert.deepEqual(webEvents, [`start:${pathA}`, `stop:${pathA}`, `start:${pathB}`])
  assert.equal(usageInvalidations.length, 1)
  assert.equal(managementInvalidations.length, 1)

  // Reset hitting automatic path C invalidates caches and switches Web onto C.
  await detect({ resetCommand: true, force: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(savedCommand, null)
  assert.deepEqual(webEvents, [`start:${pathA}`, `stop:${pathA}`, `start:${pathB}`, `stop:${pathB}`, `start:${pathC}`])
  assert.equal(usageInvalidations.length, 2)
  assert.equal(managementInvalidations.length, 2)

  // When magpieManagement is disabled, switching path stops an on-demand Web process instead of leaving the old one running.
  magpieEnabled = false
  autoCommand = null
  await detect({ commandPath: pathA, force: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(activeWebCommand, null)
  assert.equal(webEvents.at(-1), `stop:${pathC}`)
  assert.equal(usageInvalidations.length, 3)
  assert.equal(managementInvalidations.length, 3)
})

test('MagpieWebService reuses a resolveCommand fallback child and only restarts when leaving a configured command', async () => {
  const key = '0123456789abcdef'
  const pathA = WINDOWS ? 'D:\\Program Files\\magpie-a\\magpie.exe' : '/mock/magpie-a'
  const pathB = WINDOWS ? 'D:\\Program Files\\magpie-b\\magpie.exe' : '/mock/magpie-b'
  const pathBEq = WINDOWS ? 'd:/program files/magpie-b/./magpie.exe' : '/mock/./magpie-b'
  let currentCommand: string | null = null
  let resolveCalls = 0
  let nextPort = 54601
  const events: string[] = []
  const spawned: Array<{ command: string; child: ReturnType<typeof createMockWebChild>; port: string }> = []

  const service = new MagpieWebService({
    webKey: key,
    startupCommand: () => currentCommand,
    resolveCommand: async () => {
      resolveCalls += 1
      return pathB
    },
    spawn: ((command) => {
      const child = createMockWebChild()
      const originalKill = child.kill
      child.kill = (() => {
        events.push(`kill:${command}`)
        return originalKill()
      }) as ChildProcess['kill']
      const port = String(nextPort++)
      events.push(`spawn:${command}`)
      spawned.push({ command: String(command), child, port })
      queueMicrotask(() => child.stdout.write(`magpie web on http://127.0.0.1:${port}/\n`))
      return child
    }) as typeof import('node:child_process').spawn,
    fetch: (async (input) => {
      const url = new URL(String(input))
      const entry = spawned.find(item => item.port === url.port)
      if (entry === undefined) throw connectionFailure(url.port)
      if (url.pathname === '/') return mockWebLogin(url.port, key)
      if (url.pathname === '/api/providers') return Response.json({ providers: [] })
      return Response.json({ command: entry.command })
    }) as typeof fetch,
  })

  try {
    // 1. startupCommand === null falls back to resolveCommand() once; subsequent calls must not restart.
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    await service.start()
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    assert.equal(resolveCalls, 1)
    assert.deepEqual(events, [`spawn:${pathB}`])

    // 2. Switching startupCommand from null to the equivalent resolved path B must not restart.
    currentCommand = pathBEq
    await service.start()
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    assert.deepEqual(events, [`spawn:${pathB}`])

    // 3. Switching to explicit path A restarts onto A; clearing back to null stops A and falls back to B once.
    currentCommand = pathA
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathA })
    currentCommand = null
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    await service.start()
    assert.deepEqual(await service.requestJson('/api/settings'), { command: pathB })
    assert.equal(resolveCalls, 2)
    assert.deepEqual(events, [
      `spawn:${pathB}`,
      `kill:${pathB}`,
      `spawn:${pathA}`,
      `kill:${pathA}`,
      `spawn:${pathB}`,
    ])
  } finally {
    await service.dispose()
  }
})

test('enabling magpieManagement after initial miss syncs command, version, and invalidates caches', async (t) => {
  const pathC = WINDOWS ? 'D:\\Magpie\\c\\magpie.exe' : '/mock/magpie-c'
  let available = false
  let settings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { magpieManagement: false } }
  const listeners = new Set<(next: typeof settings, previous: typeof settings) => void>()
  const starts: Array<string | null> = []
  let usageInvalidations = 0
  let managementInvalidations = 0
  let observedVersion: string | null = null

  t.mock.method(MagpieWebService.prototype, 'start', async function (this: MagpieWebService) {
    starts.push((this as unknown as { startupCommand: () => string | null }).startupCommand())
  })
  t.mock.method(MagpieWebService.prototype, 'requestJson', async () => ({ state: 'latest', current: '0.1.1500' }))
  t.mock.method(MagpieUpdateService.prototype, 'startBackgroundChecks', () => {})

  const fakeWeb = {
    async requestJson() {
      return { state: 'latest', current: '0.1.1500' }
    },
  } as unknown as MagpieWebService
  const usageService = new MagpieUsageService({ webApi: fakeWeb })
  const origUsageInvalidate = usageService.invalidateCache.bind(usageService)
  usageService.invalidateCache = () => { usageInvalidations += 1; origUsageInvalidate() }
  const managementService = new MagpieManagementService({ webApi: fakeWeb })
  const origMgmtInvalidate = managementService.invalidateCache.bind(managementService)
  managementService.invalidateCache = () => { managementInvalidations += 1; origMgmtInvalidate() }

  const rpc = new CodingNsRpcTable()
  const registry = new FeatureRegistry({
    rpc,
    settings: {
      get: () => settings,
      watch: (listener: (next: typeof settings, previous: typeof settings) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  } as never)

  registry.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieUsage: usageService,
    magpieManagement: managementService,
    magpieCommandStore: { read: async () => null, write: async () => undefined },
    magpieDetectionOptions: {
      platform: WINDOWS ? 'win32' : 'linux',
      environment: {},
      pathEntries: () => '',
      resolvePath: async () => available ? pathC : null,
      listDirectory: async () => [],
      isExecutable: async (path) => available && path === pathC,
      runVersion: async (path) => available && path === pathC
        ? { status: 0, stdout: 'magpie 0.1.1500', stderr: '', timedOut: false }
        : null,
    },
  }))

  await registry.start('cliAdapters')
  t.after(() => registry.disable('cliAdapters'))
  assert.deepEqual(starts, [])

  // Magpie becomes installed after startup; toggling the module on must populate command & version and invalidate caches.
  available = true
  const previous = settings
  settings = { ...settings, modules: { magpieManagement: true } }
  for (const listener of listeners) listener(settings, previous)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(starts, [pathC])
  assert.equal(usageInvalidations, 1)
  assert.equal(managementInvalidations, 1)

  const updateStatus = rpc.resolve('magpie/update/status')!
  const result = await updateStatus.handler(updateStatus.action, {}) as { current: string }
  observedVersion = result.current
  assert.equal(observedVersion, '0.1.1500')
})
