import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  TEMPORARY_SESSION_STORE_VERSION,
  type TemporarySessionRecord,
  type TemporarySessionStoreFile,
} from '../../shared/contracts/temporary-session.js'
import { debugWarn } from '../../shared/debug.js'

export const TEMPORARY_SESSIONS_FILENAME = 'temporary-sessions.json'

export function resolveTemporarySessionsFilePath(stateDirectory: string): string {
  return join(stateDirectory, TEMPORARY_SESSIONS_FILENAME)
}

export interface FileTemporarySessionStoreOptions {
  readonly stateDirectory: string
  readonly now?: () => number
}

/**
 * Atomic JSON persistence for temporary session records.
 *
 * All mutations run through a serialized promise queue and write via
 * temp-file + `rename` so concurrent requests or unexpected exits never leave
 * truncated JSON on disk.
 */
export class FileTemporarySessionStore {
  readonly filePath: string
  private readonly now: () => number
  private readonly temporarySessionIds = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: FileTemporarySessionStoreOptions) {
    this.filePath = resolveTemporarySessionsFilePath(options.stateDirectory)
    this.now = options.now ?? Date.now
    this.warmTemporarySessionIdsSync()
  }

  /** Fast synchronous membership check used to keep temporary sessions out of global defaults. */
  isTemporarySession(sessionId: string): boolean {
    const id = sessionId.trim()
    return id !== '' && this.temporarySessionIds.has(id)
  }

  /** Read all stored records (including entries fenced with `deletingAt`). */
  async readAll(): Promise<readonly TemporarySessionRecord[]> {
    return this.enqueue(() => this.readAllUnlocked())
  }

  /** List visible (non-deleting) records, optionally filtered by `parentSessionId`, plus all hidden session IDs. */
  async list(parentSessionId?: string): Promise<{
    readonly items: readonly TemporarySessionRecord[]
    readonly allHiddenSessionIds: readonly string[]
  }> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      const allHiddenSessionIds = records.map((item) => item.sessionId)
      const items = records
        .filter((item) => item.deletingAt === undefined && (parentSessionId === undefined || item.parentSessionId === parentSessionId))
        .sort((left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt)
      return { items, allHiddenSessionIds }
    })
  }

  async get(sessionId: string): Promise<TemporarySessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      return records.find((item) => item.sessionId === sessionId)
    })
  }

  async findByClientId(parentSessionId: string, clientId: string): Promise<TemporarySessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      return records.find((item) => item.parentSessionId === parentSessionId && item.clientId === clientId && item.deletingAt === undefined)
    })
  }

  async listByParent(parentSessionId: string): Promise<readonly TemporarySessionRecord[]> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      return records.filter((item) => item.parentSessionId === parentSessionId)
    })
  }

  /**
   * Insert a new record, or return the existing record if `(parentSessionId, clientId)`
   * already exists (idempotent creation).
   */
  async insertIdempotent(record: TemporarySessionRecord): Promise<{
    readonly record: TemporarySessionRecord
    readonly duplicate: boolean
  }> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      const existing = records.find(
        (item) => item.parentSessionId === record.parentSessionId && item.clientId === record.clientId && item.deletingAt === undefined,
      )
      if (existing !== undefined) {
        return { record: existing, duplicate: true }
      }
      const next = [...records.filter((item) => item.sessionId !== record.sessionId), record]
      await this.writeAllUnlocked(next)
      return { record, duplicate: false }
    })
  }

  /** Update mutable fields (`title`, `isOpen`) for an active (non-deleting) record. */
  async update(
    sessionId: string,
    patch: { readonly title?: string; readonly isOpen?: boolean },
  ): Promise<TemporarySessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      const index = records.findIndex((item) => item.sessionId === sessionId)
      if (index < 0) return undefined
      const current = records[index]!
      if (current.deletingAt !== undefined) return undefined
      const updated: TemporarySessionRecord = {
        ...current,
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.isOpen === undefined ? {} : { isOpen: patch.isOpen }),
        updatedAt: Math.max(current.updatedAt, this.now()),
      }
      const next = [...records]
      next[index] = updated
      await this.writeAllUnlocked(next)
      return updated
    })
  }

  /** Fence a record with `deletingAt` so it is immediately hidden and blocked from mutations. */
  async markDeleting(sessionId: string): Promise<TemporarySessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      const index = records.findIndex((item) => item.sessionId === sessionId)
      if (index < 0) return undefined
      const current = records[index]!
      if (current.deletingAt !== undefined) return current
      const now = Math.max(current.updatedAt, this.now())
      const fenced: TemporarySessionRecord = {
        ...current,
        isOpen: false,
        deletingAt: now,
        updatedAt: now,
      }
      const next = [...records]
      next[index] = fenced
      await this.writeAllUnlocked(next)
      return fenced
    })
  }

  /** Permanently remove a record from the store (used after deletion completes or on promotion). */
  async remove(sessionId: string): Promise<TemporarySessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      const target = records.find((item) => item.sessionId === sessionId)
      if (target === undefined) return undefined
      await this.writeAllUnlocked(records.filter((item) => item.sessionId !== sessionId))
      return target
    })
  }

  /**
   * Prune stale records whose underlying DSH sessions no longer exist on disk or in live memory.
   * Returns the IDs that were pruned.
   */
  async pruneMissing(exists: (sessionId: string) => Promise<boolean> | boolean): Promise<readonly string[]> {
    return this.enqueue(async () => {
      const records = await this.readAllUnlocked()
      if (records.length === 0) return []
      const kept: TemporarySessionRecord[] = []
      const pruned: string[] = []
      for (const record of records) {
        const stillExists = await exists(record.sessionId)
        if (stillExists) kept.push(record)
        else pruned.push(record.sessionId)
      }
      if (pruned.length > 0) {
        await this.writeAllUnlocked(kept)
      }
      return pruned
    })
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private warmTemporarySessionIdsSync(): void {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const records = normalizeStoreFile(JSON.parse(raw) as unknown)
      this.syncTemporarySessionIds(records)
    } catch {
      // Missing or corrupt files are handled lazily by readAllUnlocked().
    }
  }

  private syncTemporarySessionIds(items: readonly TemporarySessionRecord[]): void {
    this.temporarySessionIds.clear()
    for (const item of items) this.temporarySessionIds.add(item.sessionId)
  }

  private async readAllUnlocked(): Promise<TemporarySessionRecord[]> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (isEnoent(error)) {
        this.temporarySessionIds.clear()
        return []
      }
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      const records = normalizeStoreFile(parsed)
      this.syncTemporarySessionIds(records)
      return records
    } catch (error) {
      await this.quarantineCorruptFile(error)
      this.temporarySessionIds.clear()
      return []
    }
  }

  private async writeAllUnlocked(items: readonly TemporarySessionRecord[]): Promise<void> {
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const payload: TemporarySessionStoreFile = {
      version: TEMPORARY_SESSION_STORE_VERSION,
      items,
    }
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tmpPath, this.filePath)
      this.syncTemporarySessionIds(items)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async quarantineCorruptFile(cause: unknown): Promise<void> {
    const backupPath = `${this.filePath}.corrupt.${this.now()}`
    try {
      await rename(this.filePath, backupPath)
    } catch {
      // Ignore secondary rename failure; fall back to empty list.
    }
    debugWarn('codingns4dsh: temporary-sessions store corrupted, backed up and reset', {
      filePath: this.filePath,
      backupPath,
      error: cause instanceof Error ? cause.message : String(cause),
    })
  }
}

