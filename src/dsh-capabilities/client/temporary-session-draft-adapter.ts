import {
  formatFallbackQuote,
  type TemporarySessionQuoteSummary,
} from '../../shared/contracts/temporary-session.js'
import { formatSessionReferenceMention } from '../../shared/session-reference.js'

interface Span {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

export interface NativeSessionDraftReference {
  readonly source: 'reference'
  readonly ref: string
  readonly label: string
  readonly appearance: 'session'
  readonly clipboardText: string
}

interface NativeDraftInput {
  readonly state?: { getSnapshot?(): { readonly phase?: string; readonly draftRev?: number } }
  readonly actions?: {
    captureInsertion?(): Span
    insertText?(text: string, span: Span): boolean
    persistDraft?(): void
  }
  canInsertReferences?(): boolean
  addReferences?(references: readonly NativeSessionDraftReference[]): boolean
  insertReference?(reference: NativeSessionDraftReference, span: Span): boolean
  insertQuote?(text: string, summary?: TemporarySessionQuoteSummary): boolean
  caretSpan?(): { readonly start: number; readonly end: number }
  insertText?(text: string, span: Span): boolean
  persistCurrentDraft?(): void
  focus?(): void
  notify?(level: 'info' | 'error', text: string): void
}

interface NativeSessionsService {
  scope?(sessionId: string): unknown
  binding?(sessionId: string): { readonly ctx?: unknown } | undefined
}

interface NativeConversationService {
  readonly input?: {
    for?(scope: unknown): NativeDraftInput
  }
}

interface NativeUiWorkspaceService {
  openSession?(sessionId: string): unknown
}

interface NativeWorkspacesService {
  readonly list?: { getSnapshot?(): unknown }
}

export interface TemporarySessionReferenceSeed {
  readonly sessionId: string
  readonly label: string
}

export type TemporarySessionDraftInsertOutcome =
  | { readonly ok: true; readonly mode: 'quote' | 'text' | 'reference'; readonly referenceInserted?: boolean }
  | {
    readonly ok: false
    readonly reason:
      | 'empty-selection'
      | 'target-archived'
      | 'scope-unavailable'
      | 'busy-submitting'
      | 'insert-rejected'
      | 'unsupported'
    readonly message: string
  }

export interface TemporarySessionDraftInsertOptions {
  readonly summary?: TemporarySessionQuoteSummary
  /** Optional native `@session` reference chip inserted before the quote so DSH recalls the referenced session. */
  readonly sessionReference?: TemporarySessionReferenceSeed
  /** When true, open the target session via `uiWorkspace.openSession` if its scope is not yet mounted. */
  readonly navigateIfUnmounted?: boolean
  /** Maximum milliseconds to wait for a freshly opened session scope & draft editor to become editable. */
  readonly waitTimeoutMs?: number
}

export interface DshTemporarySessionDraftAdapter {
  insertQuoteIntoSession(
    sessionId: string,
    selectedText: string,
    options?: TemporarySessionDraftInsertOptions,
  ): Promise<TemporarySessionDraftInsertOutcome>
  insertSessionReferenceIntoSession(
    sessionId: string,
    reference: TemporarySessionReferenceSeed,
    options?: Pick<TemporarySessionDraftInsertOptions, 'navigateIfUnmounted' | 'waitTimeoutMs'>,
  ): Promise<TemporarySessionDraftInsertOutcome>
  notifySession(sessionId: string, level: 'info' | 'error', text: string): void
}

/** Build the native DSH `@session` `ReferenceInsert` chip payload (identical to `dsh-client-ui-reference`). */
export function buildNativeSessionReferenceChip(
  reference: TemporarySessionReferenceSeed,
): NativeSessionDraftReference {
  const label = reference.label.trim() !== '' ? reference.label.trim() : reference.sessionId
  const mention = formatSessionReferenceMention(label, reference.sessionId)
  return {
    source: 'reference',
    ref: mention,
    label,
    appearance: 'session',
    clipboardText: mention,
  }
}

/** Detect DSH's `conversation.input.for(scope)` draft bridge for temporary-session quote insertion. */
export function supportsTemporarySessionQuote(context: unknown): boolean {
  const sessions = readService<NativeSessionsService>(context, 'sessions')
  const conversation = readService<NativeConversationService>(context, 'conversation')
  return (typeof sessions?.scope === 'function' || typeof sessions?.binding === 'function')
    && typeof conversation?.input?.for === 'function'
}

export function createTemporarySessionDraftAdapter(context: unknown): DshTemporarySessionDraftAdapter {
  const sessions = readService<NativeSessionsService>(context, 'sessions')
  const conversation = readService<NativeConversationService>(context, 'conversation')
  const uiWorkspace = readService<NativeUiWorkspaceService>(context, 'uiWorkspace')
  const workspaces = readService<NativeWorkspacesService>(context, 'workspaces')

  const resolveReadyInput = async (
    sessionId: string,
    navigateIfUnmounted: boolean,
    waitTimeoutMs: number,
  ): Promise<NativeDraftInput | undefined> => {
    if (sessions === undefined || typeof conversation?.input?.for !== 'function') return undefined

    const tryResolve = (): { readonly input?: NativeDraftInput; readonly ready: boolean } => {
      const scope = safeScope(sessions, sessionId)
      if (scope === undefined) return { ready: false }
      let input: NativeDraftInput
      try {
        input = conversation.input!.for!(scope)
      } catch {
        return { ready: false }
      }
      const accepts = typeof input.canInsertReferences === 'function'
        ? input.canInsertReferences()
        : true
      return { input, ready: accepts }
    }

    let attempt = tryResolve()
    if (attempt.ready && attempt.input !== undefined) return attempt.input

    if (attempt.input === undefined && navigateIfUnmounted && typeof uiWorkspace?.openSession === 'function') {
      await Promise.resolve(uiWorkspace.openSession(sessionId))
      attempt = tryResolve()
      if (attempt.ready && attempt.input !== undefined) return attempt.input
    }

    const deadline = Date.now() + Math.max(0, waitTimeoutMs)
    while (Date.now() < deadline) {
      await sleep(50)
      attempt = tryResolve()
      if (attempt.ready && attempt.input !== undefined) return attempt.input
    }
    // If the session scope mounted but `canInsertReferences` stayed false only because of a
    // busy submit phase, return the input so caller reports `busy-submitting` accurately.
    const finalSnapshot = attempt.input?.state?.getSnapshot?.()
    if (
      attempt.input !== undefined
      && finalSnapshot?.phase !== undefined
      && finalSnapshot.phase !== 'plain'
      && finalSnapshot.phase !== 'claimed'
    ) {
      return attempt.input
    }
    return undefined
  }

  return {
    async insertQuoteIntoSession(sessionId, selectedText, options = {}) {
      const normalized = selectedText.replace(/\r\n?/gu, '\n').trim()
      if (normalized === '') {
        return { ok: false, reason: 'empty-selection', message: 'Selected text is empty' }
      }
      if (
        (typeof sessions?.scope !== 'function' && typeof sessions?.binding !== 'function')
        || typeof conversation?.input?.for !== 'function'
      ) {
        return { ok: false, reason: 'unsupported', message: 'DSH draft input service is unavailable' }
      }
      const isArchived = (): boolean => isSessionArchived(sessionId, workspaces?.list?.getSnapshot?.())
      if (isArchived()) {
        return { ok: false, reason: 'target-archived', message: 'Target session is archived' }
      }
      const input = await resolveReadyInput(
        sessionId,
        options.navigateIfUnmounted === true,
        options.waitTimeoutMs ?? 4_000,
      )
      if (input === undefined) {
        return { ok: false, reason: 'scope-unavailable', message: 'Target session input is not ready yet' }
      }
      if (isArchived()) {
        return { ok: false, reason: 'target-archived', message: 'Target session is archived' }
      }

      const snapshot = input.state?.getSnapshot?.()
      const phase = snapshot?.phase
      if (phase !== undefined && phase !== 'plain' && phase !== 'claimed') {
        return { ok: false, reason: 'busy-submitting', message: 'Target session is currently submitting a message' }
      }

      const persist = input.actions?.persistDraft?.bind(input.actions) ?? input.persistCurrentDraft?.bind(input)

      let referenceInserted = false
      if (options.sessionReference !== undefined) {
        referenceInserted = applySessionReferenceChip(input, options.sessionReference)
      }

      if (typeof input.insertQuote === 'function') {
        const applied = input.insertQuote(normalized, options.summary)
        if (applied === true) {
          persist?.()
          input.focus?.()
          return { ok: true, mode: 'quote', ...(options.sessionReference === undefined ? {} : { referenceInserted }) }
        }
      }

      const fallbackText = formatFallbackQuote(normalized)
      const latestSnapshot = input.state?.getSnapshot?.()
      const captured = input.actions?.captureInsertion?.()
      const selection = captured ?? input.caretSpan?.()
      if (selection === undefined) {
        return { ok: false, reason: 'insert-rejected', message: 'Target composer could not accept draft insertion' }
      }
      // Never replace an existing user selection in the target composer: insert at the selection end.
      const span: Span = {
        start: selection.end,
        end: selection.end,
        draftRev: captured?.draftRev ?? latestSnapshot?.draftRev ?? 0,
      }
      const prefix = span.start > 0 ? '\n\n' : ''
      const applied = input.actions?.insertText?.(`${prefix}${fallbackText}`, span)
        ?? input.insertText?.(`${prefix}${fallbackText}`, span)
      if (applied !== true) {
        return { ok: false, reason: 'insert-rejected', message: 'Target draft changed or is temporarily read-only' }
      }
      persist?.()
      input.focus?.()
      return { ok: true, mode: 'text', ...(options.sessionReference === undefined ? {} : { referenceInserted }) }
    },

    async insertSessionReferenceIntoSession(sessionId, reference, options = {}) {
      if (
        (typeof sessions?.scope !== 'function' && typeof sessions?.binding !== 'function')
        || typeof conversation?.input?.for !== 'function'
      ) {
        return { ok: false, reason: 'unsupported', message: 'DSH draft input service is unavailable' }
      }
      const isArchived = (): boolean => isSessionArchived(sessionId, workspaces?.list?.getSnapshot?.())
      if (isArchived()) {
        return { ok: false, reason: 'target-archived', message: 'Target session is archived' }
      }
      const input = await resolveReadyInput(
        sessionId,
        options.navigateIfUnmounted === true,
        options.waitTimeoutMs ?? 4_000,
      )
      if (input === undefined) {
        return { ok: false, reason: 'scope-unavailable', message: 'Target session input is not ready yet' }
      }
      if (isArchived()) {
        return { ok: false, reason: 'target-archived', message: 'Target session is archived' }
      }
      const snapshot = input.state?.getSnapshot?.()
      const phase = snapshot?.phase
      if (phase !== undefined && phase !== 'plain' && phase !== 'claimed') {
        return { ok: false, reason: 'busy-submitting', message: 'Target session is currently submitting a message' }
      }

      const applied = applySessionReferenceChip(input, reference)
      if (!applied) {
        return { ok: false, reason: 'insert-rejected', message: 'Target composer rejected session reference insertion' }
      }
      const persist = input.actions?.persistDraft?.bind(input.actions) ?? input.persistCurrentDraft?.bind(input)
      persist?.()
      input.focus?.()
      return { ok: true, mode: 'reference', referenceInserted: true }
    },

    notifySession(sessionId, level, text) {
      if (sessions === undefined || typeof conversation?.input?.for !== 'function') return
      const scope = safeScope(sessions, sessionId)
      if (scope === undefined) return
      try {
        conversation.input.for(scope).notify?.(level, text)
      } catch {
        // Ignore transient UI notification errors.
      }
    },
  }
}

function applySessionReferenceChip(
  input: NativeDraftInput,
  reference: TemporarySessionReferenceSeed,
): boolean {
  const chip = buildNativeSessionReferenceChip(reference)
  if (typeof input.addReferences === 'function') {
    input.focus?.()
    if (input.addReferences([chip]) === true) return true
  }
  const snapshot = input.state?.getSnapshot?.()
  const captured = input.actions?.captureInsertion?.()
  const selection = captured ?? input.caretSpan?.()
  if (selection === undefined) return false
  const span: Span = {
    start: selection.end,
    end: selection.end,
    draftRev: captured?.draftRev ?? snapshot?.draftRev ?? 0,
  }
  if (typeof input.insertReference === 'function') {
    if (input.insertReference(chip, span) === true) return true
  }
  const spacer = span.start > 0 ? ' ' : ''
  return (input.actions?.insertText?.(`${spacer}${chip.ref} `, span)
    ?? input.insertText?.(`${spacer}${chip.ref} `, span)) === true
}

function safeScope(sessions: NativeSessionsService, sessionId: string): unknown {
  try {
    const scope = sessions.scope?.(sessionId)
    if (scope !== undefined) return scope
  } catch {
    // Fall back to binding.ctx if scope() threw or was absent.
  }
  try {
    return sessions.binding?.(sessionId)?.ctx
  } catch {
    return undefined
  }
}

function isSessionArchived(sessionId: string, snapshot: unknown): boolean {
  const root = asRecord(snapshot)
  if (root === undefined) return false
  if (Array.isArray(root.archivedSessionIds) && root.archivedSessionIds.includes(sessionId)) return true
  if (Array.isArray(root.items)) {
    for (const item of root.items) {
      const rec = asRecord(item)
      if (Array.isArray(rec?.archivedSessionIds) && rec.archivedSessionIds.includes(sessionId)) return true
    }
  }
  return false
}

function readService<T>(context: unknown, name: string): T | undefined {
  if (typeof context !== 'object' || context === null) return undefined
  try {
    const getter = Reflect.get(context, 'get')
    if (typeof getter === 'function') return getter.call(context, name) as T | undefined
    return Reflect.get(context, name) as T | undefined
  } catch {
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
