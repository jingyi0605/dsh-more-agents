import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { commandEnvironment, resolveCommandPath, terminateChildProcess, WINDOWS, windowsShellInvocation } from './process-utils.js'

const WEB_KEY_PATTERN = /^[A-Za-z0-9._~-]{16,256}$/u
/** `magpie web` announces its page on stdout at every start, an in-place update restart included. */
const WEB_LINK_PATTERN = /\bmagpie web on http:\/\/127\.0\.0\.1:(\d+)(?:\/|\s)/gu
/** Codes a loopback connection fails with when the page's listener moved or went away. */
const CONNECTION_FAILURE_CODE = /^(?:ECONNREFUSED|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET)$/u
/** The subset that never reached the page, so a mutation may be sent again as well. */
const CONNECT_FAILURE_CODE = /^(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)$/u
const PORT_ANNOUNCEMENT_WAITS_MS = [100, 200, 400] as const
const START_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 8_000
const AUTH_COOKIE_TTL_MS = 5 * 60_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_ASSET_BYTES = 512 * 1024
const MAGPIE_ASSET_PATH_PATTERN = /^\/(?:icons|api\/icons)\/[A-Za-z0-9._~%~-]{1,320}$/u
const MAGPIE_IMAGE_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp', 'image/x-icon'])

export interface MagpieWebRequestOptions {
  readonly method?: 'GET' | 'POST'
  readonly body?: unknown
  readonly signal?: AbortSignal
}

export interface MagpieWebServiceOptions {
  readonly fetch?: typeof fetch
  readonly resolveCommand?: () => Promise<string | null>
  /** 安装探测已经解析出的入口；设置后优先于 PATH 查找，避免两套解析结果不一致。 */
  readonly startupCommand?: () => string | null
  readonly spawn?: typeof spawn
  readonly webKey?: string
  readonly environment?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly startupTimeoutMs?: number
}

interface MagpieWebAuth {
  readonly cookie: Promise<string>
  expiresAt: number
}

interface MagpieWebPage {
  readonly url: URL
  auth: MagpieWebAuth | null
}

