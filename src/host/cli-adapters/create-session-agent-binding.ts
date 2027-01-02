import { createRoleSnapshot, sameRoleSnapshot } from '../../shared/contracts/agent-role.js'
import type { CodingNsCliSessionConfig } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsSettings } from '../../shared/contracts/config.js'
import { debugWarn } from '../../shared/debug.js'
import type { CodingNsHostServices } from '../features/types.js'
import type { CodingNsNativeSessionBridge, CodingNsNativeSessionController } from '../native-session-bridge.js'
import { normalizeLastSessionAdapterId, type LastSessionAgentStore } from './last-session-agent-store.js'
import type { CodingNsCliAdapterRegistry } from './registry.js'
import { isDefaultSessionAgentSuppressed } from '../session-agent-context.js'
import type { CodingNsCliSessionStore } from './session-store.js'

const DEFAULT_CATALOG_TIMEOUT_MS = 3_000

// Track installed wrappers across Cordis proxies pointing to the same service.
const installedCreateHooks = new WeakSet<object>()

export interface InstallCreateAdapterBindingOptions {
  readonly controller: CodingNsNativeSessionController | undefined
  readonly nativeSessions: CodingNsNativeSessionBridge | undefined
  readonly sessionStore: CodingNsCliSessionStore
  readonly registry: CodingNsCliAdapterRegistry
  readonly lastSessionAgentStore: LastSessionAgentStore
  readonly readSettings: () => CodingNsSettings | undefined
  readonly activeAgentRoles: () => CodingNsHostServices['agentRoles']
  readonly dshContext: CodingNsHostServices['dshContext']
  readonly isAssistantSession: (sessionId: string) => boolean
  readonly selectExternalModelForSession: (
    dshContext: CodingNsHostServices['dshContext'],
    sessionId: string,
    session: CodingNsCliSessionConfig,
  ) => void
  /** Bounded wait for cold-start adapter detection; defaults to 3000ms. */
  readonly catalogTimeoutMs?: number
  /** Skip auto-binding for sessions reserved by DSH Schedule (`new_once` / `new`). */
  readonly isScheduleSession?: (sessionId: string) => boolean
  /** Track blank sessions auto-bound during `create` so Schedule `new` delivery can revert them. */
  readonly onAutoBoundSession?: (sessionId: string) => void
}

/**
 * Wrap `sessionController.create` so newly created user sessions can inherit
 * the global last-used Agent (and custom role) when `rememberLastSessionAgent`
 * is enabled. Errors are always logged and swallowed so session creation never fails.
 */
