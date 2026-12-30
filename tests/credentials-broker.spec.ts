import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
import { delimiter, join } from 'node:path'
import { windowsShellInvocation } from '../src/host/cli-adapters/process-utils.js'
import test from 'node:test'
import type { ChildProcess } from 'node:child_process'
import { CredentialBroker } from '../data/build/dist/host/credentials/broker.js'
import { CredentialService } from '../data/build/dist/host/credentials/service.js'
import { InMemoryCredentialStore } from '../data/build/dist/host/credentials/store.js'

const execFileAsync = promisify(execFile)

async function createBroker(options: {
  readonly now?: () => number
  readonly requestTtlMs?: number
  readonly cleanupIntervalMs?: number
  readonly spawn?: typeof import('node:child_process').spawn
} = {}) {
  const service = new CredentialService({ store: new InMemoryCredentialStore() })
  service.activate()
  await service.save({
    id: 'ssh',
    label: 'SSH',
    fields: {
      username: 'root',
      password: 'secret-value',
    },
  })
  const broker = new CredentialBroker({ service, ...options, cleanupIntervalMs: options.cleanupIntervalMs ?? 60_000 })
  await broker.activate()
  return { service, broker }
}

test('credential request codes and handles are reusable only within their owning session', async (t) => {
  const { service, broker } = await createBroker()
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'session-a', credentialId: 'ssh' })
  const secondIssued = await broker.issue({ sessionId: 'session-a', credentialId: 'ssh' })
  assert.notEqual(secondIssued.requestCode, issued.requestCode)
  const description = broker.describeRequest('session-a', issued.requestCode)
  assert.notEqual(description.handle, '')
  assert.equal(broker.describeRequest('session-a', issued.requestCode).handle, description.handle)
  assert.equal(description.bindings[0]?.env, 'CREDENTIAL_USERNAME')
  assert.doesNotMatch(JSON.stringify(description), /secret-value/u)
  assert.throws(() => broker.describeRequest('session-b', issued.requestCode), /another session/u)
  assert.throws(() => broker.describeHandle('session-b', description.handle), /another session/u)

  const first = await broker.executeRequest({ sessionId: 'session-a', handle: description.handle, argv: [process.execPath, '-e', 'process.stdout.write(process.env.CREDENTIAL_USERNAME)'] })
  const second = await broker.executeRequest({ sessionId: 'session-a', requestCode: issued.requestCode, argv: [process.execPath, '-e', 'process.stdout.write(process.env.CREDENTIAL_USERNAME)'] })
  assert.equal(first.stdout, 'root')
  assert.equal(second.stdout, 'root')
})

test('native credential commands preserve literal argv without shell interpretation', async (t) => {
  const { service, broker } = await createBroker()
  t.after(async () => { await broker.deactivate(); service.deactivate() })
  const issued = await broker.issue({ sessionId: 'literal-argv', credentialId: 'ssh' })
  const args = ['space and & sign', '(parentheses)', '"quoted"', '%PATH%', '$HOME']
  const result = await broker.executeRequest({
    sessionId: 'literal-argv', requestCode: issued.requestCode,
    argv: [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args],
  })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), args)
})

test('Windows broker retains cmd built-ins and launchers in the requested cwd', { skip: process.platform !== 'win32' }, async (t) => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { service, broker } = await createBroker()
  const cwd = await mkdtemp(join(tmpdir(), 'credential batch '))
  t.after(async () => { await broker.deactivate(); service.deactivate(); await rm(cwd, { recursive: true, force: true }) })
  const issued = await broker.issue({ sessionId: 'windows-launchers', credentialId: 'ssh' })
  const exec = (argv: string[]) => broker.executeRequest({ sessionId: 'windows-launchers', requestCode: issued.requestCode, cwd, argv })
  const builtin = await exec(['echo', 'builtin-ok'])
  assert.equal(builtin.exitCode, 0, builtin.stderr)
  assert.equal(builtin.stdout.trim(), 'builtin-ok')
  await writeFile(join(cwd, 'codingns-regression-launcher.cmd'), '@echo off\r\n@echo batch-ok\r\n')
  const batch = await exec(['codingns-regression-launcher'])
  assert.equal(batch.exitCode, 0, batch.stderr)
  assert.equal(batch.stdout.trim(), 'batch-ok')
})