/** Read the injected command path, treating blank values as unset. */
export function configuredMagpieCommand(getter: (() => string | null) | null): string | null {
  const raw = getter?.() ?? null
  if (raw === null) return null
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

/** Normalize a Magpie executable path so Windows casing/separators compare equal. */
export function normalizeMagpieCommandKey(command: string | null, isWindows = WINDOWS): string | null {
  if (command === null) return null
  const trimmed = command.trim()
  if (trimmed === '') return null
  return isWindows ? win32.normalize(trimmed).toLowerCase() : posix.normalize(trimmed)
}

type MagpieCommandSource = 'configured' | 'resolved' | null

/** Owns only the `magpie web` child started by this Host and its authenticated API session. */
export class MagpieWebService {
  private readonly requestFetch: typeof fetch
  private readonly resolveCommand: NonNullable<MagpieWebServiceOptions['resolveCommand']>
  private readonly startupCommand: (() => string | null) | null
  private readonly spawnProcess: NonNullable<MagpieWebServiceOptions['spawn']>
  private readonly environment: NodeJS.ProcessEnv
  private readonly cwd: string
  private readonly startupTimeoutMs: number
  private readonly key: string
  private readonly stoppingChildren = new WeakMap<ChildProcess, Promise<void>>()
  private pendingStop: Promise<void> | null = null
  private child: ChildProcess | null = null
  private page: MagpieWebPage | null = null
  private startup: Promise<void> | null = null
  private activeCommandKey: string | null = null
  private activeCommandSource: MagpieCommandSource = null
  private startingCommandKey: string | null = null
  private startingCommandSource: MagpieCommandSource = null
  private stopped = false
  private disposed = false
  private lifecycle = 0

  constructor(options: MagpieWebServiceOptions = {}) {
    this.requestFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.resolveCommand = options.resolveCommand ?? (() => resolveCommandPath('magpie'))
    this.startupCommand = options.startupCommand ?? null
    this.spawnProcess = options.spawn ?? spawn
    this.environment = options.environment ?? process.env
    this.cwd = options.cwd ?? process.cwd()
    this.startupTimeoutMs = options.startupTimeoutMs ?? START_TIMEOUT_MS
    const configuredKey = options.webKey ?? this.environment.MAGPIE_WEB_KEY ?? ''
    this.key = WEB_KEY_PATTERN.test(configuredKey) ? configuredKey : randomBytes(32).toString('base64url')
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error('Magpie Web service has been disposed')
    this.stopped = false
    if (this.startupCommand !== null) {
      const desiredCommand = configuredMagpieCommand(this.startupCommand)
      const desiredKey = normalizeMagpieCommandKey(desiredCommand)
      if (desiredKey !== null) {
        if (this.startup !== null) {
          if (this.startingCommandKey === desiredKey) return this.startup
          if (this.startingCommandSource === 'resolved' && this.activeCommandKey === desiredKey) return this.startup
          return this.restart(desiredCommand)
        }
        if (this.page !== null) {
          if (this.activeCommandKey === desiredKey) return
          return this.restart(desiredCommand)
        }
        return this.launch(this.child ?? undefined, undefined, desiredCommand)
      }
      // startupCommand() returned null: reuse if already starting/running from resolveCommand(),
      // restart only when previously launched from an explicit configured command.
      if (this.startup !== null) {
        if (this.startingCommandSource === 'resolved') return this.startup
        return this.restart(null)
      }
      if (this.page !== null) {
        if (this.activeCommandSource === 'resolved') return
        return this.restart(null)
      }
      return this.launch(this.child ?? undefined, undefined, null)
    }
    if (this.startup !== null) return this.startup
    if (this.page !== null) return
    return this.launch(this.child ?? undefined)
  }

  private restart(desiredCommand: string | null): Promise<void> {
    this.lifecycle += 1
    const previousChild = this.child
    const previousStartup = this.startup ?? undefined
    this.child = null
    this.page = null
    this.activeCommandKey = null
    this.activeCommandSource = null
    return this.launch(previousChild ?? undefined, previousStartup, desiredCommand)
  }

  private async launch(
    previousChild?: ChildProcess,
    previousStartup?: Promise<void>,
    requestedCommand?: string | null,
  ): Promise<void> {
    const lifecycle = this.lifecycle
    const initialCommand = requestedCommand === undefined
      ? configuredMagpieCommand(this.startupCommand)
      : requestedCommand
    const startingCommandKey = normalizeMagpieCommandKey(initialCommand)
    const startingCommandSource: Exclude<MagpieCommandSource, null> = startingCommandKey === null ? 'resolved' : 'configured'
    this.startingCommandKey = startingCommandKey
    this.startingCommandSource = startingCommandSource
    let starting: Promise<void> | null = null
    const run = (async () => {
      try {
        if (previousChild !== undefined) await this.stopChild(previousChild)
        const pendingStop = this.pendingStop
        if (pendingStop !== null) await pendingStop.catch(() => undefined)
        if (previousStartup !== undefined) await previousStartup.catch(() => undefined)
        if (this.stopped || this.disposed || lifecycle !== this.lifecycle) {
          throw new Error('Magpie Web startup was cancelled')
        }
        await this.startMagpieWeb(lifecycle, initialCommand)
      } finally {
        if (starting !== null && this.startup === starting) {
          this.startup = null
          this.startingCommandKey = null
          this.startingCommandSource = null
        }
      }
    })()
    starting = run
    this.startup = run
    return run
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.lifecycle += 1
    const child = this.child
    const startup = this.startup
    this.child = null
    this.page = null
    this.activeCommandKey = null
    this.activeCommandSource = null
    if (child !== null) await this.stopChild(child)
    await startup?.catch(() => undefined)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
  }

  async requestJson(path: string, options: MagpieWebRequestOptions = {}): Promise<unknown> {
    assertApiPath(path)
    return this.withStalePageRecovery(page => this.fetchJson(page, path, options, false), options)
  }

  /** Fixed wrappers may accept Magpie's 204 response when an operation hands over to a restart. */
  async requestJsonOrNoContent(path: string, options: MagpieWebRequestOptions = {}): Promise<unknown | null> {
    assertApiPath(path)
    return this.withStalePageRecovery(page => this.fetchJson(page, path, options, true), options)
  }

  /** Fetch a Magpie-owned image through the authenticated Web session. */
  async requestAssetDataUrl(path: string, options: Pick<MagpieWebRequestOptions, 'signal'> = {}): Promise<string | null> {
    let decodedPath: string
    try { decodedPath = decodeURIComponent(path) } catch { throw new TypeError('Invalid Magpie Web asset route') }
    if (!MAGPIE_ASSET_PATH_PATTERN.test(path) || path.includes('..') || decodedPath.includes('..') || decodedPath.includes('\\')) {
      throw new TypeError('Invalid Magpie Web asset route')
    }
    return this.withStalePageRecovery(page => this.fetchAssetDataUrl(page, path, options), options)
  }

  private async withStalePageRecovery<T>(
    request: (page: MagpieWebPage) => Promise<T>,
    options: MagpieWebRequestOptions,
  ): Promise<T> {
    const { signal } = options
    signal?.throwIfAborted()
    await this.start()
    signal?.throwIfAborted()
    const lifecycle = this.lifecycle
    const page = this.page
    if (page === null || this.stopped || this.disposed) throw new Error('Magpie Web is not running')
    try {
      return await request(page)
    } catch (error) {
      if (!isConnectionFailure(error, options.method === 'POST')) throw error
      const recovered = await this.recoverPage(page, lifecycle, signal)
      if (recovered === null) throw error
      return request(recovered)
    }
  }

  private async recoverPage(failedPage: MagpieWebPage, lifecycle: number, signal: AbortSignal | undefined): Promise<MagpieWebPage | null> {
    for (const wait of PORT_ANNOUNCEMENT_WAITS_MS) {
      if (lifecycle !== this.lifecycle || this.page !== failedPage) break
      signal?.throwIfAborted()
      const pause = delay(wait)
      await (signal === undefined ? pause : awaitWithSignal(pause, signal))
    }
    signal?.throwIfAborted()
    if (lifecycle !== this.lifecycle) return null
    let replaceChild = false
    if (this.page === failedPage) {
      const probeOptions = signal === undefined ? {} : { signal }
      const unreachable = await this.fetchJson(failedPage, '/api/providers', probeOptions, false)
        .then(() => false, error => isConnectionFailure(error, true))
      signal?.throwIfAborted()
      if (lifecycle !== this.lifecycle) return null
      if (this.page === failedPage) {
        if (!unreachable) return null
        replaceChild = true
      }
    }
    const startup = this.startup ?? (replaceChild || this.page === null ? this.launch(this.child ?? undefined) : null)
    if (startup !== null) await (signal === undefined ? startup : awaitWithSignal(startup, signal))
    signal?.throwIfAborted()
    return lifecycle === this.lifecycle ? this.page : null
  }

  private async startMagpieWeb(lifecycle: number, initialCommand: string | null = null): Promise<void> {
    // 探测结果可能来自用户手动指定的入口，或 Windows 上只有 `.cmd` 的 npm 全局安装。
    const explicitCommand = initialCommand ?? configuredMagpieCommand(this.startupCommand)
    const commandSource: Exclude<MagpieCommandSource, null> = explicitCommand !== null ? 'configured' : 'resolved'
    const command = explicitCommand ?? await this.resolveCommand()
    if (command === null) throw new Error('Magpie CLI is unavailable')
    if (this.stopped || this.disposed || lifecycle !== this.lifecycle) throw new Error('Magpie Web startup was cancelled')
    const commandKey = normalizeMagpieCommandKey(command)
    const invocation = WINDOWS && /\.(?:cmd|bat)$/iu.test(command)
      ? windowsShellInvocation(command, ['web', '--addr', '127.0.0.1:0', '--no-open'])
      : { command, args: ['web', '--addr', '127.0.0.1:0', '--no-open'] }
    const child = this.spawnProcess(invocation.command, [...invocation.args], {
      cwd: this.cwd,
      env: {
        ...commandEnvironment(command, this.environment),
        MAGPIE_WEB_KEY: this.key,
        MAGPIE_WEB_URL: '',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
      detached: !WINDOWS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      ...(WINDOWS && /\.(?:cmd|bat)$/iu.test(command) ? { windowsVerbatimArguments: true } : {}),
    })
    this.child = child
    this.activeCommandKey = commandKey
    this.activeCommandSource = commandSource

    const deadline = Date.now() + this.startupTimeoutMs
    let startupOutput = ''
    let ready = false
    const readStartupOutput = (chunk: Buffer | string): void => {
      if (this.child !== child) return
      startupOutput = `${startupOutput}${chunk.toString()}`.slice(-8_192)
      const matches = [...startupOutput.matchAll(WEB_LINK_PATTERN)]
      const last = matches.at(-1)
      if (last === undefined) return
      startupOutput = startupOutput.slice(last.index + last[0].length)
      const port = Number(last[1])
      if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) return
      this.page = { url: new URL(`http://127.0.0.1:${port}`), auth: null }
    }
    const onChildEnd = (): void => {
      child.stdout?.off('data', readStartupOutput)
      if (this.child === child) {
        this.child = null
        this.page = null
        this.activeCommandKey = null
        this.activeCommandSource = null
      }
    }
    child.once('error', onChildEnd)
    child.once('exit', onChildEnd)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', readStartupOutput)
    try {
      while (Date.now() < deadline) {
        if (this.stopped || this.disposed || lifecycle !== this.lifecycle || this.child !== child || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('Magpie Web stopped before it became ready')
        }
        const page = this.page
        if (page === null) {
          await delay(50)
          continue
        }
        try {
          const value = await this.fetchJson(page, '/api/providers', {}, false)
          if (this.page === page && !this.stopped && !this.disposed && lifecycle === this.lifecycle && isRecord(value) && Array.isArray(value.providers)) {
            ready = true
            return
          }
        } catch {
          if (this.stopped || this.disposed || lifecycle !== this.lifecycle || this.child !== child) {
            throw new Error('Magpie Web stopped before it became ready')
          }
        }
        await delay(200)
      }
      throw new Error('Magpie Web did not become ready before the startup timeout')
    } finally {
      if (!ready) {
        child.stdout?.off('data', readStartupOutput)
        await this.stopChild(child)
      }
    }
  }

  private async fetchJson(page: MagpieWebPage, path: string, options: MagpieWebRequestOptions, allowNoContent: boolean): Promise<unknown | null> {
    const response = await this.fetchAuthenticated(page, path, 'application/json', options)
    if (!response.ok) {
      await discard(response)
      throw new Error(`Magpie Web API returned HTTP ${response.status}`)
    }
    if (allowNoContent && response.status === 204) {
      await discard(response)
      return null
    }
    const value = await readBoundedJson(response)
    if (value === null) throw new Error('Magpie Web API returned an invalid or oversized response')
    return value
  }

  private async fetchAssetDataUrl(page: MagpieWebPage, path: string, options: Pick<MagpieWebRequestOptions, 'signal'>): Promise<string | null> {
    const response = await this.fetchAuthenticated(page, path, 'image/*', options)
    if (!response.ok) {
      await discard(response)
      return null
    }
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLocaleLowerCase() ?? ''
    if (!MAGPIE_IMAGE_TYPES.has(contentType)) {
      await discard(response)
      return null
    }
    const bytes = await readBoundedBytes(response, MAX_ASSET_BYTES)
    return bytes === null ? null : `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`
  }

  private async fetchAuthenticated(page: MagpieWebPage, path: string, accept: string, options: MagpieWebRequestOptions): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    signal.throwIfAborted()
    const auth = this.getAuth(page)
    const cookie = await awaitWithSignal(auth.cookie, signal)
    const response = await this.requestFetch(new URL(path, page.url), {
      method: options.method ?? 'GET', redirect: 'error', cache: 'no-store', signal,
      headers: {
        accept,
        cookie,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
    if ((response.status === 401 || response.status === 403) && page.auth === auth) page.auth = null
    return response
  }

  private getAuth(page: MagpieWebPage): MagpieWebAuth {
    if (page.auth !== null && Date.now() < page.auth.expiresAt) return page.auth
    const auth = { cookie: this.loadAuthCookie(page.url), expiresAt: Infinity }
    page.auth = auth
    void auth.cookie.then(
      () => { auth.expiresAt = Date.now() + AUTH_COOKIE_TTL_MS },
      () => { if (page.auth === auth) page.auth = null },
    )
    return auth
  }

  private async loadAuthCookie(baseUrl: URL): Promise<string> {
    const loginUrl = new URL('/', baseUrl)
    loginUrl.searchParams.set('k', this.key)
    const login = await this.requestFetch(loginUrl, {
      method: 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { accept: 'text/html' },
    })
    const location = login.headers.get('location')
    const cookie = readPortCookie(login.headers, baseUrl, this.key)
    await discard(login)
    if (login.status !== 303 || location === null || cookie === null) throw new Error('Magpie Web authentication failed')
    const redirected = new URL(location, baseUrl)
    if (redirected.origin !== baseUrl.origin || redirected.pathname !== '/' || redirected.search !== '' || redirected.hash !== '') {
      throw new Error('Magpie Web returned an unexpected authentication redirect')
    }
    return cookie
  }

  private stopChild(child: ChildProcess): Promise<void> {
    if (this.child === child) {
      this.child = null
      this.page = null
      this.activeCommandKey = null
      this.activeCommandSource = null
    }
    const existing = this.stoppingChildren.get(child)
    if (existing !== undefined) return existing
    const stopping = this.terminateChild(child).finally(() => {
      if (this.pendingStop === stopping) this.pendingStop = null
    })
    this.stoppingChildren.set(child, stopping)
    this.pendingStop = stopping
    return stopping
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (!WINDOWS && typeof child.pid === 'number') {
      try { process.kill(-child.pid, 'SIGTERM') } catch { terminateChildProcess(child) }
    } else terminateChildProcess(child)
    await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(2_000)])
    if (child.exitCode === null && child.signalCode === null) {
      if (!WINDOWS && typeof child.pid === 'number') {
        try { process.kill(-child.pid, 'SIGKILL') } catch { terminateChildProcess(child, 'SIGKILL') }
      } else terminateChildProcess(child, 'SIGKILL')
    }
  }
}

function readPortCookie(headers: Headers, baseUrl: URL, key: string): string | null {
  const extended = headers as Headers & { getSetCookie?: () => string[] }
  const values = extended.getSetCookie?.() ?? [headers.get('set-cookie') ?? '']
  const expected = `magpie_web_${baseUrl.port || (baseUrl.protocol === 'https:' ? '443' : '80')}`
  for (const value of values) {
    const pair = value.split(';', 1)[0] ?? ''
    const separator = pair.indexOf('=')
    if (separator > 0 && pair.slice(0, separator) === expected && pair.slice(separator + 1) === key) return pair
  }
  return null
}

async function readBoundedJson(response: Response): Promise<unknown | null> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) { await discard(response); return null }
  const reader = response.body?.getReader()
  if (reader === undefined) return null
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); return null }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  try {
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch { return null }
}

async function readBoundedBytes(response: Response, maximum: number): Promise<Uint8Array | null> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > maximum) { await discard(response); return null }
  const reader = response.body?.getReader()
  if (reader === undefined) return null
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximum) { await reader.cancel(); return null }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

async function discard(response: Response): Promise<void> { await response.body?.cancel().catch(() => undefined) }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }

function assertApiPath(path: string): void {
  if (!/^\/api\/[A-Za-z0-9_./?=&%-]{1,600}$/u.test(path) || path.includes('..')) {
    throw new TypeError('Invalid Magpie Web API route')
  }
}

/**
 * A loopback connection that never reached the page: the listener moved or went away.
 * A mutation is only retried when the connection was refused, since a reset or a timeout
 * may have happened after Magpie applied it.
 */
function isConnectionFailure(error: unknown, mutation: boolean): boolean {
  if (!(error instanceof TypeError)) return false
  const code = (error as { cause?: { code?: unknown } }).cause?.code
  if (typeof code === 'string') return (mutation ? CONNECT_FAILURE_CODE : CONNECTION_FAILURE_CODE).test(code)
  return !mutation && /\bfetch failed\b/u.test(error.message)
}

function awaitWithSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'))
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'))
    signal.addEventListener('abort', abort, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
