import { readFile } from 'node:fs/promises'
import { readService, readWorkspaceCleanupAdapter } from '../../dsh-capabilities/host/session-deletion-adapter.js'
import { fromCliProviderId } from '../../shared/cli-provider-route.js'
import type { CodingNsCliAdapterId } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsNativeSessionBridge } from '../native-session-bridge.js'
import { decodeZstdLog } from '../session-changes.js'
import { KNOWN_CLI_ADAPTER_IDS } from './legacy-session-adapter.js'
import type { CodingNsCliSessionStore } from './session-store.js'

const DEFAULT_SYNC_BUDGET_MS = 1_500
const DEFAULT_CONCURRENCY = 4
const MAX_PARENT_CHAIN_DEPTH = 4

export interface ArchivedSessionAdapterBackfillOptions {
  readonly dshContext: unknown
  readonly nativeSessions?: Pick<CodingNsNativeSessionBridge, 'get'> | undefined
  readonly sessionStore: CodingNsCliSessionStore
  readonly syncBudgetMs?: number
  readonly concurrency?: number
}

export interface ArchivedSessionAdapterBackfill {
  /** Schedule a non-blocking backfill pass for any archived sessions missing from `sessionStore`. */
  schedule(): void
  /**
   * Ensure missing archived sessions are being inspected and wait up to `syncBudgetMs`
   * (or `signal` abort) before returning. Returns immediately when there is no pending work.
   */
  syncNow(signal?: AbortSignal): Promise<void>
  /** Forget a deleted session so a reused ID could be inspected again if needed. */
  forget(sessionId: string): void
  dispose(): void
}

interface PassiveSessionSnapshot {
  readonly id: string
  readonly header?: Record<string, unknown>
  readonly events: readonly unknown[]
}

/**
 * Passively recovers external Agent adapter bindings for archived DSH sessions
 * whose `cli-sessions.json` records were previously wiped on memory eviction.
 *
 * Reads only `workspaceRegistry.archivedSessionIds` that are absent from
 * `sessionStore`, inspects each missing ID at most once per Host lifetime via
 * read-only `sessionQuery` or persisted `.jsonl`/`.jsonl.zstd` logs (never
 * activating live sessions or opening write leases), and persists recovered
 * bindings back into `sessionStore` with `status: 'archived'`.
 */
export function createArchivedSessionAdapterBackfill(
  options: ArchivedSessionAdapterBackfillOptions,
): ArchivedSessionAdapterBackfill {
  const { dshContext, nativeSessions, sessionStore } = options
  const syncBudgetMs = Math.max(0, options.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS)
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  const inspected = new Set<string>()
  const queued = new Set<string>()
  const pendingQueue: string[] = []
  let inFlight: Promise<void> | undefined
  let disposed = false

  const collectArchivedIds = (): readonly string[] => {
    const registry = readWorkspaceCleanupAdapter(dshContext)
    const raw = registry?.archivedSessionIds
    if (!Array.isArray(raw) || raw.length === 0) return []
    const unique: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      unique.push(id)
    }
    return unique
  }

  const enqueueMissing = (): boolean => {
    if (disposed || dshContext === undefined || dshContext === null) return false
    const archivedIds = collectArchivedIds()
    if (archivedIds.length === 0) return false
    let added = false
    for (const sessionId of archivedIds) {
      if (sessionStore.get(sessionId) !== undefined || inspected.has(sessionId) || queued.has(sessionId)) continue
      queued.add(sessionId)
      pendingQueue.push(sessionId)
      added = true
    }
    return added || pendingQueue.length > 0
  }

  const inspectOne = async (sessionId: string, archivedSet: ReadonlySet<string>): Promise<void> => {
    if (disposed || sessionStore.get(sessionId) !== undefined) {
      inspected.add(sessionId)
      return
    }
    try {
      const chain = await loadPassiveSessionChain(dshContext, nativeSessions, sessionStore, sessionId)
      if (disposed || chain.length === 0) return
      const existingBefore = new Set<string>()
      for (const entry of chain) {
        const entryId = readSessionIdentity(entry)
        if (entryId !== undefined && sessionStore.get(entryId) !== undefined) existingBefore.add(entryId)
      }
      sessionStore.migrateLegacySessions(chain)
      if (sessionStore.get(sessionId) === undefined) {
        const target = chain[0]
        const fallbackAdapter = target === undefined ? undefined : resolveLatestExplicitCliAdapter(target)
        if (fallbackAdapter !== undefined) {
          const header = isRecord(target) && isRecord(target.header) ? target.header : undefined
          const cwd = typeof header?.cwd === 'string' && header.cwd.trim() !== '' ? header.cwd.trim() : undefined
          sessionStore.upsert(sessionId, {
            adapterId: fallbackAdapter,
            ...(cwd === undefined ? {} : { cwd }),
            status: 'archived',
          })
        }
      }
      for (const entry of chain) {
        const entryId = readSessionIdentity(entry)
        if (entryId === undefined || existingBefore.has(entryId)) continue
        if (archivedSet.has(entryId) && sessionStore.get(entryId) !== undefined) {
          sessionStore.archive(entryId)
        }
      }
    } catch {
      // A corrupt or unreadable archived log must never break adapter-map responses.
    } finally {
      if (!disposed) inspected.add(sessionId)
    }
  }

  const ensureRunning = (): Promise<void> | undefined => {
    enqueueMissing()
    if (inFlight !== undefined) return inFlight
    if (pendingQueue.length === 0 || disposed) return undefined

    const run = async (): Promise<void> => {
      while (!disposed && pendingQueue.length > 0) {
        const archivedSet = new Set(collectArchivedIds())
        const batch = pendingQueue.splice(0, pendingQueue.length)
        let cursor = 0
        const workerCount = Math.min(concurrency, batch.length)
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (!disposed) {
            const index = cursor
            cursor += 1
            if (index >= batch.length) return
            const sessionId = batch[index]!
            queued.delete(sessionId)
            await inspectOne(sessionId, archivedSet)
            await yieldTurn()
          }
        }))
        if (!disposed) enqueueMissing()
      }
    }

    inFlight = run().finally(() => {
      inFlight = undefined
      if (!disposed && pendingQueue.length > 0) {
        void ensureRunning()
      }
    })
    return inFlight
  }

  return {
    schedule(): void {
      void ensureRunning()
    },
    async syncNow(signal?: AbortSignal): Promise<void> {
      const running = ensureRunning()
      if (running === undefined || signal?.aborted === true) return
      if (syncBudgetMs === 0) return
      await waitWithBudget(running, syncBudgetMs, signal)
    },
    forget(sessionId: string): void {
      inspected.delete(sessionId)
      queued.delete(sessionId)
    },
    dispose(): void {
      disposed = true
      pendingQueue.length = 0
      queued.clear()
    },
  }
}

