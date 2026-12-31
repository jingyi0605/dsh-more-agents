import type {
  TemporarySessionCreateResult,
  TemporarySessionDeleteResult,
  TemporarySessionListResult,
  TemporarySessionPromoteResult,
  TemporarySessionRecord,
} from '../../shared/contracts/temporary-session.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { callCodingNsRpcResult } from '../rpc-call.js'
import { publishSessionSelection, removeSessionAdapter } from '../session-adapter-cache.js'

export interface TemporarySessionClientSnapshot {
  readonly items: readonly TemporarySessionRecord[]
  readonly allHiddenSessionIds: readonly string[]
  readonly loaded: boolean
}

const EMPTY_ITEMS: readonly TemporarySessionRecord[] = []
const EMPTY_IDS: readonly string[] = []

/**
 * Client-side store for temporary sessions, shared by:
 * - the left-sidebar `workspaces.list` hidden-session filter
 * - the message text-selection floating popover
 * - the parent composer switcher capsule (`conversation.input.dock`)
 * - the right-sidebar temporary session tab pane
 */
export class TemporarySessionClientStore {
  private snapshot: TemporarySessionClientSnapshot = {
    items: EMPTY_ITEMS,
    allHiddenSessionIds: EMPTY_IDS,
    loaded: false,
  }
  private byId = new Map<string, TemporarySessionRecord>()
  private hiddenSet = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private inFlightRefresh: Promise<void> | undefined

  constructor(private readonly rpc: CodingNsRpcClient) {}

  readonly getSnapshot = (): TemporarySessionClientSnapshot => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getById(sessionId: string): TemporarySessionRecord | undefined {
    return this.byId.get(sessionId)
  }

  isTemporarySession(sessionId: string): boolean {
    return this.byId.has(sessionId)
  }

  readonly isHiddenSession = (sessionId: string): boolean => this.hiddenSet.has(sessionId)

  listForParent(parentSessionId: string): readonly TemporarySessionRecord[] {
    return this.snapshot.items.filter((item) => item.parentSessionId === parentSessionId)
  }

  async refresh(): Promise<void> {
    if (this.inFlightRefresh !== undefined) return this.inFlightRefresh
    const job = (async () => {
      const result = await callCodingNsRpcResult(
        this.rpc,
        'temporarySessions/list',
        { includeHiddenIds: true },
      )
      if (!result.ok) return
      const payload = result.value as TemporarySessionListResult | undefined
      const items = Array.isArray(payload?.items) ? payload.items : []
      const hidden = Array.isArray(payload?.allHiddenSessionIds)
        ? payload.allHiddenSessionIds
        : items.map((item) => item.sessionId)
      this.replaceAll(items, hidden)
    })()
    this.inFlightRefresh = job
    try {
      await job
    } finally {
      if (this.inFlightRefresh === job) this.inFlightRefresh = undefined
    }
  }

  async create(input: {
    readonly parentSessionId: string
    readonly selectedText: string
    readonly clientId: string
    readonly title?: string
  }): Promise<{ readonly ok: true; readonly value: TemporarySessionCreateResult } | { readonly ok: false; readonly message: string }> {
    const result = await callCodingNsRpcResult(
      this.rpc,
      'temporarySessions/create',
      input,
    )
    if (!result.ok) {
      return { ok: false, message: result.error.message }
    }
    const created = result.value as TemporarySessionCreateResult
    this.upsert(created.record)
    // Pre-populate adapter selection cache so the rightbar composer immediately shows the inherited Agent.
    if (created.inheritedConfig?.adapterId) {
      publishSessionSelection(
        created.record.sessionId,
        created.inheritedConfig.adapterId,
        created.inheritedConfig.roleSnapshot ?? null,
      )
    }
    return { ok: true, value: created }
  }

  async update(input: {
    readonly sessionId: string
    readonly title?: string
    readonly isOpen?: boolean
  }): Promise<{ readonly ok: true; readonly record: TemporarySessionRecord } | { readonly ok: false; readonly message: string }> {
    const result = await callCodingNsRpcResult(
      this.rpc,
      'temporarySessions/update',
      input,
    )
    if (!result.ok) {
      return { ok: false, message: result.error.message }
    }
    const updated = result.value as { readonly record: TemporarySessionRecord }
    this.upsert(updated.record)
    return { ok: true, record: updated.record }
  }

  async promote(input: {
    readonly sessionId: string
    readonly workspaceId?: string
  }): Promise<{ readonly ok: true; readonly value: TemporarySessionPromoteResult } | { readonly ok: false; readonly message: string }> {
    const result = await callCodingNsRpcResult(
      this.rpc,
      'temporarySessions/promote',
      input,
    )
    if (!result.ok) {
      return { ok: false, message: result.error.message }
    }
    this.removeCompletely(input.sessionId)
    return { ok: true, value: result.value as TemporarySessionPromoteResult }
  }

  async delete(sessionId: string): Promise<{ readonly ok: true; readonly value: TemporarySessionDeleteResult } | { readonly ok: false; readonly message: string }> {
    const result = await callCodingNsRpcResult(
      this.rpc,
      'temporarySessions/delete',
      { sessionId },
    )
    if (!result.ok) {
      return { ok: false, message: result.error.message }
    }
    const deleted = result.value as TemporarySessionDeleteResult
    if (deleted.status === 'queued_restart') {
      // Remove from visible list, keep hidden in sidebar until restart replay completes.
      this.hideAndRemoveVisible(sessionId)
    } else {
      this.removeCompletely(sessionId)
    }
    removeSessionAdapter(sessionId)
    return { ok: true, value: deleted }
  }

  private replaceAll(items: readonly TemporarySessionRecord[], hiddenIds: readonly string[]): void {
    const sorted = [...items].sort((left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt)
    const nextById = new Map<string, TemporarySessionRecord>()
    const nextHidden = new Set<string>(hiddenIds)
    for (const item of sorted) {
      nextById.set(item.sessionId, item)
      nextHidden.add(item.sessionId)
    }
    this.byId = nextById
    this.hiddenSet = nextHidden
    this.snapshot = {
      items: sorted,
      allHiddenSessionIds: [...nextHidden],
      loaded: true,
    }
    this.notify()
  }

  private upsert(record: TemporarySessionRecord): void {
    const nextItems = [
      record,
      ...this.snapshot.items.filter((item) => item.sessionId !== record.sessionId),
    ].sort((left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt)
    const nextHidden = new Set(this.hiddenSet)
    nextHidden.add(record.sessionId)
    this.replaceAll(nextItems, [...nextHidden])
  }

  private hideAndRemoveVisible(sessionId: string): void {
    const nextItems = this.snapshot.items.filter((item) => item.sessionId !== sessionId)
    const nextHidden = new Set(this.hiddenSet)
    nextHidden.add(sessionId)
    this.replaceAll(nextItems, [...nextHidden])
  }

  private removeCompletely(sessionId: string): void {
    const nextItems = this.snapshot.items.filter((item) => item.sessionId !== sessionId)
    const nextHidden = new Set(this.hiddenSet)
    nextHidden.delete(sessionId)
    this.replaceAll(nextItems, [...nextHidden])
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* ignore subscriber error */ }
    }
  }
}