export function installCreateAdapterBinding(
  options: InstallCreateAdapterBindingOptions,
): (() => void) | undefined {
  const { controller } = options
  const original = controller?.create
  if (controller === undefined || typeof original !== 'function') return undefined
  const originalDescriptor = Object.getOwnPropertyDescriptor(controller, 'create')
  if (installedCreateHooks.has(originalDescriptor?.value ?? original)) return undefined

  const create = async function (
    this: CodingNsNativeSessionController,
    request: { readonly sessionId?: string; readonly cwd?: string; readonly workspaceId?: string; readonly agentPreset?: string },
  ): Promise<{ readonly sessionId: string }> {
    const suppressed = isDefaultSessionAgentSuppressed()
    const result = await original.call(this, request)
    try {
      await applyDefaultSessionAgent(options, request, result, suppressed)
    } catch (error) {
      debugWarn('codingns4dsh: failed to apply last-used Agent to newly created session', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return result
  }

  try {
    installedCreateHooks.add(create)
    controller.create = create
  } catch {
    return undefined
  }
  return () => {
    try {
      // Do not overwrite a wrapper installed later by another plugin.
      if (Object.getOwnPropertyDescriptor(controller, 'create')?.value !== create) return
      if (originalDescriptor !== undefined) Object.defineProperty(controller, 'create', originalDescriptor)
      else delete controller.create
    } catch { /* A replaced Host controller owns the current method. */ }
  }
}

async function applyDefaultSessionAgent(
  options: InstallCreateAdapterBindingOptions,
  request: unknown,
  result: unknown,
  suppressed: boolean,
): Promise<void> {
  if (suppressed) return
  const settings = options.readSettings()
  if (settings?.modules.workspaceSessionEnhancement !== true
    || settings.workspaceSessionEnhancement?.rememberLastSessionAgent !== true) {
    return
  }
  const lastUsed = options.lastSessionAgentStore.get()
  if (lastUsed === undefined) return
  const createdSessionId = readCreatedSessionId(result)
  if (createdSessionId === undefined) return
  if (options.isAssistantSession(createdSessionId)) return
  if (options.isScheduleSession?.(createdSessionId) === true) return
  if (await hasExplicitNonDefaultAgentPreset(request, options.dshContext)) return

  const requestedSessionId = readCreatedSessionId(request)
  // DSH's Workspace "New Session" flow reuses an existing unarchived blank Session
  // by passing its sessionId in `session/create`. Keep reused blank Sessions aligned
  // with the latest global default (including resetting back to DSH when needed),
  // while never touching non-blank Sessions or unrequested pre-bound Sessions.
  const reusedNamedBlank = requestedSessionId !== undefined && createdSessionId === requestedSessionId
  const hasExistingBinding = (): boolean => (
    options.sessionStore.get(createdSessionId) !== undefined
    || options.registry.hasExplicitSession(createdSessionId)
  )
  const isNativeSessionIneligible = (): boolean => {
    const nativeSession = options.nativeSessions?.get(createdSessionId)
    return nativeSession !== undefined && isNonBlankOrNonUserNativeSession(nativeSession)
  }

  if (isNativeSessionIneligible()) return
  if (!reusedNamedBlank && hasExistingBinding()) return

  const catalogTimeoutMs = options.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS
  const desired = await resolveDesiredSessionConfig(options, lastUsed, catalogTimeoutMs)

  if (options.isScheduleSession?.(createdSessionId) === true) return
  if (isNativeSessionIneligible()) return
  if (!reusedNamedBlank && hasExistingBinding()) return

  if (desired === 'dsh-default') {
    if (reusedNamedBlank && hasExistingBinding()) {
      const existing = options.registry.getSession(createdSessionId)
      if (existing.adapterId !== 'dsh' || existing.roleSlug !== undefined) {
        options.registry.clearSession(createdSessionId)
        options.selectExternalModelForSession(options.dshContext, createdSessionId, { adapterId: 'dsh' })
      }
    }
    return
  }

  if (reusedNamedBlank && hasExistingBinding()) {
    const existing = options.registry.getSession(createdSessionId)
    if (existing.adapterId === desired.adapterId
      && existing.roleSlug === desired.roleSlug
      && (desired.roleSlug === undefined || sameRoleSnapshot(existing.roleSnapshot, desired.roleSnapshot))) {
      return
    }
  }

  const saved = options.registry.setSession(createdSessionId, desired, { rememberPreference: false })
  options.selectExternalModelForSession(options.dshContext, createdSessionId, saved)
  options.onAutoBoundSession?.(createdSessionId)
}

async function resolveDesiredSessionConfig(
  options: InstallCreateAdapterBindingOptions,
  lastUsed: { readonly adapterId: string; readonly roleSlug?: string },
  catalogTimeoutMs: number,
): Promise<CodingNsCliSessionConfig | 'dsh-default'> {
  if (lastUsed.roleSlug !== undefined) {
    const roles = options.activeAgentRoles()
    if (roles === undefined) return 'dsh-default'
    const role = typeof roles.get === 'function'
      ? await roles.get(lastUsed.roleSlug)
      : (roles.getCached(lastUsed.roleSlug) ?? null)
    // Re-check module status after await in case agentRoles was disabled concurrently.
    if (options.activeAgentRoles() === undefined || role === null) return 'dsh-default'
    const adapterId = normalizeLastSessionAdapterId(role.adapterId)
    if (adapterId !== 'dsh') {
      if (!(await isExternalAdapterUsable(options.registry, adapterId, catalogTimeoutMs))) return 'dsh-default'
    }
    return {
      adapterId,
      ...(role.providerId?.trim() ? { providerId: role.providerId.trim() } : {}),
      ...(role.modelId?.trim() ? { modelId: role.modelId.trim() } : {}),
      ...(role.effortId?.trim() ? { effortId: role.effortId.trim() } : {}),
      ...(role.serviceTierId?.trim() ? { serviceTierId: role.serviceTierId.trim() } : {}),
      roleSlug: role.slug,
      roleSnapshot: createRoleSnapshot(role),
    }
  }

  const adapterId = normalizeLastSessionAdapterId(lastUsed.adapterId)
  if (adapterId === 'dsh') return 'dsh-default'
  if (!(await isExternalAdapterUsable(options.registry, adapterId, catalogTimeoutMs))) return 'dsh-default'
  return { adapterId, roleSlug: '' }
}

async function isExternalAdapterUsable(
  registry: CodingNsCliAdapterRegistry,
  adapterId: string,
  timeoutMs: number,
): Promise<boolean> {
  if (!registry.isEnabled(adapterId)) return false
  const initialCatalog = await registry.catalog()
  const initial = initialCatalog.find((item) => item.id === adapterId)
  if (initial !== undefined && initial.detectionState === 'ready') {
    return initial.enabled && initial.installed
  }
  const timeout = Math.max(0, timeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const catalogPromise = registry.catalogForUse([adapterId])
    // Prevent an unhandled rejection if the probe fails after the timeout wins the race.
    catalogPromise.catch(() => undefined)
    const outcome = await Promise.race([
      catalogPromise.then((catalog) => ({ kind: 'ready' as const, catalog })),
      new Promise<{ readonly kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeout)
        timer.unref?.()
      }),
    ])
    if (outcome.kind === 'timeout') {
      debugWarn('codingns4dsh: adapter detection timed out while applying last-used Agent; falling back to dsh', {
        adapterId,
        timeoutMs: timeout,
      })
      return false
    }
    const descriptor = outcome.catalog.find((item) => item.id === adapterId)
    return descriptor !== undefined && descriptor.enabled && descriptor.installed
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function readCreatedSessionId(value: unknown): string | undefined {
  const record = asRecord(value)
  if (typeof record?.sessionId === 'string' && record.sessionId.trim() !== '') {
    return record.sessionId.trim()
  }
  return undefined
}

async function hasExplicitNonDefaultAgentPreset(
  request: unknown,
  dshContext: CodingNsHostServices['dshContext'],
): Promise<boolean> {
  const raw = asRecord(request)?.agentPreset
  if (typeof raw !== 'string') return false
  const preset = raw.trim()
  if (preset === '') return false
  const defaultPresetId = await resolveDefaultAgentPresetId(dshContext)
  if (defaultPresetId !== undefined) return preset !== defaultPresetId
  return preset !== 'default' && preset !== 'standard'
}

async function resolveDefaultAgentPresetId(
  dshContext: CodingNsHostServices['dshContext'],
): Promise<string | undefined> {
  if (dshContext === undefined || typeof dshContext.get !== 'function') return undefined
  try {
    const presets = asRecord(dshContext.get('agentPresets'))
    const resolve = presets?.resolve
    if (typeof resolve !== 'function') return undefined
    const resolved = await Promise.resolve((resolve as (id: undefined) => unknown).call(presets, undefined))
    const id = asRecord(resolved)?.id
    return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined
  } catch {
    return undefined
  }
}

export function isNonBlankOrNonUserNativeSession(session: unknown): boolean {
  const record = asRecord(session)
  if (record === null) return false
  const header = asRecord(record.header)
  if (header?.origin === 'subagent') return true
  if (typeof header?.parentSession === 'string' && header.parentSession.trim() !== '') return true
  if (header?.isSeeded === true) return true
  const events = readSessionEvents(record)
  for (const event of events) {
    const type = asRecord(event)?.type
    if (type === 'turn/start' || type === 'turn/end' || type === 'user/message' || type === 'assistant/message') {
      return true
    }
  }
  const rows = asRecord(record.record)?.rows
  const rowMessages = asRecord(rows)?.messages
  if (Array.isArray(rowMessages) && rowMessages.length > 0) return true
  if (Array.isArray(record.messages) && record.messages.length > 0) return true
  if (Array.isArray(record.turns) && record.turns.length > 0) return true
  if (typeof record.turns === 'number' && record.turns > 0) return true
  return false
}

function readSessionEvents(record: Record<string, unknown>): readonly unknown[] {
  const snapshot = record.snapshotEvents
  if (typeof snapshot === 'function') {
    try {
      const result = (snapshot as () => unknown)()
      if (Array.isArray(result)) return result
    } catch {
      return []
    }
  }
  return Array.isArray(record.events) ? record.events : []
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}
