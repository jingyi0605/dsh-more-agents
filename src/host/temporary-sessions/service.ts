import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  readPersistenceLocationAdapter,
  readService,
  readWorkspaceEntityMainDirectory,
  type DshWorkspaceRegistryLike,
  type DshWorkspaceEntityLike,
} from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { CodingNsCliSessionConfig, CodingNsCliSessionRecord } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsSettings } from '../../shared/contracts/config.js'
import { parseVirtualSessionId } from '../../shared/contracts/peer-host.js'
import {
  TemporarySessionError,
  deriveTemporarySessionTitle,
  normalizeTemporarySessionTitle,
  type TemporarySessionCreateRequest,
  type TemporarySessionCreateResult,
  type TemporarySessionDeleteRequest,
  type TemporarySessionDeleteResult,
  type TemporarySessionExternalCleanupSummary,
  type TemporarySessionListRequest,
  type TemporarySessionListResult,
  type TemporarySessionNativeModelSelection,
  type TemporarySessionPromoteRequest,
  type TemporarySessionPromoteResult,
  type TemporarySessionRecord,
  type TemporarySessionUpdateRequest,
  type TemporarySessionUpdateResult,
} from '../../shared/contracts/temporary-session.js'
import { debugInfo, debugWarn } from '../../shared/debug.js'
import type { CodingNsNativeSessionBridge } from '../native-session-bridge.js'
import { ExternalSessionCleanupRegistry } from '../session-cleanup/external/registry.js'
import type { ExternalCleanupEnv } from '../session-cleanup/external/types.js'
import { runWithoutDefaultSessionAgent, runWithoutLastSessionAgentRecord } from '../session-agent-context.js'
import { FileTemporarySessionStore } from './store.js'

export interface TemporarySessionServiceOptions {
  readonly stateDirectory: string
  readonly store?: FileTemporarySessionStore
  readonly dshContext?: unknown
  readonly nativeSessions?: CodingNsNativeSessionBridge
  readonly readSettings?: () => CodingNsSettings | undefined
  readonly getCliSessionConfig?: (sessionId: string) => Promise<CodingNsCliSessionConfig | undefined>
  readonly setCliSessionConfig?: (sessionId: string, config: CodingNsCliSessionConfig) => Promise<CodingNsCliSessionConfig | undefined>
  readonly readCliSessionRecord?: (sessionId: string) => Promise<CodingNsCliSessionRecord | undefined>
  readonly deleteDshSession?: (
    sessionId: string,
    callerKey: string,
    signal?: AbortSignal,
  ) => Promise<'deleted' | 'queued_restart' | 'not_found'>
  readonly cancelActiveTurn?: (sessionId: string) => Promise<void>
  readonly externalCleanupRegistry?: ExternalSessionCleanupRegistry
  readonly externalCleanupEnv?: ExternalCleanupEnv
  readonly now?: () => number
}

interface SessionControllerLike {
  create?(request: { readonly workspaceId?: string; readonly cwd?: string; readonly sessionId?: string }): Promise<{ readonly sessionId: string }> | { readonly sessionId: string }
  rename?(request: { readonly sessionId: string; readonly title: string }): Promise<unknown> | unknown
  selectModel?(request: {
    readonly sessionId: string
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): Promise<unknown> | unknown
  cancel?(request: { readonly sessionId: string }): Promise<unknown> | unknown
}

interface WorkingDirectoryServiceLike {
  get?(session: unknown): unknown
}

/**
 * Host-side orchestrator for temporary sessions:
 * - Creates real DSH sessions anchored to a parent session's `cwd`
 * - Inherits enabled external Agent adapters or DSH native model selection
 * - Promotes temporary sessions into regular workspace sessions via `attachSession`
 * - Safely fences & deletes temporary sessions (reusing spec021 + spec025 external cleanup)
 * - Cascades cleanup when a parent session is permanently deleted
 */
export class TemporarySessionService {
  readonly store: FileTemporarySessionStore
  private readonly now: () => number
  private readonly externalCleanupRegistry: ExternalSessionCleanupRegistry
  private readonly externalCleanupEnv: ExternalCleanupEnv