async function loadPassiveSessionChain(
  dshContext: unknown,
  nativeSessions: Pick<CodingNsNativeSessionBridge, 'get'> | undefined,
  sessionStore: CodingNsCliSessionStore,
  sessionId: string,
): Promise<unknown[]> {
  const chain: unknown[] = []
  const visited = new Set<string>()
  let currentId: string | undefined = sessionId
  for (let depth = 0; depth <= MAX_PARENT_CHAIN_DEPTH && currentId !== undefined; depth += 1) {
    if (visited.has(currentId)) break
    visited.add(currentId)
    const snapshot = await readPassiveSessionSnapshot(dshContext, nativeSessions, currentId)
    if (snapshot === undefined) break
    chain.push(snapshot)
    const parentId = readParentSessionId(snapshot)
    if (parentId === undefined || sessionStore.get(parentId) !== undefined) break
    currentId = parentId
  }
  return chain
}

async function readPassiveSessionSnapshot(
  dshContext: unknown,
  nativeSessions: Pick<CodingNsNativeSessionBridge, 'get'> | undefined,
  sessionId: string,
): Promise<unknown | undefined> {
  const live = nativeSessions?.get(sessionId)
  if (live !== undefined) return live

  const queried = await readViaSessionQuery(dshContext, sessionId)
  if (queried !== undefined) return queried

  return readViaPersistedLog(dshContext, sessionId)
}

async function readViaSessionQuery(
  dshContext: unknown,
  sessionId: string,
): Promise<PassiveSessionSnapshot | undefined> {
  const sessionQuery = readService(dshContext, 'sessionQuery')
  if (!isRecord(sessionQuery)) return undefined

  if (typeof sessionQuery.observeSession === 'function') {
    try {
      const observation: unknown = await (sessionQuery.observeSession as (
        id: string,
        options?: { readonly projectionMode?: 'none' | 'all' },
      ) => Promise<unknown>)(sessionId, { projectionMode: 'none' })
      try {
        if (isRecord(observation) && Array.isArray(observation.events)) {
          return {
            id: sessionId,
            ...(isRecord(observation.header) ? { header: observation.header } : {}),
            events: observation.events,
          }
        }
      } finally {
        disposeObservation(observation)
      }
    } catch {
      // Fall through to readSession or persisted file read.
    }
  }

  if (typeof sessionQuery.readSession === 'function') {
    try {
      const loaded: unknown = await (sessionQuery.readSession as (id: string) => Promise<unknown>)(sessionId)
      if (isRecord(loaded) && Array.isArray(loaded.events)) {
        return {
          id: sessionId,
          ...(isRecord(loaded.header) ? { header: loaded.header } : {}),
          events: loaded.events,
        }
      }
    } catch {
      // Fall through to persisted file read.
    }
  }

  return undefined
}

