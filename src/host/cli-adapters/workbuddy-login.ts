import type { WorkBuddyLoginMethodId, WorkBuddyLoginState, WorkBuddyLoginStatus } from '../../shared/contracts/workbuddy-login.js'
import { isWorkBuddyLoginMethodId, sanitizeWorkBuddyAuthUrl } from '../../shared/contracts/workbuddy-login.js'
import type { JsonRpcProcess } from './json-rpc-process.js'
import {
  WORKBUDDY_LOGIN_RESTART_WAIT_MS,
  WORKBUDDY_LOGIN_SUCCEEDED_RETENTION_MS,
  WORKBUDDY_LOGIN_TIMEOUT_MS,
  extractWorkBuddyAuthMethods,
  extractWorkBuddyAuthUrl,
  fallbackWorkBuddyAuthMethods,
  openSystemBrowserUrl,
  sanitizeWorkBuddyLoginError,
} from './workbuddy-auth.js'

const MAX_RETAINED_STATES = 100

export interface WorkBuddyLoginCoordinatorOptions {
  readonly openBrowser?: (url: string) => Promise<boolean>
  readonly shouldOpenBrowser?: (sessionId: string) => boolean
  readonly loginTimeoutMs?: number
  readonly succeededRetentionMs?: number
  readonly restartWaitMs?: number
  readonly onStateChange?: (state: WorkBuddyLoginState) => void
  readonly now?: () => number
}

export interface WorkBuddyLoginProcessHandle {
  readonly rpc: JsonRpcProcess
  readonly initializeResult: unknown
}

export interface WorkBuddyEnsureAuthenticatedInput {
  readonly sessionId: string
  readonly rpc: JsonRpcProcess
  readonly defaultMethodId: WorkBuddyLoginMethodId
  readonly availableMethods: readonly WorkBuddyLoginMethodId[]
  readonly signal?: AbortSignal | undefined
  readonly allowBrowserOpen?: boolean
  readonly spawnLoginProcess: (signal: AbortSignal) => Promise<WorkBuddyLoginProcessHandle>
}

export interface WorkBuddyLoginOutcome {
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  /** 非空时表示该 ACP 进程已完成 authenticate，可由 owning 回合直接复用。 */
  readonly rpc?: JsonRpcProcess
  readonly adoptedByOwner: boolean
  readonly error?: string
}

export interface WorkBuddyRestartLoginInput {
  readonly sessionId: string
  readonly methodId?: WorkBuddyLoginMethodId
  readonly allowBrowserOpen?: boolean
  readonly defaultMethodId: WorkBuddyLoginMethodId
  readonly signal?: AbortSignal | undefined
  readonly spawnLoginProcess: (signal: AbortSignal) => Promise<WorkBuddyLoginProcessHandle>
}

interface ActiveLoginFlight {
  readonly id: number
  methodId: WorkBuddyLoginMethodId
  availableMethods: readonly WorkBuddyLoginMethodId[]
  status: WorkBuddyLoginStatus
  authUrl: string | null
  browserAutoOpened: boolean
  startedAt: string
  updatedAt: string
  error?: string
  readonly waiters: Set<string>
  readonly observers: Set<string>
  standalone: boolean
  readonly ownerSessionId: string | null
  rpc: JsonRpcProcess | null
  rpcAdopted: boolean
  attemptAbort: AbortController | null
  timer: ReturnType<typeof setTimeout> | null
  removeNotificationListener: (() => void) | null
  attemptSeq: number
  settled: boolean
  readonly completion: Promise<WorkBuddyLoginOutcome>
  resolveCompletion: (outcome: WorkBuddyLoginOutcome) => void
  readonly readyWaiters: Set<() => void>
}

interface RetainedEntry {
  readonly state: WorkBuddyLoginState
  timer?: ReturnType<typeof setTimeout>
}

/**
 * WorkBuddy 会话未登录自动网页登录状态机。
 *
 * - 单飞复用：同一 Host 上同时命中未登录的多个会话共享同一个 `authenticate` 流程。
 * - 独立取消：某个会话 `input.signal` abort 只移除它自己的等待；全部等待者离开或
 *   用户显式调用 `cancel` 时才中止登录进程。
 * - 切换/重试：`restart` 替换当前登录尝试并快速返回新 `authUrl`（或终态），等待中的
 *   回合无缝跟随新尝试并在成功后继续执行。
 * - 严格脱敏：所有暴露给 Client 的状态均不含 token / cookie / 密钥。
 */