  constructor(private readonly options: TemporarySessionServiceOptions) {
    this.now = options.now ?? Date.now
    this.store = options.store ?? new FileTemporarySessionStore({
      stateDirectory: options.stateDirectory,
      now: this.now,
    })
    this.externalCleanupRegistry = options.externalCleanupRegistry ?? new ExternalSessionCleanupRegistry()
    this.externalCleanupEnv = options.externalCleanupEnv ?? {}
  }

  isTemporarySession(sessionId: string): boolean {
    return this.store.isTemporarySession(sessionId)
  }

  async list(request: TemporarySessionListRequest = {}): Promise<TemporarySessionListResult> {
    await this.reconcileStaleEntries()
    const parentSessionId = readNonEmpty(request.parentSessionId)
    return this.store.list(parentSessionId)
  }

  async create(request: TemporarySessionCreateRequest): Promise<TemporarySessionCreateResult> {
    const parentSessionId = readNonEmpty(request?.parentSessionId)
    const clientId = readNonEmpty(request?.clientId)
    const selectedText = typeof request?.selectedText === 'string' ? request.selectedText.trim() : ''
    if (parentSessionId === undefined || clientId === undefined || selectedText === '') {
      throw new TemporarySessionError(
        'TEMP_SESSION_INVALID_INPUT',
        'parentSessionId, clientId, and non-empty selectedText are required',
      )
    }
    if (parseVirtualSessionId(parentSessionId) !== null) {
      throw new TemporarySessionError(
        'TEMP_SESSION_REMOTE_UNSUPPORTED',
        'Temporary sessions are not supported for remote PeerHost sessions in Phase 1',
      )
    }

    const parentAsTemp = await this.store.get(parentSessionId)
    if (parentAsTemp !== undefined) {
      throw new TemporarySessionError(
        'TEMP_SESSION_NESTING_FORBIDDEN',
        'Temporary sessions cannot spawn nested temporary sessions',
      )
    }

    const existing = await this.store.findByClientId(parentSessionId, clientId)
    if (existing !== undefined) {
      const inheritedConfig = await this.readEffectiveConfig(existing.sessionId)
      return { record: existing, duplicate: true, inheritedConfig }
    }

    const resolvedParent = this.resolveParentLocation(parentSessionId)
    if (resolvedParent === undefined) {
      throw new TemporarySessionError(
        'TEMP_SESSION_PARENT_NOT_FOUND',
        `Parent session "${parentSessionId}" was not found or has no working directory`,
      )
    }

    const controller = this.resolveSessionController()
    if (typeof controller?.create !== 'function') {
      throw new TemporarySessionError(
        'TEMP_SESSION_CREATE_FAILED',
        'DSH sessionController.create is unavailable on this Host',
      )
    }

    let tempSessionId: string
    try {
      // Bind to the parent's workspace when available (DSH accepts `workspaceId` OR `cwd`, never both),
      // so workspace files, permissions, tools, and `@` references match the parent session.
      const createRequest = resolvedParent.workspaceId !== undefined
        ? { workspaceId: resolvedParent.workspaceId }
        : { cwd: resolvedParent.cwd }
      const created = await runWithoutDefaultSessionAgent(() => controller.create!(createRequest))
      tempSessionId = readNonEmpty(created?.sessionId) ?? ''
      if (tempSessionId === '' || tempSessionId === parentSessionId) {
        throw new Error('sessionController.create returned an invalid sessionId')
      }
    } catch (error) {
      throw new TemporarySessionError(
        'TEMP_SESSION_CREATE_FAILED',
        `Failed to create DSH temporary session: ${messageOf(error)}`,
      )
    }

    const { inheritedConfig, inheritedNativeModel } = await this.inheritParentAgentConfig(
      parentSessionId,
      tempSessionId,
      controller,
    )

    const title = normalizeTemporarySessionTitle(request.title)
      ?? deriveTemporarySessionTitle(selectedText)
    const timestamp = this.now()
    const record: TemporarySessionRecord = {
      sessionId: tempSessionId,
      parentSessionId,
      ...(resolvedParent.workspaceId === undefined ? {} : { workspaceId: resolvedParent.workspaceId }),
      cwd: resolvedParent.cwd,
      title,
      clientId,
      isOpen: true,
      inheritedAdapterId: inheritedConfig.adapterId,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    try {
      const inserted = await this.store.insertIdempotent(record)
      if (inserted.duplicate && inserted.record.sessionId !== tempSessionId) {
        // Concurrent duplicate with same clientId won the race: clean up our unused blank DSH session.
        await this.options.deleteDshSession?.(tempSessionId, 'local-owner').catch(() => undefined)
        const existingConfig = await this.readEffectiveConfig(inserted.record.sessionId)
        return { record: inserted.record, duplicate: true, inheritedConfig: existingConfig }
      }
      // Best-effort sync initial title to DSH session metadata.
      if (typeof controller.rename === 'function') {
        await runBestEffort(() => controller.rename!({ sessionId: tempSessionId, title }))
      }
      debugInfo('codingns4dsh: temporary session created', {
        sessionId: tempSessionId,
        parentSessionId,
        adapterId: inheritedConfig.adapterId,
      })
      return {
        record: inserted.record,
        duplicate: false,
        inheritedConfig,
        ...(inheritedNativeModel === undefined ? {} : { inheritedNativeModel }),
      }
    } catch (error) {
      await this.options.deleteDshSession?.(tempSessionId, 'local-owner').catch(() => undefined)
      throw new TemporarySessionError(
        'TEMP_SESSION_CREATE_FAILED',
        `Failed to persist temporary session record: ${messageOf(error)}`,
      )
    }
  }

  async update(request: TemporarySessionUpdateRequest): Promise<TemporarySessionUpdateResult> {
    const sessionId = readNonEmpty(request?.sessionId)
    if (sessionId === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_INVALID_INPUT', 'sessionId is required')
    }
    const existing = await this.store.get(sessionId)
    if (existing === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_NOT_FOUND', `Temporary session "${sessionId}" not found`)
    }
    if (existing.deletingAt !== undefined) {
      throw new TemporarySessionError('TEMP_SESSION_DELETING', `Temporary session "${sessionId}" is being deleted`)
    }

    let nextTitle: string | undefined
    if (request.title !== undefined) {
      nextTitle = normalizeTemporarySessionTitle(request.title)
      if (nextTitle === undefined) {
        throw new TemporarySessionError('TEMP_SESSION_INVALID_INPUT', 'title must be non-empty')
      }
    }
    if (nextTitle === undefined && request.isOpen === undefined) {
      return { record: existing }
    }

    const updated = await this.store.update(sessionId, {
      ...(nextTitle === undefined ? {} : { title: nextTitle }),
      ...(request.isOpen === undefined ? {} : { isOpen: request.isOpen }),
    })
    if (updated === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_NOT_FOUND', `Temporary session "${sessionId}" not found`)
    }
    if (nextTitle !== undefined) {
      const controller = this.resolveSessionController()
      if (typeof controller?.rename === 'function') {
        await runBestEffort(() => controller.rename!({ sessionId, title: nextTitle }))
      }
    }
    return { record: updated }
  }

  /**
   * Promote a temporary session into a regular workspace session without migrating messages:
   * attaches the existing DSH `sessionId` to the resolved workspace, syncs title, and removes
   * the record from `temporary-sessions.json`.
   */
  async promote(request: TemporarySessionPromoteRequest): Promise<TemporarySessionPromoteResult> {
    const sessionId = readNonEmpty(request?.sessionId)
    if (sessionId === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_INVALID_INPUT', 'sessionId is required')
    }
    const existing = await this.store.get(sessionId)
    if (existing === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_NOT_FOUND', `Temporary session "${sessionId}" not found`)
    }
    if (existing.deletingAt !== undefined) {
      throw new TemporarySessionError('TEMP_SESSION_DELETING', `Temporary session "${sessionId}" is being deleted`)
    }

    const workspaceRegistry = readWorkspaceListRegistry(this.options.dshContext)
    if (workspaceRegistry === undefined) {
      throw new TemporarySessionError(
        'TEMP_SESSION_WORKSPACE_NOT_FOUND',
        'DSH workspaceRegistry is unavailable on this Host',
      )
    }

    const targetWorkspace = resolveTargetWorkspaceForPromotion(
      workspaceRegistry,
      existing,
      readNonEmpty(request.workspaceId),
    )
    if (targetWorkspace === undefined) {
      throw new TemporarySessionError(
        'TEMP_SESSION_WORKSPACE_NOT_FOUND',
        'No available workspace was found to attach this temporary session',
      )
    }

    if (!targetWorkspace.sessionIds.includes(sessionId)) {
      if (typeof targetWorkspace.attachSession !== 'function') {
        throw new TemporarySessionError(
          'TEMP_SESSION_PROMOTE_FAILED',
          `Workspace "${targetWorkspace.id}" does not support attaching sessions`,
        )
      }
      try {
        await targetWorkspace.attachSession(sessionId)
      } catch (error) {
        throw new TemporarySessionError(
          'TEMP_SESSION_PROMOTE_FAILED',
          `Failed to attach session to workspace "${targetWorkspace.id}": ${messageOf(error)}`,
        )
      }
    }

    const controller = this.resolveSessionController()
    if (typeof controller?.rename === 'function') {
      await runBestEffort(() => controller.rename!({ sessionId, title: existing.title }))
    }

    await this.store.remove(sessionId)
    debugInfo('codingns4dsh: temporary session promoted', {
      sessionId,
      parentSessionId: existing.parentSessionId,
      workspaceId: targetWorkspace.id,
    })
    return {
      sessionId,
      workspaceId: targetWorkspace.id,
      title: existing.title,
    }
  }

  async delete(
    request: TemporarySessionDeleteRequest,
    callerKey = 'local-owner',
    signal?: AbortSignal,
  ): Promise<TemporarySessionDeleteResult> {
    const sessionId = readNonEmpty(request?.sessionId)
    if (sessionId === undefined) {
      throw new TemporarySessionError('TEMP_SESSION_INVALID_INPUT', 'sessionId is required')
    }
    const existing = await this.store.get(sessionId)
    if (existing === undefined) {
      return { sessionId, status: 'already_deleted' }
    }

    // Fence writes immediately so concurrent edits/opens stop seeing this session.
    await this.store.markDeleting(sessionId)

    // Capture external CLI record BEFORE DSH deletion removes the cliSessions index entry.
    const externalRecord = await this.options.readCliSessionRecord?.(sessionId).catch(() => undefined)

    await this.cancelSessionTurn(sessionId)

    let deletionOutcome: 'deleted' | 'queued_restart' | 'not_found' = 'not_found'
    if (this.options.deleteDshSession !== undefined) {
      try {
        deletionOutcome = await this.options.deleteDshSession(sessionId, callerKey, signal)
      } catch (error) {
        throw new TemporarySessionError(
          'TEMP_SESSION_DELETE_FAILED',
          `Failed to delete temporary session "${sessionId}": ${messageOf(error)}`,
        )
      }
    }

    if (deletionOutcome === 'queued_restart') {
      debugInfo('codingns4dsh: temporary session queued for restart deletion', {
        sessionId,
        parentSessionId: existing.parentSessionId,
      })
      return { sessionId, status: 'queued_restart' }
    }

    const externalCleanup = await this.cleanupExternalSession(externalRecord, existing.cwd, signal)
    await this.store.remove(sessionId)
    debugInfo('codingns4dsh: temporary session deleted', {
      sessionId,
      parentSessionId: existing.parentSessionId,
      externalCleanup: externalCleanup?.status,
    })
    return {
      sessionId,
      status: 'deleted',
      ...(externalCleanup === undefined ? {} : { externalCleanup }),
    }
  }

  /** Cascade-delete all unpromoted temporary sessions belonging to a permanently deleted parent session. */
  async cascadeDeleteByParent(
    parentSessionId: string,
    callerKey = 'local-owner',
    signal?: AbortSignal,
  ): Promise<readonly TemporarySessionDeleteResult[]> {
    const trimmed = readNonEmpty(parentSessionId)
    if (trimmed === undefined) return []
    const children = await this.store.listByParent(trimmed)
    const results: TemporarySessionDeleteResult[] = []
    for (const child of children) {
      try {
        results.push(await this.delete({ sessionId: child.sessionId }, callerKey, signal))
      } catch (error) {
        debugWarn('codingns4dsh: cascade delete of child temporary session failed', {
          sessionId: child.sessionId,
          parentSessionId: trimmed,
          error: messageOf(error),
        })
      }
    }
    return results
  }

  private async inheritParentAgentConfig(
    parentSessionId: string,
    tempSessionId: string,
    controller: SessionControllerLike,
  ): Promise<{
    readonly inheritedConfig: CodingNsCliSessionConfig
    readonly inheritedNativeModel?: TemporarySessionNativeModelSelection
  }> {
    const settings = this.options.readSettings?.()
    const parentConfig = await this.options.getCliSessionConfig?.(parentSessionId).catch(() => undefined)
    const adapterId = parentConfig?.adapterId ?? 'dsh'
    const adapterEnabled = adapterId === 'dsh' || settings?.agentAdapters?.[adapterId] !== false

    if (parentConfig !== undefined && adapterId !== 'dsh' && adapterEnabled && this.options.setCliSessionConfig !== undefined) {
      const candidate: CodingNsCliSessionConfig = {
        adapterId,
        ...(parentConfig.modelId === undefined ? {} : { modelId: parentConfig.modelId }),
        ...(parentConfig.effortId === undefined ? {} : { effortId: parentConfig.effortId }),
        ...(parentConfig.serviceTierId === undefined ? {} : { serviceTierId: parentConfig.serviceTierId }),
        ...(parentConfig.nativeApprovalMode === undefined ? {} : { nativeApprovalMode: parentConfig.nativeApprovalMode }),
        ...(parentConfig.translationEnabled === undefined ? {} : { translationEnabled: parentConfig.translationEnabled }),
        ...(parentConfig.roleSlug === undefined ? {} : { roleSlug: parentConfig.roleSlug }),
        ...(parentConfig.roleSnapshot === undefined ? {} : { roleSnapshot: parentConfig.roleSnapshot }),
      }
      try {
        const saved = await runWithoutLastSessionAgentRecord(() => this.options.setCliSessionConfig!(tempSessionId, candidate))
        return { inheritedConfig: saved ?? candidate }
      } catch (error) {
        debugWarn('codingns4dsh: failed to inherit external adapter for temporary session, falling back to DSH', {
          parentSessionId,
          tempSessionId,
          adapterId,
          error: messageOf(error),
        })
      }
    }

    // DSH native mode (either parent is DSH, or parent's external adapter was disabled / rejected).
    const nativeFallbackConfig: CodingNsCliSessionConfig = {
      adapterId: 'dsh',
      ...(parentConfig?.translationEnabled === undefined ? {} : { translationEnabled: parentConfig.translationEnabled }),
      ...(parentConfig?.roleSlug === undefined ? {} : { roleSlug: parentConfig.roleSlug }),
      ...(parentConfig?.roleSnapshot === undefined ? {} : { roleSnapshot: parentConfig.roleSnapshot }),
    }
    if (this.options.setCliSessionConfig !== undefined
      && (nativeFallbackConfig.translationEnabled !== undefined || nativeFallbackConfig.roleSlug !== undefined)) {
      await runWithoutLastSessionAgentRecord(() => this.options.setCliSessionConfig!(tempSessionId, nativeFallbackConfig)).catch(() => undefined)
    }

    const nativeModel = this.options.nativeSessions?.modelSelection?.(parentSessionId)
    if (nativeModel !== undefined && typeof controller.selectModel === 'function') {
      await runBestEffort(() => controller.selectModel!({
        sessionId: tempSessionId,
        provider: nativeModel.provider,
        model: nativeModel.model,
        ...(nativeModel.reasoningEffort === undefined ? {} : { reasoningEffort: nativeModel.reasoningEffort }),
      }))
    }
    return {
      inheritedConfig: nativeFallbackConfig,
      ...(nativeModel === undefined ? {} : { inheritedNativeModel: nativeModel }),
    }
  }

  private async readEffectiveConfig(sessionId: string): Promise<CodingNsCliSessionConfig> {
    const config = await this.options.getCliSessionConfig?.(sessionId).catch(() => undefined)
    return config ?? { adapterId: 'dsh' }
  }

  private resolveParentLocation(parentSessionId: string): { readonly cwd: string; readonly workspaceId?: string } | undefined {
    const workspaceRegistry = readWorkspaceListRegistry(this.options.dshContext)
    const owningWorkspace = workspaceRegistry?.list().find((ws) => ws.sessionIds.includes(parentSessionId))
    const liveSession = this.options.nativeSessions?.get(parentSessionId)

    // 1. Live workingDirectory service expects the live DSH Session object (not a string ID).
    if (liveSession !== undefined) {
      const workingDirService = readService(this.options.dshContext, 'workingDirectory') as WorkingDirectoryServiceLike | undefined
      if (typeof workingDirService?.get === 'function') {
        try {
          const dynamicCwd = readNonEmpty(workingDirService.get(liveSession))
          if (dynamicCwd !== undefined) {
            return {
              cwd: dynamicCwd,
              ...(owningWorkspace === undefined ? {} : { workspaceId: owningWorkspace.id }),
            }
          }
        } catch {
          // Projection may not be initialized yet; fall back to header.cwd or workspace directory.
        }
      }

      // 2. Live DSH session header.cwd.
      const headerCwd = readSessionHeaderCwd(liveSession)
      if (headerCwd !== undefined) {
        return {
          cwd: headerCwd,
          ...(owningWorkspace === undefined ? {} : { workspaceId: owningWorkspace.id }),
        }
      }
    }

    // 3. Owning workspace main directory (supports DSH 0.4.0+ environments & 0.3.x path).
    if (owningWorkspace !== undefined && workspaceRegistry !== undefined) {
      const wsDir = readNonEmpty(readWorkspaceEntityMainDirectory(workspaceRegistry, owningWorkspace))
      if (wsDir !== undefined) {
        return { cwd: wsDir, workspaceId: owningWorkspace.id }
      }
    }
    return undefined
  }

  private resolveSessionController(): SessionControllerLike | undefined {
    const fromBridge = this.options.nativeSessions?.controller as SessionControllerLike | undefined
    if (fromBridge !== undefined) return fromBridge
    return readService(this.options.dshContext, 'sessionController') as SessionControllerLike | undefined
  }

  private async cancelSessionTurn(sessionId: string): Promise<void> {
    if (this.options.cancelActiveTurn !== undefined) {
      await runBestEffort(() => this.options.cancelActiveTurn!(sessionId))
      return
    }
    const controller = this.resolveSessionController()
    if (typeof controller?.cancel === 'function') {
      // DSH `sessionController.cancel` is synchronous (`SessionCancelValue`), not a Promise.
      await runBestEffort(() => controller.cancel!({ sessionId }))
    }
  }

  private async cleanupExternalSession(
    record: CodingNsCliSessionRecord | undefined,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<TemporarySessionExternalCleanupSummary | undefined> {
    if (record === undefined || record.adapterId === 'dsh') return undefined
    const providerSessionId = readNonEmpty(record.providerSessionId)
    if (providerSessionId === undefined) {
      return { status: 'skipped', reason: 'External adapter session has not been initialized yet' }
    }
    const handler = this.externalCleanupRegistry.get(record.adapterId)
    if (handler === undefined) {
      return { status: 'skipped', reason: `No cleanup handler registered for adapter "${record.adapterId}"` }
    }
    const target = {
      adapterId: record.adapterId,
      providerSessionId,
      ...(cwd === '' ? {} : { cwd }),
    }
    const scratchDir = join(this.options.stateDirectory, '.temp-session-external-cleanup', randomUUID())
    try {
      const inspected = await handler.inspect(target, {
        now: this.now(),
        env: this.externalCleanupEnv,
        ...(signal === undefined ? {} : { signal }),
      })
      if (inspected.action === 'none' || inspected.action === 'missing') {
        return { status: 'skipped', ...(inspected.reason === undefined ? {} : { reason: inspected.reason }) }
      }
      if (inspected.action === 'dsh-only') {
        return { status: 'skipped', ...(inspected.reason === undefined ? {} : { reason: inspected.reason }) }
      }
      const externalTrashDir = join(scratchDir, 'external')
      await mkdir(externalTrashDir, { recursive: true })
      const manifest = await handler.moveToTrash({
        target,
        externalTrashDir,
        trashEntryDir: scratchDir,
        now: this.now(),
        env: this.externalCleanupEnv,
        ...(signal === undefined ? {} : { signal }),
      })
      if (typeof handler.purgePermanent === 'function') {
        await handler.purgePermanent({
          manifest,
          env: this.externalCleanupEnv,
          ...(signal === undefined ? {} : { signal }),
        })
      }
      return { status: 'deleted' }
    } catch (error) {
      debugWarn('codingns4dsh: external CLI cleanup failed for deleted temporary session', {
        adapterId: record.adapterId,
        error: messageOf(error),
      })
      return { status: 'failed', reason: messageOf(error) }
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async reconcileStaleEntries(): Promise<void> {
    const location = readPersistenceLocationAdapter(this.options.dshContext)
    if (location === undefined) return
    await this.store.pruneMissing(async (sessionId) => {
      if (this.options.nativeSessions?.get(sessionId) !== undefined) return true
      const sessionDir = join(location.root, sessionId)
      try {
        await lstat(sessionDir)
        return true
      } catch (error) {
        return !isEnoent(error)
      }
    })
  }
}

function readWorkspaceListRegistry(context: unknown): DshWorkspaceRegistryLike | undefined {
  const registry = readService(context, 'workspaceRegistry')
  if (typeof registry !== 'object' || registry === null) return undefined
  return typeof (registry as { list?: unknown }).list === 'function'
    ? registry as DshWorkspaceRegistryLike
    : undefined
}

function resolveTargetWorkspaceForPromotion(
  registry: DshWorkspaceRegistryLike,
  record: TemporarySessionRecord,
  explicitWorkspaceId: string | undefined,
): DshWorkspaceEntityLike | undefined {
  const workspaces = registry.list()
  if (workspaces.length === 0) return undefined
  if (explicitWorkspaceId !== undefined) {
    const explicit = workspaces.find((ws) => ws.id === explicitWorkspaceId)
    if (explicit !== undefined) return explicit
  }
  const byParent = workspaces.find((ws) => ws.sessionIds.includes(record.parentSessionId))
  if (byParent !== undefined) return byParent
  if (record.workspaceId !== undefined) {
    const byRecordedId = workspaces.find((ws) => ws.id === record.workspaceId)
    if (byRecordedId !== undefined) return byRecordedId
  }
  const byCwd = workspaces.find((ws) => readWorkspaceEntityMainDirectory(registry, ws) === record.cwd)
  if (byCwd !== undefined) return byCwd
  if (registry.defaultWorkspaceId !== undefined) {
    const byDefault = workspaces.find((ws) => ws.id === registry.defaultWorkspaceId)
    if (byDefault !== undefined) return byDefault
  }
  return workspaces[0]
}

function readSessionHeaderCwd(session: unknown): string | undefined {
  if (typeof session !== 'object' || session === null) return undefined
  const header = Reflect.get(session, 'header')
  if (typeof header !== 'object' || header === null) return undefined
  return readNonEmpty(Reflect.get(header, 'cwd'))
}

function readNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

async function runBestEffort(fn: () => unknown): Promise<void> {
  try {
    await Promise.resolve(fn())
  } catch {
    // Best-effort DSH controller call (handles both synchronous throws and rejected promises).
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}
