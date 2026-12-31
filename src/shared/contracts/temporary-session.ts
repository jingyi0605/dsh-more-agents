import type { CodingNsCliSessionConfig } from './cli-adapter.js'

/** Maximum character length for a temporary session title. */
export const TEMPORARY_SESSION_MAX_TITLE_LENGTH = 80
/** Maximum character length for a title auto-derived from selected message text. */
export const TEMPORARY_SESSION_DERIVED_TITLE_LENGTH = 24
/** Maximum character length for a quote summary preview shown in the composer chip. */
export const TEMPORARY_SESSION_QUOTE_PREVIEW_LENGTH = 160

/** Current schema version for `temporary-sessions.json`. */
export const TEMPORARY_SESSION_STORE_VERSION = 1 as const

/** Stable error codes returned by `temporarySessions/*` RPCs. */
export type TemporarySessionErrorCode =
  | 'TEMP_SESSION_INVALID_INPUT'
  | 'TEMP_SESSION_PARENT_NOT_FOUND'
  | 'TEMP_SESSION_NESTING_FORBIDDEN'
  | 'TEMP_SESSION_REMOTE_UNSUPPORTED'
  | 'TEMP_SESSION_NOT_FOUND'
  | 'TEMP_SESSION_DELETING'
  | 'TEMP_SESSION_WORKSPACE_NOT_FOUND'
  | 'TEMP_SESSION_PROMOTE_FAILED'
  | 'TEMP_SESSION_FORBIDDEN'
  | 'TEMP_SESSION_LOCAL_OWNER_REQUIRED'
  | 'TEMP_SESSION_CREATE_FAILED'
  | 'TEMP_SESSION_DELETE_FAILED'

/** Typed Host-side error for temporary session operations. */
export class TemporarySessionError extends Error {
  constructor(
    readonly code: TemporarySessionErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TemporarySessionError'
  }
}

/** Persistent metadata for a single temporary session anchored to a parent session. */
export interface TemporarySessionRecord {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly workspaceId?: string
  readonly cwd: string
  readonly title: string
  readonly clientId: string
  readonly isOpen: boolean
  readonly inheritedAdapterId?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly deletingAt?: number
}

/** On-disk JSON structure stored at `stateDir/temporary-sessions.json`. */
export interface TemporarySessionStoreFile {
  readonly version: typeof TEMPORARY_SESSION_STORE_VERSION
  readonly items: readonly TemporarySessionRecord[]
}

/** Native DSH model selection snapshot inherited when using DSH native mode. */
export interface TemporarySessionNativeModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface TemporarySessionListRequest {
  readonly parentSessionId?: string
  readonly includeHiddenIds?: boolean
}

export interface TemporarySessionListResult {
  readonly items: readonly TemporarySessionRecord[]
  readonly allHiddenSessionIds: readonly string[]
}

export interface TemporarySessionCreateRequest {
  readonly parentSessionId: string
  readonly selectedText: string
  readonly clientId: string
  readonly title?: string
}

export interface TemporarySessionCreateResult {
  readonly record: TemporarySessionRecord
  readonly duplicate: boolean
  readonly inheritedConfig: CodingNsCliSessionConfig
  readonly inheritedNativeModel?: TemporarySessionNativeModelSelection
}

export interface TemporarySessionUpdateRequest {
  readonly sessionId: string
  readonly title?: string
  readonly isOpen?: boolean
}

export interface TemporarySessionUpdateResult {
  readonly record: TemporarySessionRecord
}

export interface TemporarySessionPromoteRequest {
  readonly sessionId: string
  readonly workspaceId?: string
}

export interface TemporarySessionPromoteResult {
  readonly sessionId: string
  readonly workspaceId: string
  readonly title: string
}

export interface TemporarySessionDeleteRequest {
  readonly sessionId: string
}

export interface TemporarySessionExternalCleanupSummary {
  readonly status: 'deleted' | 'skipped' | 'failed'
  readonly reason?: string
}

export interface TemporarySessionDeleteResult {
  readonly sessionId: string
  readonly status: 'deleted' | 'queued_restart' | 'already_deleted'
  readonly externalCleanup?: TemporarySessionExternalCleanupSummary
}

/** Lightweight quote chip summary matching DSH's `QuoteSummary` shape. */
export interface TemporarySessionQuoteSummary {
  readonly label: string
  readonly title: string
  readonly detail?: string
  readonly body: string
}

/**
 * Derive a compact display title (<= 24 chars by default) from selected message text.
 * Strips fenced code blocks and common Markdown punctuation before normalizing whitespace.
 */
export function deriveTemporarySessionTitle(
  selectedText: string,
  fallback = 'Temporary Session',
  maxLength = TEMPORARY_SESSION_DERIVED_TITLE_LENGTH,
): string {
  const cleaned = selectedText
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/[`#>*_~\[\]()]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned === '') return fallback
  const chars = Array.from(cleaned)
  if (chars.length <= maxLength) return cleaned
  return `${chars.slice(0, Math.max(1, maxLength)).join('').trimEnd()}…`
}

/** Normalize and validate an explicit title provided by the user. */
export function normalizeTemporarySessionTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.replace(/\s+/gu, ' ').trim()
  if (trimmed === '') return undefined
  const chars = Array.from(trimmed)
  if (chars.length > TEMPORARY_SESSION_MAX_TITLE_LENGTH) {
    return chars.slice(0, TEMPORARY_SESSION_MAX_TITLE_LENGTH).join('').trimEnd()
  }
  return trimmed
}

/** Build a DSH `QuoteSummary` for composer quote chips. */
export function buildTemporarySessionQuoteSummary(
  selectedText: string,
  options: { readonly label: string; readonly title: string; readonly detail?: string },
): TemporarySessionQuoteSummary {
  const normalized = selectedText.replace(/\r\n?/gu, '\n').trim()
  const compact = normalized.replace(/\s+/gu, ' ')
  const chars = Array.from(compact)
  const body = chars.length > TEMPORARY_SESSION_QUOTE_PREVIEW_LENGTH
    ? `${chars.slice(0, TEMPORARY_SESSION_QUOTE_PREVIEW_LENGTH).join('').trimEnd()}…`
    : compact
  return {
    label: options.label,
    title: options.title,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    body,
  }
}

/** Format selected text as a Markdown blockquote for hosts without native `insertQuote`. */
export function formatFallbackQuote(selectedText: string): string {
  const normalized = selectedText.replace(/\r\n?/gu, '\n').trim()
  if (normalized === '') return ''
  const lines = normalized.split('\n').map((line) => (line === '' ? '>' : `> ${line}`))
  return `${lines.join('\n')}\n\n`
}