export class WorkBuddyLoginCoordinator {
  private readonly openBrowser: (url: string) => Promise<boolean>
  private readonly shouldOpenBrowser: (sessionId: string) => boolean
  private readonly loginTimeoutMs: number
  private readonly succeededRetentionMs: number
  private readonly restartWaitMs: number
  private readonly onStateChange: ((state: WorkBuddyLoginState) => void) | undefined
  private readonly now: () => number
  private nextFlightId = 1
  private activeFlight: ActiveLoginFlight | null = null
  private readonly retained = new Map<string, RetainedEntry>()
  private disposed = false

  constructor(options: WorkBuddyLoginCoordinatorOptions = {}) {
    this.openBrowser = options.openBrowser ?? ((url) => openSystemBrowserUrl(url))
    this.shouldOpenBrowser = options.shouldOpenBrowser ?? (() => true)
    this.loginTimeoutMs = options.loginTimeoutMs ?? WORKBUDDY_LOGIN_TIMEOUT_MS
    this.succeededRetentionMs = options.succeededRetentionMs ?? WORKBUDDY_LOGIN_SUCCEEDED_RETENTION_MS
    this.restartWaitMs = options.restartWaitMs ?? WORKBUDDY_LOGIN_RESTART_WAIT_MS
    this.onStateChange = options.onStateChange
    this.now = options.now ?? (() => Date.now())
  }

  hasActiveFlight(): boolean {
    return this.activeFlight !== null && !this.activeFlight.settled
  }

  ownsRpc(rpc: JsonRpcProcess): boolean {
    return this.activeFlight !== null && !this.activeFlight.settled && this.activeFlight.rpc === rpc
  }

  getState(sessionId: string): WorkBuddyLoginState | null {
    const flight = this.activeFlight
    if (flight !== null && !flight.settled && (flight.observers.has(sessionId) || flight.waiters.has(sessionId))) {
      return this.snapshot(flight, sessionId)
    }
    return this.retained.get(sessionId)?.state ?? null
  }

  async ensureAuthenticated(input: WorkBuddyEnsureAuthenticatedInput): Promise<WorkBuddyLoginOutcome> {
    if (this.disposed) return { status: 'cancelled', adoptedByOwner: false }
    if (input.signal?.aborted) return { status: 'cancelled', adoptedByOwner: false }

    const existing = this.activeFlight
    if (existing !== null && !existing.settled) {
      return this.joinFlight(existing, input.sessionId, input.signal)
    }

    this.clearRetained(input.sessionId)
    const allowBrowserOpen = input.allowBrowserOpen ?? this.shouldOpenBrowser(input.sessionId)
    const availableMethods = fallbackWorkBuddyAuthMethods(input.availableMethods)
    const methodId = availableMethods.includes(input.defaultMethodId) ? input.defaultMethodId : availableMethods[0]!
    const flight = this.createFlight({
      methodId,
      availableMethods,
      ownerSessionId: input.sessionId,
      waiters: [input.sessionId],
      observers: [input.sessionId],
      standalone: false,
      rpc: input.rpc,
    })
    this.activeFlight = flight
    this.startAttempt(flight, methodId, input.rpc, availableMethods, allowBrowserOpen)
    return this.joinFlight(flight, input.sessionId, input.signal)
  }

  cancel(sessionId: string): WorkBuddyLoginState | null {
    const flight = this.activeFlight
    if (flight !== null && !flight.settled && (flight.observers.has(sessionId) || flight.waiters.has(sessionId))) {
      this.settleFlight(flight, 'cancelled')
      return this.retained.get(sessionId)?.state ?? this.snapshot(flight, sessionId)
    }
    return this.retained.get(sessionId)?.state ?? null
  }