function normalizeStoreFile(raw: unknown): TemporarySessionRecord[] {
  if (!isRecord(raw) || !Array.isArray(raw.items)) {
    throw new Error('Invalid temporary-sessions store structure')
  }
  const seen = new Set<string>()
  const result: TemporarySessionRecord[] = []
  for (const item of raw.items) {
    const normalized = normalizeRecord(item)
    if (normalized === undefined || seen.has(normalized.sessionId)) continue
    seen.add(normalized.sessionId)
    result.push(normalized)
  }
  return result
}

function normalizeRecord(raw: unknown): TemporarySessionRecord | undefined {
  if (!isRecord(raw)) return undefined
  const sessionId = readNonEmptyString(raw.sessionId)
  const parentSessionId = readNonEmptyString(raw.parentSessionId)
  const cwd = readNonEmptyString(raw.cwd)
  const title = readNonEmptyString(raw.title)
  const clientId = readNonEmptyString(raw.clientId)
  const createdAt = readFiniteNumber(raw.createdAt)
  const updatedAt = readFiniteNumber(raw.updatedAt)
  if (
    sessionId === undefined
    || parentSessionId === undefined
    || sessionId === parentSessionId
    || cwd === undefined
    || title === undefined
    || clientId === undefined
    || createdAt === undefined
    || updatedAt === undefined
  ) {
    return undefined
  }
  const workspaceId = readNonEmptyString(raw.workspaceId)
  const inheritedAdapterId = readNonEmptyString(raw.inheritedAdapterId)
  const deletingAt = readFiniteNumber(raw.deletingAt)
  return {
    sessionId,
    parentSessionId,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    cwd,
    title,
    clientId,
    isOpen: raw.isOpen === true,
    ...(inheritedAdapterId === undefined ? {} : { inheritedAdapterId }),
    createdAt,
    updatedAt,
    ...(deletingAt === undefined ? {} : { deletingAt }),
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}