async function readViaPersistedLog(
  dshContext: unknown,
  sessionId: string,
): Promise<PassiveSessionSnapshot | undefined> {
  const persistence = readService(dshContext, 'sessionPersistence')
  if (!isRecord(persistence) || typeof persistence.stat !== 'function') return undefined
  try {
    const statSnapshot: unknown = await (persistence.stat as (id: string) => Promise<unknown>)(sessionId)
    if (!isRecord(statSnapshot)) return undefined
    const location = isRecord(statSnapshot.location) ? statSnapshot.location : undefined
    const logPath = typeof location?.path === 'string' && /\.jsonl(?:\.zstd)?$/iu.test(location.path.trim())
      ? location.path.trim()
      : undefined
    if (logPath === undefined) return undefined

    const bytes = await readFile(logPath)
    const content = /\.zstd$/iu.test(logPath) ? decodeZstdLog(bytes) : bytes.toString('utf8')
    let header: Record<string, unknown> | undefined = isRecord(statSnapshot.header) ? statSnapshot.header : undefined
    const events: unknown[] = []
    for (const line of content.split(/\r?\n/u)) {
      if (line.trim() === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue
      if (parsed.type === 'header' && isRecord(parsed.header)) {
        header = parsed.header
        continue
      }
      if (parsed.type === 'session' && header === undefined) {
        header = parsed
        continue
      }
      events.push(isRecord(parsed.event) ? parsed.event : parsed)
    }
    return {
      id: sessionId,
      ...(header === undefined ? {} : { header }),
      events,
    }
  } catch {
    return undefined
  }
}

/**
 * Fallback when a session switched between multiple external CLI adapters over its lifetime:
 * follow chronological `model/selection` / `request/context` events and return the latest
 * unambiguous `codingns-cli-<adapterId>` selection, unless a later `model/selection`
 * explicitly switched back to a native DSH provider.
 */
function resolveLatestExplicitCliAdapter(snapshot: unknown): CodingNsCliAdapterId | undefined {
  if (!isRecord(snapshot)) return undefined
  const events = typeof snapshot.snapshotEvents === 'function'
    ? safeSnapshotEvents(snapshot.snapshotEvents as () => unknown)
    : Array.isArray(snapshot.events)
      ? snapshot.events
      : []
  let latest: CodingNsCliAdapterId | 'dsh' | undefined
  for (const candidate of events) {
    if (!isRecord(candidate)) continue
    const data = isRecord(candidate.data) ? candidate.data : undefined
    if (candidate.type === 'model/selection') {
      const provider = readNonEmptyString(data?.provider)
      const cliAdapter = fromCliProviderId(provider)
      if (cliAdapter !== undefined) {
        const normalized = cliAdapter === 'codebuddy-cn' ? 'codebuddy' : cliAdapter
        if (KNOWN_CLI_ADAPTER_IDS.has(normalized)) latest = normalized
      } else if (provider !== undefined) {
        latest = 'dsh'
      }
      continue
    }
    if (candidate.type === 'request/context') {
      const cliAdapter = fromCliProviderId(readNonEmptyString(data?.provider))
      if (cliAdapter !== undefined) {
        const normalized = cliAdapter === 'codebuddy-cn' ? 'codebuddy' : cliAdapter
        if (KNOWN_CLI_ADAPTER_IDS.has(normalized)) latest = normalized
      }
      continue
    }
    const message = isRecord(data?.message) ? data.message : undefined
    const source = isRecord(message?.source) ? message.source : undefined
    const cliAdapter = fromCliProviderId(readNonEmptyString(source?.provider))
    if (cliAdapter !== undefined) {
      const normalized = cliAdapter === 'codebuddy-cn' ? 'codebuddy' : cliAdapter
      if (KNOWN_CLI_ADAPTER_IDS.has(normalized)) latest = normalized
    }
  }
  return latest === 'dsh' ? undefined : latest
}

function safeSnapshotEvents(fn: () => unknown): readonly unknown[] {
  try {
    const result = fn()
    return Array.isArray(result) ? result : []
  } catch {
    return []
  }
}

function readSessionIdentity(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const header = isRecord(value.header) ? value.header : undefined
  return readNonEmptyString(value.id) ?? readNonEmptyString(value.sessionId) ?? readNonEmptyString(header?.id)
}

function readParentSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const header = isRecord(value.header) ? value.header : undefined
  return readNonEmptyString(header?.parentSession)
}

function disposeObservation(observation: unknown): void {
  if (!isRecord(observation)) return
  try {
    const symbolDispose = Reflect.get(observation, Symbol.dispose)
    if (typeof symbolDispose === 'function') {
      (symbolDispose as () => void).call(observation)
      return
    }
    if (typeof observation.dispose === 'function') (observation.dispose as () => void)()
  } catch {
    // Ignore disposal errors from passive observation leases.
  }
}

async function waitWithBudget(
  promise: Promise<void>,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs)
        const unref = (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref
        unref?.call(timer)
        if (signal !== undefined) {
          onAbort = () => resolve()
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
