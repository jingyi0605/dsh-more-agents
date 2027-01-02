import { createElement as h, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, CSSProperties, ReactElement } from 'react'
import {
  isWorkBuddyLoginMethodId,
  sanitizeWorkBuddyAuthUrl,
  type WorkBuddyLoginMethodId,
  type WorkBuddyLoginState,
  type WorkBuddyLoginStatus,
} from '../shared/contracts/workbuddy-login.js'
import { parseVirtualSessionId } from '../shared/contracts/peer-host.js'
import type { CodingNsClientServices, CodingNsRpcClient, CodingNsRpcResult } from './features/types.js'
import { useCodingNsTranslator, type CodingNsTranslator } from './locale.js'
import { callCodingNsRpcResult } from './rpc-call.js'
import { loadCliSessionConfig } from './cli-session-config-cache.js'
import { publishSessionAdapter, sessionAdapterId, subscribeSessionAdapters } from './session-adapter-cache.js'
import { notifySubscriptionUsageRefresh } from './subscription-refresh.js'
import { dshThemeColor } from './theme.js'
import { uiFontSize } from './font-scale.js'

export const WORKBUDDY_LOGIN_DOCK_ID = 'codingns-workbuddy-login'
export const WORKBUDDY_LOGIN_ACTIVE_POLL_MS = 1_200
export const WORKBUDDY_LOGIN_SUCCEEDED_DISMISS_MS = 4_000
const WORKBUDDY_LOGIN_MAX_BACKOFF_MS = 10_000
const UNSUPPORTED_HOST_REPROBE_MS = 5 * 60_000
const STATUS_TIMEOUT_MS = 8_000
const ACTION_TIMEOUT_MS = 8_000
const RESTART_TIMEOUT_MS = 20_000
const STYLE_ID = 'codingns4dsh-workbuddy-login-style'

const WORKBUDDY_LOGIN_STATUSES = new Set<WorkBuddyLoginStatus>([
  'idle',
  'starting',
  'pending',
  'succeeded',
  'failed',
  'cancelled',
])

const METHOD_LABEL_KEYS: Record<WorkBuddyLoginMethodId, string> = {
  internal: 'workbuddyLogin.method.internal',
  external: 'workbuddyLogin.method.external',
  iOA: 'workbuddyLogin.method.iOA',
  selfhosted: 'workbuddyLogin.method.selfhosted',
}

const unsupportedLoginHosts = new WeakMap<CodingNsRpcClient, Map<string, number>>()
const notifiedSucceededKeys = new WeakMap<CodingNsRpcClient, Set<string>>()
const MAX_NOTIFIED_SUCCEEDED_KEYS = 100

function notifyWorkBuddyLoginSucceededOnce(
  rpc: CodingNsRpcClient,
  sessionId: string,
  state: WorkBuddyLoginState | null,
): void {
  if (state === null || state.status !== 'succeeded' || sessionId === '') return
  const key = dismissalKey(sessionId, state)
  let seen = notifiedSucceededKeys.get(rpc)
  if (seen === undefined) {
    seen = new Set()
    notifiedSucceededKeys.set(rpc, seen)
  }
  if (seen.has(key)) return
  if (seen.size >= MAX_NOTIFIED_SUCCEEDED_KEYS) {
    const oldest = seen.values().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }
  seen.add(key)
  notifySubscriptionUsageRefresh(rpc, { adapterId: 'workbuddy', sessionId, force: true })
}

function loginHostKey(sessionId: string): string {
  return parseVirtualSessionId(sessionId)?.hostId ?? '__local__'
}

function isHostLoginUnsupported(rpc: CodingNsRpcClient, hostKey: string, now = Date.now()): boolean {
  const markedAt = unsupportedLoginHosts.get(rpc)?.get(hostKey)
  return markedAt !== undefined && now - markedAt < UNSUPPORTED_HOST_REPROBE_MS
}

function markHostLoginUnsupported(rpc: CodingNsRpcClient, hostKey: string, now = Date.now()): void {
  let hosts = unsupportedLoginHosts.get(rpc)
  if (hosts === undefined) {
    hosts = new Map()
    unsupportedLoginHosts.set(rpc, hosts)
  }
  hosts.set(hostKey, now)
}