  async restart(input: WorkBuddyRestartLoginInput): Promise<WorkBuddyLoginState | null> {
    if (this.disposed) return null
    if (input.methodId !== undefined && !isWorkBuddyLoginMethodId(input.methodId)) {
      throw new TypeError(`不支持的 WorkBuddy 登录方式: ${String(input.methodId)}`)
    }
    this.clearRetained(input.sessionId)
    const allowBrowserOpen = input.allowBrowserOpen ?? this.shouldOpenBrowser(input.sessionId)

    let flight = this.activeFlight !== null && !this.activeFlight.settled ? this.activeFlight : null
    if (flight === null) {
      const initialMethod = input.methodId ?? input.defaultMethodId
      flight = this.createFlight({
        methodId: initialMethod,
        availableMethods: fallbackWorkBuddyAuthMethods([]),
        ownerSessionId: null,
        waiters: [],
        observers: [input.sessionId],
        standalone: true,
        rpc: null,
      })
      this.activeFlight = flight
    } else {
      flight.observers.add(input.sessionId)
    }

    const seq = this.resetCurrentAttempt(flight)
    const targetMethod = input.methodId ?? flight.methodId
    flight.methodId = targetMethod
    flight.status = 'starting'
    flight.authUrl = null
    flight.browserAutoOpened = false
    delete flight.error
    flight.startedAt = this.isoNow()
    flight.updatedAt = flight.startedAt
    this.emitState(flight)

    const spawnController = new AbortController()
    flight.attemptAbort = spawnController
    const onCallerAbort = (): void => spawnController.abort()
    if (input.signal?.aborted) spawnController.abort()
    else input.signal?.addEventListener('abort', onCallerAbort, { once: true })

    let handle: WorkBuddyLoginProcessHandle
    try {
      handle = await input.spawnLoginProcess(spawnController.signal)
    } catch (error) {
      input.signal?.removeEventListener('abort', onCallerAbort)
      if (flight.settled || flight.attemptSeq !== seq) {
        return this.getState(input.sessionId)
      }
      const message = sanitizeWorkBuddyLoginError(error, 'WorkBuddy 登录进程启动失败')
      this.settleFlight(flight, spawnController.signal.aborted ? 'cancelled' : 'failed', message)
      return this.getState(input.sessionId)
    }
    input.signal?.removeEventListener('abort', onCallerAbort)

    if (flight.settled || flight.attemptSeq !== seq || this.disposed) {
      handle.rpc.dispose()
      return this.getState(input.sessionId)
    }

    const detectedMethods = fallbackWorkBuddyAuthMethods(extractWorkBuddyAuthMethods(handle.initializeResult))
    const resolvedMethod = input.methodId !== undefined && detectedMethods.includes(input.methodId)
      ? input.methodId
      : detectedMethods.includes(targetMethod)
        ? targetMethod
        : detectedMethods[0]!
    this.startAttempt(flight, resolvedMethod, handle.rpc, detectedMethods, allowBrowserOpen, seq)

    await this.waitForReadyOrTerminal(flight, seq, input.signal)
    return this.getState(input.sessionId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const flight = this.activeFlight
    this.activeFlight = null
    if (flight !== null && !flight.settled) {
      this.settleFlight(flight, 'cancelled')
    }
    for (const entry of this.retained.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
    }
    this.retained.clear()
  }

  private createFlight(init: {
    readonly methodId: WorkBuddyLoginMethodId
    readonly availableMethods: readonly WorkBuddyLoginMethodId[]
    readonly ownerSessionId: string | null
    readonly waiters: readonly string[]
    readonly observers: readonly string[]
    readonly standalone: boolean
    readonly rpc: JsonRpcProcess | null
  }): ActiveLoginFlight {
    let resolveCompletion!: (outcome: WorkBuddyLoginOutcome) => void
    const completion = new Promise<WorkBuddyLoginOutcome>((resolve) => {
      resolveCompletion = resolve
    })
    const now = this.isoNow()
    return {
      id: this.nextFlightId++,
      methodId: init.methodId,
      availableMethods: init.availableMethods,
      status: 'starting',
      authUrl: null,
      browserAutoOpened: false,
      startedAt: now,
      updatedAt: now,
      waiters: new Set(init.waiters),
      observers: new Set(init.observers),
      standalone: init.standalone,
      ownerSessionId: init.ownerSessionId,
      rpc: init.rpc,
      rpcAdopted: false,
      attemptAbort: null,
      timer: null,
      removeNotificationListener: null,
      attemptSeq: 0,
      settled: false,
      completion,
      resolveCompletion,
      readyWaiters: new Set(),
    }
  }

  private joinFlight(
    flight: ActiveLoginFlight,
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<WorkBuddyLoginOutcome> {
    flight.waiters.add(sessionId)
    flight.observers.add(sessionId)
    return new Promise<WorkBuddyLoginOutcome>((resolve) => {
      let done = false
      const finish = (outcome: WorkBuddyLoginOutcome): void => {
        if (done) return
        done = true
        signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => {
        flight.waiters.delete(sessionId)
        if (flight.settled && flight.ownerSessionId === sessionId && flight.rpc !== null && !flight.rpcAdopted) {
          flight.rpcAdopted = true
          flight.rpc.dispose()
          flight.rpc = null
        }
        if (!flight.settled) {
          this.saveRetained(sessionId, {
            ...this.snapshot(flight, sessionId),
            status: 'cancelled',
            updatedAt: this.isoNow(),
          }, false)
          if (flight.waiters.size === 0 && !flight.standalone) {
            this.settleFlight(flight, 'cancelled')
          }
        }
        finish({ status: 'cancelled', adoptedByOwner: false })
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void flight.completion.then((outcome) => {
        if (outcome.status === 'succeeded' && flight.ownerSessionId === sessionId && flight.rpc !== null && !flight.rpcAdopted) {
          flight.rpcAdopted = true
          finish({ status: 'succeeded', rpc: flight.rpc, adoptedByOwner: true })
          return
        }
        finish({
          status: outcome.status,
          adoptedByOwner: false,
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        })
      })
    })
  }

  private resetCurrentAttempt(flight: ActiveLoginFlight): number {
    flight.attemptSeq += 1
    if (flight.timer !== null) {
      clearTimeout(flight.timer)
      flight.timer = null
    }
    if (flight.removeNotificationListener !== null) {
      flight.removeNotificationListener()
      flight.removeNotificationListener = null
    }
    if (flight.attemptAbort !== null) {
      flight.attemptAbort.abort()
      flight.attemptAbort = null
    }
    const previousRpc = flight.rpc
    flight.rpc = null
    if (previousRpc !== null && !flight.rpcAdopted) {
      previousRpc.dispose()
    }
    return flight.attemptSeq
  }

  private startAttempt(
    flight: ActiveLoginFlight,
    methodId: WorkBuddyLoginMethodId,
    rpc: JsonRpcProcess,
    availableMethods: readonly WorkBuddyLoginMethodId[],
    allowBrowserOpen: boolean,
    existingSeq?: number,
  ): void {
    const seq = existingSeq ?? ++flight.attemptSeq
    const attemptAbort = new AbortController()
    flight.rpc = rpc
    flight.methodId = methodId
    flight.availableMethods = availableMethods
    flight.attemptAbort = attemptAbort
    flight.status = 'starting'
    flight.authUrl = null
    flight.browserAutoOpened = false
    delete flight.error
    flight.startedAt = this.isoNow()
    flight.updatedAt = flight.startedAt
    this.emitState(flight)

    let browserAttempted = false
    let browserOpening = false
    const removeListener = rpc.addNotificationListener((message) => {
      if (flight.settled || flight.attemptSeq !== seq) return
      const authUrl = extractWorkBuddyAuthUrl(message)
      if (authUrl === null) return
      const isNewUrl = flight.authUrl !== authUrl
      flight.authUrl = authUrl
      flight.status = 'pending'
      flight.updatedAt = this.isoNow()
      if (!browserAttempted && allowBrowserOpen) {
        browserAttempted = true
        browserOpening = true
        this.emitState(flight)
        void this.openBrowser(authUrl)
          .then((opened) => Boolean(opened), () => false)
          .then((opened) => {
            browserOpening = false
            if (flight.settled || flight.attemptSeq !== seq) return
            flight.browserAutoOpened = opened
            flight.updatedAt = this.isoNow()
            this.emitState(flight)
            this.notifyReady(flight)
          })
        return
      }
      if (!browserOpening && (isNewUrl || flight.readyWaiters.size > 0)) {
        this.emitState(flight)
        this.notifyReady(flight)
      }
    })
    flight.removeNotificationListener = removeListener

    const timer = setTimeout(() => {
      if (flight.settled || flight.attemptSeq !== seq) return
      this.settleFlight(flight, 'failed', 'WorkBuddy 登录超时，请重试')
    }, this.loginTimeoutMs)
    timer.unref?.()
    flight.timer = timer

    void rpc.request('authenticate', { methodId }, {
      signal: attemptAbort.signal,
      killOnAbort: false,
    }).then(() => {
      if (flight.settled || flight.attemptSeq !== seq) return
      this.settleFlight(flight, 'succeeded')
    }, (error: unknown) => {
      if (flight.settled || flight.attemptSeq !== seq) return
      if (attemptAbort.signal.aborted) {
        this.settleFlight(flight, 'cancelled')
        return
      }
      this.settleFlight(flight, 'failed', sanitizeWorkBuddyLoginError(error))
    })
  }

  private settleFlight(
    flight: ActiveLoginFlight,
    status: 'succeeded' | 'failed' | 'cancelled',
    error?: string,
  ): void {
    if (flight.settled) return
    flight.settled = true
    flight.attemptSeq += 1
    flight.status = status
    flight.updatedAt = this.isoNow()
    if (error !== undefined && status === 'failed') flight.error = error
    else delete flight.error
    if (flight.timer !== null) {
      clearTimeout(flight.timer)
      flight.timer = null
    }
    if (flight.removeNotificationListener !== null) {
      flight.removeNotificationListener()
      flight.removeNotificationListener = null
    }
    if (flight.attemptAbort !== null) {
      flight.attemptAbort.abort()
      flight.attemptAbort = null
    }
    if (this.activeFlight === flight) this.activeFlight = null

    const willAdopt = status === 'succeeded'
      && flight.ownerSessionId !== null
      && flight.waiters.has(flight.ownerSessionId)
      && flight.rpc !== null
    if (!willAdopt && flight.rpc !== null && !flight.rpcAdopted) {
      flight.rpc.dispose()
      flight.rpc = null
    }

    const retainWithExpiry = status === 'succeeded'
    for (const sessionId of flight.observers) {
      this.saveRetained(sessionId, this.snapshot(flight, sessionId), retainWithExpiry)
    }
    this.emitState(flight)
    this.notifyReady(flight)
    flight.resolveCompletion({
      status,
      adoptedByOwner: false,
      ...(status === 'failed' && error !== undefined ? { error } : {}),
    })
  }

  private waitForReadyOrTerminal(
    flight: ActiveLoginFlight,
    seq: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (flight.settled || flight.attemptSeq !== seq || (flight.status === 'pending' && flight.authUrl !== null)) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        flight.readyWaiters.delete(onChange)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const onChange = (): void => {
        if (flight.settled || flight.attemptSeq !== seq || (flight.status === 'pending' && flight.authUrl !== null)) {
          finish()
        }
      }
      const timer = setTimeout(finish, this.restartWaitMs)
      timer.unref?.()
      flight.readyWaiters.add(onChange)
      if (signal?.aborted) finish()
      else signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private notifyReady(flight: ActiveLoginFlight): void {
    for (const waiter of [...flight.readyWaiters]) waiter()
  }

  private saveRetained(sessionId: string, state: WorkBuddyLoginState, autoExpire: boolean): void {
    this.clearRetained(sessionId)
    if (this.retained.size >= MAX_RETAINED_STATES) {
      const oldest = this.retained.keys().next().value
      if (oldest !== undefined) this.clearRetained(oldest)
    }
    const entry: RetainedEntry = { state }
    if (autoExpire && this.succeededRetentionMs > 0) {
      entry.timer = setTimeout(() => {
        if (this.retained.get(sessionId) === entry) this.retained.delete(sessionId)
      }, this.succeededRetentionMs)
      entry.timer.unref?.()
    }
    this.retained.set(sessionId, entry)
  }

  private clearRetained(sessionId: string): void {
    const existing = this.retained.get(sessionId)
    if (existing === undefined) return
    if (existing.timer !== undefined) clearTimeout(existing.timer)
    this.retained.delete(sessionId)
  }

  private snapshot(flight: ActiveLoginFlight, sessionId: string): WorkBuddyLoginState {
    const safeAuthUrl = sanitizeWorkBuddyAuthUrl(flight.authUrl)
    return {
      sessionId,
      status: flight.status,
      methodId: flight.methodId,
      authUrl: safeAuthUrl,
      browserAutoOpened: flight.browserAutoOpened,
      willContinueSession: flight.status !== 'cancelled' && flight.status !== 'failed' && flight.waiters.has(sessionId),
      startedAt: flight.startedAt,
      updatedAt: flight.updatedAt,
      ...(flight.error === undefined ? {} : { error: flight.error }),
      availableMethods: [...flight.availableMethods],
    }
  }

  private emitState(flight: ActiveLoginFlight): void {
    if (this.onStateChange === undefined) return
    for (const sessionId of flight.observers) {
      try { this.onStateChange(this.snapshot(flight, sessionId)) } catch { /* 监听器异常不影响登录状态机 */ }
    }
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString()
  }
}