test('SSH askpass is configured from the session binding without putting the secret in argv', async (t) => {
  if (process.platform === 'win32') return t.skip('OpenSSH askpass process replay is Unix-specific')
  const { service, broker } = await createBroker()
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'ssh-askpass', credentialId: 'ssh' })
  const handle = broker.describeRequest('ssh-askpass', issued.requestCode).handle
  const result = await broker.executeRequest({
    sessionId: 'ssh-askpass',
    handle,
    argv: [process.execPath, '-e', [
      'const { spawnSync } = require("node:child_process");',
      'const result = spawnSync(process.env.SSH_ASKPASS, [], { encoding: "utf8", env: process.env });',
      'process.stdout.write(JSON.stringify({ value: result.stdout.trim(), required: process.env.SSH_ASKPASS_REQUIRE, identityAgent: process.env.SSH_AUTH_SOCK }));',
    ].join(' ')],
  })

  const askpassResult = JSON.parse(result.stdout) as { readonly value: string; readonly required: string }
  assert.equal(askpassResult.value, 'secret-value')
  assert.equal(askpassResult.required, 'force')
})

test('codingns-credential describe and exec use the Host broker without exposing values in describe', async (t) => {
  const { service, broker } = await createBroker()
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'session-cli', credentialId: 'ssh' })
  const processEnvironment = broker.processEnvironment('session-cli')
  const env = {
    ...process.env,
    CODINGNS_CREDENTIAL_BROKER_ENDPOINT: processEnvironment.endpoint,
    CODINGNS_CREDENTIAL_BROKER_TOKEN: processEnvironment.token,
    CODINGNS_CREDENTIAL_SESSION: processEnvironment.sessionId,
    PATH: processEnvironment.path,
  }
  const cli = process.platform === 'win32' ? [process.execPath, join(processEnvironment.path.split(delimiter)[0]!, 'codingns-credential.mjs')] : ['codingns-credential']
  const describe = process.platform === 'win32'
    ? windowsShellInvocation(join(processEnvironment.path.split(delimiter)[0]!, 'codingns-credential.cmd'), ['describe', '--code', issued.requestCode])
    : { command: cli[0]!, args: ['describe', '--code', issued.requestCode] }
  const described = await execFileAsync(describe.command, [...describe.args], { env, windowsHide: true, ...(process.platform === 'win32' ? { windowsVerbatimArguments: true } : {}) })
  assert.match(described.stdout, /CREDENTIAL_USERNAME/u)
  assert.doesNotMatch(described.stdout, /secret-value/u)
  const handle = JSON.parse(described.stdout).handle as string
  const executed = await execFileAsync(cli[0]!, [
    ...cli.slice(1), 'exec',
    '--handle',
    handle,
    '--',
    process.execPath,
    '-e',
    'process.stdout.write(`${process.env.CREDENTIAL_USERNAME}:${process.env.CREDENTIAL_PASSWORD}`)',
  ], { env })
  assert.equal(executed.stdout, 'root:secret-value')
})

test('credential broker expires request codes and revokes deleted credentials', async (t) => {
  let now = 10_000
  const { service, broker } = await createBroker({ now: () => now, cleanupIntervalMs: 1_000 })
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'session-a', credentialId: 'ssh' })
  assert.equal(Date.parse(issued.expiresAt), now + 8 * 60 * 60 * 1000)
  const expiredHandle = broker.describeRequest('session-a', issued.requestCode).handle
  now += 8 * 60 * 60 * 1000
  assert.throws(() => broker.describeRequest('session-a', issued.requestCode), /expired/u)
  assert.throws(() => broker.describeHandle('session-a', expiredHandle), /expired/u)
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  assert.throws(() => broker.describeRequest('session-a', issued.requestCode), /invalid/u)
  assert.throws(() => broker.describeHandle('session-a', expiredHandle), /invalid/u)

  now = 20_000
  const next = await broker.issue({ sessionId: 'session-a', credentialId: 'ssh' })
  const handle = broker.describeRequest('session-a', next.requestCode).handle
  await service.delete('ssh')
  await assert.rejects(
    broker.executeRequest({ sessionId: 'session-a', handle, argv: ['node', '-e', ''] }),
    /Credential not found/u,
  )
})