function clearHostLoginUnsupported(rpc: CodingNsRpcClient, hostKey: string): void {
  unsupportedLoginHosts.get(rpc)?.delete(hostKey)
}

function isUnsupportedRpcMessage(message: string): boolean {
  return /CODINGNS_RPC_NOT_FOUND/u.test(message)
    || /cli\/workbuddy\/login\//iu.test(message) && /(?:未知|unknown)/iu.test(message)
    || /HTTP\s+(?:404|405)\b/u.test(message)
}

function isUnsupportedRpcResult(result: CodingNsRpcResult): boolean {
  if (result.ok) return false
  return result.error.code === 'CODINGNS_RPC_NOT_FOUND' || isUnsupportedRpcMessage(result.error.message)
}

function isUnsupportedRpcError(error: unknown): boolean {
  return isUnsupportedRpcMessage(error instanceof Error ? error.message : String(error))
}

function isActiveLoginStatus(status: WorkBuddyLoginStatus | undefined): boolean {
  return status === 'starting' || status === 'pending'
}

export function isWorkBuddyLoginVisible(state: WorkBuddyLoginState | null): boolean {
  return state !== null && state.status !== 'idle'
}

export function parseWorkBuddyLoginState(value: unknown): WorkBuddyLoginState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId.trim() === '') return null
  if (typeof record.status !== 'string' || !WORKBUDDY_LOGIN_STATUSES.has(record.status as WorkBuddyLoginStatus)) return null
  if (!isWorkBuddyLoginMethodId(record.methodId)) return null
  if (typeof record.updatedAt !== 'string') return null
  const methods: WorkBuddyLoginMethodId[] = []
  if (Array.isArray(record.availableMethods)) {
    for (const candidate of record.availableMethods) {
      if (isWorkBuddyLoginMethodId(candidate) && !methods.includes(candidate)) methods.push(candidate)
    }
  }
  const error = typeof record.error === 'string' && record.error.trim() !== '' ? record.error.trim() : undefined
  return {
    sessionId: record.sessionId,
    status: record.status as WorkBuddyLoginStatus,
    methodId: record.methodId,
    authUrl: sanitizeWorkBuddyAuthUrl(record.authUrl),
    browserAutoOpened: record.browserAutoOpened === true,
    ...(typeof record.willContinueSession === 'boolean' ? { willContinueSession: record.willContinueSession } : {}),
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    updatedAt: record.updatedAt,
    ...(error === undefined ? {} : { error }),
    availableMethods: methods.length > 0 ? methods : [record.methodId],
  }
}

function dismissalKey(sessionId: string, state: WorkBuddyLoginState): string {
  return `${sessionId}|${state.status}|${state.startedAt ?? ''}|${state.updatedAt}`
}

