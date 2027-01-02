import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isValidRoleSlug } from '../../shared/contracts/agent-role.js'
import type { CodingNsCliAdapterId } from '../../shared/contracts/cli-adapter.js'
import { debugWarn } from '../../shared/debug.js'
import { resolveStateDirectory } from '../state-directory.js'

const LAST_SESSION_AGENT_FILENAME = 'last-session-agent.json'

/** Global last Agent (and optional custom role) used in an ordinary user session. */
export interface LastSessionAgentRecord {
  readonly adapterId: CodingNsCliAdapterId
  readonly roleSlug?: string
  readonly updatedAt: string
}

export interface LastSessionAgentStoreOptions {
  /** Optional persistence file path; omit for in-memory operation in tests. */
  readonly filePath?: string
  readonly now?: () => number
}

export function resolveLastSessionAgentFilePath(stateDirectory?: string): string {
  return join(resolveStateDirectory({ explicit: stateDirectory }), LAST_SESSION_AGENT_FILENAME)
}

/** Normalize legacy adapter aliases saved in older versions. */
export function normalizeLastSessionAdapterId(value: string): CodingNsCliAdapterId {
  const trimmed = value.trim()
  return trimmed === 'codebuddy-cn' ? 'codebuddy' : trimmed
}

/**
 * Host-only persistent store for the global last-used Agent and optional role slug.
 *
 * Stored separately in the plugin state directory (`last-session-agent.json`) so
 * updating it never pollutes `cordis.patch.yml` or triggers frontend settings broadcasts.
 */
export class LastSessionAgentStore {
  private readonly filePath: string | undefined
  private readonly now: () => number
  private current: LastSessionAgentRecord | undefined
  private writeTail: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: LastSessionAgentStoreOptions = {}) {
    this.filePath = options.filePath
    this.now = options.now ?? Date.now
    if (this.filePath !== undefined) {
      this.current = readPersistedRecordSync(this.filePath)
    }
  }

  get(): LastSessionAgentRecord | undefined {
    return this.current === undefined ? undefined : { ...this.current }
  }

  /**
   * Record the latest user-chosen or human-turn Agent (and optional custom role).
   * Skips rewriting disk when neither `adapterId` nor `roleSlug` changed.
   */
  record(input: {
    readonly adapterId: string
    readonly roleSlug?: string | undefined
  }): LastSessionAgentRecord | undefined {
    if (typeof input.adapterId !== 'string') return undefined
    const adapterId = normalizeLastSessionAdapterId(input.adapterId)
    if (adapterId === '') return undefined
    const rawRoleSlug = typeof input.roleSlug === 'string' ? input.roleSlug.trim() : ''
    const roleSlug = rawRoleSlug !== '' && isValidRoleSlug(rawRoleSlug) ? rawRoleSlug : undefined
    if (this.current !== undefined
      && this.current.adapterId === adapterId
      && this.current.roleSlug === roleSlug) {
      return { ...this.current }
    }
    const next: LastSessionAgentRecord = {
      adapterId,
      ...(roleSlug === undefined ? {} : { roleSlug }),
      updatedAt: new Date(this.now()).toISOString(),
    }
    this.current = next
    this.schedulePersist(next)
    return { ...next }
  }

  async flush(): Promise<void> {
    let tail: Promise<void>
    do {
      tail = this.writeTail
      await tail
    } while (tail !== this.writeTail)
  }

  dispose(): void {
    this.disposed = true
  }

  private schedulePersist(record: LastSessionAgentRecord): void {
    if (this.disposed || this.filePath === undefined) return
    const filePath = this.filePath
    this.writeTail = this.writeTail
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return
        // Always write the latest state so rapid switches converge cleanly.
        const latest = this.current ?? record
        await writeRecordAtomically(filePath, latest)
      })
      .catch((error: unknown) => {
        debugWarn('codingns4dsh: last-session-agent persistence failed', {
          filePath,
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }
}

function readPersistedRecordSync(filePath: string): LastSessionAgentRecord | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return parsePersistedRecord(parsed)
  } catch {
    return undefined
  }
}

function parsePersistedRecord(value: unknown): LastSessionAgentRecord | undefined {
  if (!isRecord(value)) return undefined
  const candidate = isRecord(value.record) ? value.record : value
  if (typeof candidate.adapterId !== 'string') return undefined
  const adapterId = normalizeLastSessionAdapterId(candidate.adapterId)
  if (adapterId === '') return undefined
  const updatedAt = typeof candidate.updatedAt === 'string' && candidate.updatedAt.trim() !== ''
    ? candidate.updatedAt.trim()
    : new Date(0).toISOString()
  const rawRoleSlug = typeof candidate.roleSlug === 'string' ? candidate.roleSlug.trim() : ''
  const roleSlug = rawRoleSlug !== '' && isValidRoleSlug(rawRoleSlug) ? rawRoleSlug : undefined
  return {
    adapterId,
    ...(roleSlug === undefined ? {} : { roleSlug }),
    updatedAt,
  }
}

async function writeRecordAtomically(filePath: string, record: LastSessionAgentRecord): Promise<void> {
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const tempPath = join(directory, `.${LAST_SESSION_AGENT_FILENAME}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