test('credential broker cleans expired child processes', async (t) => {
  let now = 10_000
  let killed = false
  const fakeSpawn = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
      kill: () => boolean
      once: ChildProcess['once']
    }
    child.stdout = Readable.from([])
    child.stderr = Readable.from([])
    child.kill = () => {
      killed = true
      child.emit('close', null, 'SIGTERM')
      return true
    }
    return child as unknown as ChildProcess
  }) as unknown as typeof import('node:child_process').spawn
  const { service, broker } = await createBroker({ now: () => now, requestTtlMs: 1_000, spawn: fakeSpawn })
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'session-a', credentialId: 'ssh' })
  const running = broker.executeRequest({ sessionId: 'session-a', requestCode: issued.requestCode, argv: ['node', '-e', ''] })
  await new Promise((resolve) => setImmediate(resolve))
  now += 1_001
  broker.cleanup()
  await running
  assert.equal(killed, true)
})

test('credential broker ignores abrupt client socket resets and executes single-connection exec requests only once', async (t) => {
  const net = await import('node:net')
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown): void => { uncaught.push(error) }
  process.on('uncaughtException', onUncaught)
  t.after(() => { process.off('uncaughtException', onUncaught) })

  let spawnCount = 0
  let releasePendingChild: (() => void) | undefined
  const fakeSpawn = (() => {
    spawnCount += 1
    const current = spawnCount
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
      kill: () => boolean
      once: ChildProcess['once']
    }
    child.stdout = Readable.from([`run-${current}`])
    child.stderr = Readable.from([])
    child.kill = () => true
    if (current === 1) {
      releasePendingChild = () => child.emit('close', 0, null)
    } else {
      setImmediate(() => child.emit('close', 0, null))
    }
    return child as unknown as ChildProcess
  }) as unknown as typeof import('node:child_process').spawn

  const { service, broker } = await createBroker({ spawn: fakeSpawn })
  t.after(async () => { await broker.deactivate(); service.deactivate() })

  const issued = await broker.issue({ sessionId: 'session-socket', credentialId: 'ssh' })
  const env = broker.processEnvironment('session-socket')
  const connectToBroker = () => (
    env.endpoint.startsWith('unix:')
      ? net.createConnection(env.endpoint.slice('unix:'.length))
      : net.createConnection({
          host: env.endpoint.slice('tcp://'.length).split(':')[0]!,
          port: Number(env.endpoint.slice('tcp://'.length).split(':').at(-1)),
        })
  )

  const execPayload = JSON.stringify({
    action: 'exec',
    token: env.token,
    code: issued.requestCode,
    argv: [process.execPath, '-e', 'process.stdout.write("ok")'],
  })

  // 1. 客户端发送请求后在响应写回前异常 reset 断开，服务端不得抛出未捕获 error。
  const resetClient = connectToBroker()
  resetClient.on('error', () => undefined)
  await new Promise<void>((resolve, reject) => {
    resetClient.once('connect', () => resolve())
    resetClient.once('error', reject)
  })
  resetClient.write(`${execPayload}\n`)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(spawnCount, 1)
  if (!env.endpoint.startsWith('unix:') && typeof resetClient.resetAndDestroy === 'function') resetClient.resetAndDestroy()
  else resetClient.destroy()
  await new Promise((resolve) => setTimeout(resolve, 30))
  releasePendingChild?.()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(uncaught.length, 0)

  // 2. 单连接分包写入并在首行后追加尾随字节与第二条请求时，exec 只执行一次。
  const splitPoint = Math.floor(execPayload.length / 2)
  const chunkedClient = connectToBroker()
  chunkedClient.setEncoding('utf8')
  chunkedClient.on('error', () => undefined)
  const responsePromise = new Promise<string>((resolve) => {
    let data = ''
    chunkedClient.on('data', (chunk) => { data += String(chunk) })
    chunkedClient.once('end', () => resolve(data))
    chunkedClient.once('close', () => resolve(data))
  })
  await new Promise<void>((resolve, reject) => {
    chunkedClient.once('connect', () => resolve())
    chunkedClient.once('error', reject)
  })
  chunkedClient.write(execPayload.slice(0, splitPoint))
  await new Promise((resolve) => setTimeout(resolve, 15))
  chunkedClient.write(`${execPayload.slice(splitPoint)}\n`)
  await new Promise((resolve) => setTimeout(resolve, 15))
  chunkedClient.write(`${execPayload}\nextra-trailing-bytes\n`)
  chunkedClient.end()

  const rawResponse = await responsePromise
  const lines = rawResponse.trim().split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  const parsed = JSON.parse(lines[0]!) as { ok: boolean; value?: { stdout?: string; exitCode?: number } }
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value?.stdout, 'run-2')
  assert.equal(spawnCount, 2, '单连接追加尾随字节不得触发第二次 exec')
  assert.equal(uncaught.length, 0)
})