function installWorkBuddyLoginStyles(): void {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function' || typeof document.createElement !== 'function') return
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = STYLE_ID
  style.textContent = `
.codingns4dsh-wb-login{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px) - 4 * var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,712px) - 4 * var(--dsh-composer-dock-inset,8px));min-width:0;margin:0 auto;padding:10px 12px;border-radius:var(--dsw-radius-lg,12px);border:1px solid ${dshThemeColor.menuBorder};background:${dshThemeColor.menuBackground};box-shadow:${dshThemeColor.subtleShadow};color:${dshThemeColor.labelPrimary};font-size:${uiFontSize(13)};line-height:1.45}
.codingns4dsh-wb-login__header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0}
.codingns4dsh-wb-login__lead{display:flex;align-items:center;gap:8px;min-width:0;font-weight:600}
.codingns4dsh-wb-login__dot{width:8px;height:8px;border-radius:999px;flex:0 0 8px}
.codingns4dsh-wb-login__spinner{width:14px;height:14px;flex:0 0 14px;border-radius:999px;border:2px solid currentColor;border-top-color:transparent;opacity:.85;animation:codingns4dsh-wb-spin .85s linear infinite}
.codingns4dsh-wb-login__body{margin:0;color:${dshThemeColor.labelSecondary};font-size:${uiFontSize(12)};line-height:1.5;overflow-wrap:anywhere}
.codingns4dsh-wb-login__error{margin:0;color:${dshThemeColor.error};font-size:${uiFontSize(12)};line-height:1.45;overflow-wrap:anywhere}
.codingns4dsh-wb-login__actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.codingns4dsh-wb-login__primary,.codingns4dsh-wb-login__btn,.codingns4dsh-wb-login__select{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:4px 12px;border-radius:var(--dsw-radius-md,8px);font-size:${uiFontSize(12)};line-height:1.25;box-sizing:border-box;text-decoration:none;cursor:pointer}
.codingns4dsh-wb-login__primary{border:1px solid ${dshThemeColor.primaryBackground};background:${dshThemeColor.primaryBackground};color:${dshThemeColor.primaryForeground};font-weight:600}
.codingns4dsh-wb-login__primary:hover:not(:disabled){background:${dshThemeColor.primaryHoverBackground};border-color:${dshThemeColor.primaryHoverBackground}}
.codingns4dsh-wb-login__btn{border:1px solid ${dshThemeColor.border};background:${dshThemeColor.buttonBackground};color:${dshThemeColor.labelPrimary}}
.codingns4dsh-wb-login__btn:hover:not(:disabled){background:${dshThemeColor.hoverBackground}}
.codingns4dsh-wb-login__select{padding:4px 8px;border:1px solid ${dshThemeColor.border};background:${dshThemeColor.inputBackground};color:${dshThemeColor.labelPrimary};max-width:100%}
.codingns4dsh-wb-login__btn:disabled,.codingns4dsh-wb-login__select:disabled{opacity:.55;cursor:not-allowed}
.codingns4dsh-wb-login__primary:focus-visible,.codingns4dsh-wb-login__btn:focus-visible,.codingns4dsh-wb-login__select:focus-visible{outline:${dshThemeColor.focusRing};outline-offset:1px}
.codingns4dsh-wb-login__method-label{display:inline-flex;align-items:center;gap:6px;color:${dshThemeColor.labelSecondary};font-size:${uiFontSize(12)};min-width:0;max-width:100%}
@keyframes codingns4dsh-wb-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.codingns4dsh-wb-login__spinner{animation:none;opacity:.65}}
@media (max-width:640px){
  .codingns4dsh-wb-login{padding:10px}
  .codingns4dsh-wb-login__actions{gap:6px}
  .codingns4dsh-wb-login__primary,.codingns4dsh-wb-login__btn,.codingns4dsh-wb-login__select{min-height:36px}
}
`
  document.head?.appendChild(style)
}

function pollDelayWithBackoff(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return WORKBUDDY_LOGIN_ACTIVE_POLL_MS
  return Math.min(WORKBUDDY_LOGIN_MAX_BACKOFF_MS, WORKBUDDY_LOGIN_ACTIVE_POLL_MS * (2 ** Math.min(consecutiveFailures, 4)))
}

function selectSessionRunning(session: { readonly running?: boolean } | undefined): boolean {
  return session?.running === true
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

export interface WorkBuddyLoginCardProps {
  readonly state: WorkBuddyLoginState
  readonly t: CodingNsTranslator
  readonly busyAction?: 'cancel' | 'restart' | null
  readonly actionError?: string | null
  readonly onCancel: () => void
  readonly onRestart: (methodId?: WorkBuddyLoginMethodId) => void
  readonly onDismiss: () => void
}

/**
 * 纯展示 WorkBuddy 会话内登录卡片；绝不渲染非 http:/https: 登录链接。
 */
export function WorkBuddyLoginCard({
  state,
  t,
  busyAction = null,
  actionError = null,
  onCancel,
  onRestart,
  onDismiss,
}: WorkBuddyLoginCardProps): ReactElement | null {
  if (!isWorkBuddyLoginVisible(state)) return null

  const safeUrl = sanitizeWorkBuddyAuthUrl(state.authUrl)
  const isBusy = busyAction !== null
  const isStarting = state.status === 'starting'
  const isPending = state.status === 'pending'
  const isSucceeded = state.status === 'succeeded'
  const isFailed = state.status === 'failed'
  const isCancelled = state.status === 'cancelled'
  const canSwitchMethod = isPending && state.availableMethods.length > 1

  const borderColor = isSucceeded
    ? dshThemeColor.success
    : isFailed
      ? dshThemeColor.error
      : isCancelled
        ? dshThemeColor.border
        : dshThemeColor.warning

  const title = isStarting
    ? t('workbuddyLogin.startingTitle')
    : isSucceeded
      ? t('workbuddyLogin.succeededTitle')
      : isFailed
        ? t('workbuddyLogin.failedTitle')
        : isCancelled
          ? t('workbuddyLogin.cancelledTitle')
          : t('workbuddyLogin.title')

  const leadIndicator = (isStarting || isPending)
    ? h('span', { className: 'codingns4dsh-wb-login__spinner', 'aria-hidden': true, style: { color: dshThemeColor.accent } })
    : h('span', {
      className: 'codingns4dsh-wb-login__dot',
      'aria-hidden': true,
      style: { background: isSucceeded ? dshThemeColor.success : isFailed ? dshThemeColor.error : dshThemeColor.labelTertiary },
    })

  const message = isStarting
    ? t('workbuddyLogin.startingHint')
    : isPending
      ? busyAction === 'restart'
        ? t('workbuddyLogin.switching')
        : safeUrl === null
          ? t('workbuddyLogin.pendingNoUrl')
          : t(state.browserAutoOpened ? 'workbuddyLogin.pendingAutoOpened' : 'workbuddyLogin.pendingManual')
      : isSucceeded
        ? t(state.willContinueSession === false ? 'workbuddyLogin.succeededStandaloneHint' : 'workbuddyLogin.succeededHint')
        : isCancelled
          ? t('workbuddyLogin.cancelledHint')
          : state.error ?? t('workbuddyLogin.failedDefault')

  const cardStyle: CSSProperties = {
    borderColor,
  }

  return h('section', {
    className: 'codingns4dsh-wb-login',
    role: isFailed ? 'alert' : 'status',
    'aria-live': 'polite',
    'aria-label': t('workbuddyLogin.regionLabel'),
    'data-codingns-workbuddy-login': state.status,
    style: cardStyle,
  },
  h('div', { className: 'codingns4dsh-wb-login__header' },
    h('div', { className: 'codingns4dsh-wb-login__lead' }, leadIndicator, h('span', null, title)),
    (isFailed || isCancelled)
      ? h('button', {
        type: 'button',
        className: 'codingns4dsh-wb-login__btn',
        'data-workbuddy-action': 'dismiss',
        'aria-label': t('workbuddyLogin.close'),
        onClick: onDismiss,
        style: { minHeight: 24, padding: '2px 8px' },
      }, t('workbuddyLogin.close'))
      : null),
  h('p', { className: isFailed ? 'codingns4dsh-wb-login__error' : 'codingns4dsh-wb-login__body' }, message),
  actionError
    ? h('p', { className: 'codingns4dsh-wb-login__error', role: 'alert' }, actionError)
    : null,
  isSucceeded ? null : h('div', { className: 'codingns4dsh-wb-login__actions' },
    isPending && safeUrl !== null
      ? h('a', {
        className: 'codingns4dsh-wb-login__primary',
        href: safeUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-workbuddy-action': 'open-url',
      }, t('workbuddyLogin.openPage'))
      : null,
    canSwitchMethod
      ? h('label', { className: 'codingns4dsh-wb-login__method-label' },
        h('span', null, t('workbuddyLogin.switchMethod')),
        h('select', {
          className: 'codingns4dsh-wb-login__select',
          'aria-label': t('workbuddyLogin.switchMethod'),
          'data-workbuddy-action': 'method',
          value: state.methodId,
          disabled: isBusy,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => {
            const next = event.currentTarget.value
            if (isWorkBuddyLoginMethodId(next) && next !== state.methodId) onRestart(next)
          },
        }, ...state.availableMethods.map((methodId) => h('option', { key: methodId, value: methodId }, t(METHOD_LABEL_KEYS[methodId])))))
      : null,
    (isStarting || isPending)
      ? h('button', {
        type: 'button',
        className: 'codingns4dsh-wb-login__btn',
        'data-workbuddy-action': 'cancel',
        disabled: isBusy,
        onClick: onCancel,
      }, t(busyAction === 'cancel' ? 'workbuddyLogin.cancelling' : 'workbuddyLogin.cancel'))
      : null,
    (isFailed || isCancelled)
      ? h('button', {
        type: 'button',
        className: 'codingns4dsh-wb-login__primary',
        'data-workbuddy-action': 'retry',
        disabled: isBusy,
        onClick: () => onRestart(),
      }, t(busyAction === 'restart' ? 'workbuddyLogin.retrying' : 'workbuddyLogin.retry'))
      : null))
}

interface DockProps {
  readonly sessionId?: string
  readonly useSession?: <T>(select: (session: { readonly running?: boolean } | undefined) => T) => T
}

interface ScopedLoginSnapshot {
  readonly sessionId: string
  readonly state: WorkBuddyLoginState | null
}

function createWorkBuddyLoginDock(services: CodingNsClientServices) {
  return function WorkBuddyLoginDock(props: DockProps): ReactElement | null {
    const sessionId = props.sessionId?.trim() ?? ''
    const adapter = useSyncExternalStore(
      subscribeSessionAdapters,
      () => (sessionId === '' ? undefined : sessionAdapterId(sessionId)),
      () => (sessionId === '' ? undefined : sessionAdapterId(sessionId)),
    )
    const running = typeof props.useSession === 'function' ? props.useSession(selectSessionRunning) : undefined
    const t = useCodingNsTranslator(services.locale)

    const [snapshot, setSnapshot] = useState<ScopedLoginSnapshot | null>(null)
    const [dismissedKey, setDismissedKey] = useState<string | null>(null)
    const [busyAction, setBusyAction] = useState<'cancel' | 'restart' | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    const runningRef = useRef(running)
    runningRef.current = running
    const prevRunningRef = useRef<boolean | undefined>(running)
    const adapterRef = useRef(adapter)
    adapterRef.current = adapter
    const stateRef = useRef<WorkBuddyLoginState | null>(null)
    const epochRef = useRef(0)
    const actionAbortRef = useRef<AbortController | null>(null)
    const triggerRefreshRef = useRef<((force?: boolean) => void) | undefined>(undefined)
    const clearPollTimerRef = useRef<(() => void) | undefined>(undefined)
    const succeededTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

    const currentState = snapshot !== null && snapshot.sessionId === sessionId ? snapshot.state : null
    stateRef.current = currentState

    const clearSucceededTimer = useCallback((): void => {
      if (succeededTimerRef.current !== undefined) {
        clearTimeout(succeededTimerRef.current)
        succeededTimerRef.current = undefined
      }
    }, [])

    useEffect(() => {
      installWorkBuddyLoginStyles()
    }, [])

    // 切换会话或适配器变成非 WorkBuddy 时立即中止在飞操作与清理状态。
    useEffect(() => {
      epochRef.current += 1
      actionAbortRef.current?.abort()
      actionAbortRef.current = null
      clearSucceededTimer()
      setBusyAction(null)
      setActionError(null)
      setDismissedKey(null)
      setSnapshot(null)
      stateRef.current = null
      prevRunningRef.current = runningRef.current
      return () => {
        actionAbortRef.current?.abort()
        actionAbortRef.current = null
        clearSucceededTimer()
      }
    }, [services.rpc, sessionId, adapter, clearSucceededTimer])

    // 精准轮询：仅 WorkBuddy 会话（或 running 且 adapter 未缓存时做一次轻确认）才请求。
    useEffect(() => {
      triggerRefreshRef.current = undefined
      if (sessionId === '' || typeof document === 'undefined') return
      if (adapter !== undefined && adapter !== 'workbuddy') return

      const hostKey = loginHostKey(sessionId)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let loading = false
      let consecutiveFailures = 0
      let stopPolling = false
      let unknownAdapterProbed = false
      let adapterProbeInFlight = false
      let pendingFollowUp = false

      const clearTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }

      const shouldContinuePolling = (): boolean => {
        if (controller.signal.aborted || stopPolling || isDocumentHidden()) return false
        const activeState = stateRef.current
        if (isActiveLoginStatus(activeState?.status)) return true
        if (adapterRef.current === 'workbuddy' && runningRef.current === true) return true
        return false
      }

      const scheduleNext = (): void => {
        clearTimer()
        if (!shouldContinuePolling()) return
        timer = setTimeout(() => { void refresh(false) }, pollDelayWithBackoff(consecutiveFailures))
      }

      const refresh = async (force = false): Promise<void> => {
        if (controller.signal.aborted || isDocumentHidden()) return
        if (!force) {
          if (adapterRef.current === undefined && unknownAdapterProbed && !isActiveLoginStatus(stateRef.current?.status)) {
            return
          }
          if (adapterRef.current !== 'workbuddy' && runningRef.current !== true && !isActiveLoginStatus(stateRef.current?.status)) {
            return
          }
        }
        if (isHostLoginUnsupported(services.rpc, hostKey)) {
          stopPolling = true
          clearTimer()
          return
        }
        if (loading) {
          if (force) pendingFollowUp = true
          return
        }
        stopPolling = false
        clearTimer()
        loading = true
        const requestEpoch = epochRef.current
        if (adapterRef.current === undefined && runningRef.current === true) {
          unknownAdapterProbed = true
        }
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)])
          const result = await callCodingNsRpcResult(services.rpc, 'cli/workbuddy/login/status', { sessionId }, signal)
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (!result.ok) {
            if (isUnsupportedRpcResult(result)) {
              markHostLoginUnsupported(services.rpc, hostKey)
              stopPolling = true
              return
            }
            consecutiveFailures += 1
            return
          }
          clearHostLoginUnsupported(services.rpc, hostKey)
          consecutiveFailures = 0
          const incoming = parseWorkBuddyLoginState(result.value)
          stateRef.current = incoming
          setSnapshot({ sessionId, state: incoming })
          notifyWorkBuddyLoginSucceededOnce(services.rpc, sessionId, incoming)
          if (incoming === null || incoming.status === 'idle') {
            setActionError(null)
          }
        } catch (error) {
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (isUnsupportedRpcError(error)) {
            markHostLoginUnsupported(services.rpc, hostKey)
            stopPolling = true
            return
          }
          consecutiveFailures += 1
        } finally {
          loading = false
          if (pendingFollowUp && !controller.signal.aborted && !stopPolling && !isDocumentHidden()) {
            pendingFollowUp = false
            void refresh(true)
          } else {
            pendingFollowUp = false
            scheduleNext()
          }
        }
      }

      const probeUnknownAdapter = (): void => {
        if (controller.signal.aborted || adapterRef.current !== undefined || adapterProbeInFlight) return
        adapterProbeInFlight = true
        void loadCliSessionConfig(services.rpc, sessionId).then(
          (config) => {
            adapterProbeInFlight = false
            if (controller.signal.aborted) return
            const resolved = typeof config?.adapterId === 'string' ? config.adapterId.trim() : ''
            if (resolved !== '') {
              publishSessionAdapter(sessionId, resolved)
              return
            }
            if (!isDocumentHidden() && runningRef.current === true && !unknownAdapterProbed) {
              void refresh(true)
            }
          },
          () => {
            adapterProbeInFlight = false
            if (controller.signal.aborted) return
            if (!isDocumentHidden() && runningRef.current === true && !unknownAdapterProbed) {
              void refresh(true)
            }
          },
        )
      }

      triggerRefreshRef.current = (force = false) => {
        if (adapterRef.current === undefined && runningRef.current === true && !isActiveLoginStatus(stateRef.current?.status)) {
          if (force) unknownAdapterProbed = false
          probeUnknownAdapter()
          return
        }
        void refresh(force)
      }
      clearPollTimerRef.current = clearTimer

      const onVisibilityChange = (): void => {
        if (isDocumentHidden()) {
          clearTimer()
          return
        }
        const activeState = stateRef.current
        if (isActiveLoginStatus(activeState?.status)
          || (adapterRef.current === 'workbuddy' && runningRef.current === true)) {
          void refresh(true)
        } else if (adapterRef.current === undefined && runningRef.current === true && !unknownAdapterProbed) {
          probeUnknownAdapter()
        }
      }

      document.addEventListener('visibilitychange', onVisibilityChange)

      // 初始检查：已知 WorkBuddy 立即查状态；adapter 未缓存且 running 时先轻量确认 session/get，避免首轮返回 null 后永久漏弹卡片。
      if (!isDocumentHidden()) {
        if (adapter === 'workbuddy') {
          void refresh(true)
        } else if (adapter === undefined && runningRef.current === true) {
          probeUnknownAdapter()
        }
      }

      return () => {
        controller.abort()
        clearTimer()
        triggerRefreshRef.current = undefined
        clearPollTimerRef.current = undefined
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }, [services.rpc, sessionId, adapter])

    // 监听 running 变化：进入 running 时立即轮询；running true -> false 时补查一次防止漏掉终态。
    useEffect(() => {
      const prev = prevRunningRef.current
      prevRunningRef.current = running
      runningRef.current = running
      if (sessionId === '' || (adapter !== undefined && adapter !== 'workbuddy')) return
      if (running === true && prev !== true) {
        triggerRefreshRef.current?.(true)
      } else if (prev === true && running === false) {
        if (adapter === 'workbuddy' || stateRef.current !== null) {
          triggerRefreshRef.current?.(true)
        }
      }
    }, [sessionId, adapter, running])

    // succeeded 状态短暂停留后自动收起（与 Host 10s 保留互补）。
    useEffect(() => {
      clearSucceededTimer()
      if (currentState?.status !== 'succeeded') return
      const key = dismissalKey(sessionId, currentState)
      succeededTimerRef.current = setTimeout(() => {
        succeededTimerRef.current = undefined
        setDismissedKey((current) => current ?? key)
      }, WORKBUDDY_LOGIN_SUCCEEDED_DISMISS_MS)
      return clearSucceededTimer
    }, [sessionId, currentState, clearSucceededTimer])

    const handleCancel = useCallback((): void => {
      if (sessionId === '' || busyAction !== null) return
      const hostKey = loginHostKey(sessionId)
      if (isHostLoginUnsupported(services.rpc, hostKey)) {
        setSnapshot({ sessionId, state: null })
        stateRef.current = null
        return
      }
      epochRef.current += 1
      const requestEpoch = epochRef.current
      clearPollTimerRef.current?.()
      actionAbortRef.current?.abort()
      const controller = new AbortController()
      actionAbortRef.current = controller
      setBusyAction('cancel')
      setActionError(null)
      void (async () => {
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)])
          const result = await callCodingNsRpcResult(services.rpc, 'cli/workbuddy/login/cancel', { sessionId }, signal)
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (!result.ok) {
            if (isUnsupportedRpcResult(result)) {
              markHostLoginUnsupported(services.rpc, hostKey)
              setSnapshot({ sessionId, state: null })
              stateRef.current = null
              return
            }
            setActionError(t('workbuddyLogin.actionFailed'))
            return
          }
          clearHostLoginUnsupported(services.rpc, hostKey)
          // 用户主动点击取消后直接收起，并记住该取消态 key，避免补查时卡片重新弹出。
          const cancelledState = parseWorkBuddyLoginState(result.value)
          stateRef.current = cancelledState
          setDismissedKey(cancelledState === null ? null : dismissalKey(sessionId, cancelledState))
          setSnapshot({ sessionId, state: cancelledState })
        } catch (error) {
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (isUnsupportedRpcError(error)) {
            markHostLoginUnsupported(services.rpc, hostKey)
            stateRef.current = null
            setSnapshot({ sessionId, state: null })
            return
          }
          setActionError(t('workbuddyLogin.actionFailed'))
        } finally {
          if (actionAbortRef.current === controller) actionAbortRef.current = null
          if (requestEpoch === epochRef.current) setBusyAction(null)
        }
      })()
    }, [services.rpc, sessionId, busyAction, t])

    const handleRestart = useCallback((methodId?: WorkBuddyLoginMethodId): void => {
      if (sessionId === '' || busyAction !== null) return
      const hostKey = loginHostKey(sessionId)
      if (isHostLoginUnsupported(services.rpc, hostKey)) return
      epochRef.current += 1
      const requestEpoch = epochRef.current
      clearPollTimerRef.current?.()
      actionAbortRef.current?.abort()
      const controller = new AbortController()
      actionAbortRef.current = controller
      clearSucceededTimer()
      setDismissedKey(null)
      setBusyAction('restart')
      setActionError(null)
      const payload = methodId === undefined ? { sessionId } : { sessionId, methodId }
      void (async () => {
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(RESTART_TIMEOUT_MS)])
          const result = await callCodingNsRpcResult(services.rpc, 'cli/workbuddy/login/restart', payload, signal)
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (!result.ok) {
            if (isUnsupportedRpcResult(result)) {
              markHostLoginUnsupported(services.rpc, hostKey)
              stateRef.current = null
              setSnapshot({ sessionId, state: null })
              return
            }
            setActionError(t('workbuddyLogin.actionFailed'))
            return
          }
          clearHostLoginUnsupported(services.rpc, hostKey)
          const nextState = parseWorkBuddyLoginState(result.value)
          stateRef.current = nextState
          setSnapshot({ sessionId, state: nextState })
          notifyWorkBuddyLoginSucceededOnce(services.rpc, sessionId, nextState)
          if (isActiveLoginStatus(nextState?.status)) {
            triggerRefreshRef.current?.(false)
          }
        } catch (error) {
          if (controller.signal.aborted || requestEpoch !== epochRef.current) return
          if (isUnsupportedRpcError(error)) {
            markHostLoginUnsupported(services.rpc, hostKey)
            stateRef.current = null
            setSnapshot({ sessionId, state: null })
            return
          }
          setActionError(t('workbuddyLogin.actionFailed'))
        } finally {
          if (actionAbortRef.current === controller) actionAbortRef.current = null
          if (requestEpoch === epochRef.current) setBusyAction(null)
        }
      })()
    }, [services.rpc, sessionId, busyAction, clearSucceededTimer, t])

    const handleDismiss = useCallback((): void => {
      if (stateRef.current === null) return
      setDismissedKey(dismissalKey(sessionId, stateRef.current))
      setActionError(null)
    }, [sessionId])

    if (sessionId === '' || !isWorkBuddyLoginVisible(currentState)) return null
    if (adapter !== undefined && adapter !== 'workbuddy') return null
    if (currentState !== null && dismissedKey === dismissalKey(sessionId, currentState)) return null

    return h(WorkBuddyLoginCard, {
      state: currentState!,
      t,
      busyAction,
      actionError,
      onCancel: handleCancel,
      onRestart: handleRestart,
      onDismiss: handleDismiss,
    })
  }
}

/**
 * 在当前会话输入区上方（`conversation.input.dock` 独立 list 项）挂载 WorkBuddy 登录卡片。
 * 不触碰原生 TodoDock、`agent-progress` 或 `session-translation` 包装链；Slots 缺失时静默降级。
 */
export function registerWorkBuddyLoginUi(services: CodingNsClientServices): () => void {
  const slots = services.slots as unknown as {
    inject?: (name: string, callback: () => () => void) => () => void
    register?: (options: Record<string, unknown>, component: ReturnType<typeof createWorkBuddyLoginDock>) => () => void
  } | undefined
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') {
    return () => undefined
  }
  const component = createWorkBuddyLoginDock(services)
  return slots.inject('conversation.input.dock', () => slots.register!({
    name: 'conversation.input.dock',
    id: WORKBUDDY_LOGIN_DOCK_ID,
    order: 10,
  }, component))
}
