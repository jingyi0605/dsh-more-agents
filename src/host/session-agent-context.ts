import { AsyncLocalStorage } from 'node:async_hooks'

const suppressDefaultAgentStorage = new AsyncLocalStorage<boolean>()
const suppressLastUsedRecordStorage = new AsyncLocalStorage<boolean>()
const nonRegularSessionGuards = new Set<(sessionId: string) => boolean>()

/**
 * Run a non-user session creation path (temporary session, MCP session_create,
 * workspace anchor, cross-host proxy/switch, explicit session activation)
 * without applying the global last-used Agent default.
 */
export function runWithoutDefaultSessionAgent<T>(fn: () => T): T {
  return suppressDefaultAgentStorage.run(true, fn)
}

/** Whether the current async execution context must skip automatic default Agent binding. */
export function isDefaultSessionAgentSuppressed(): boolean {
  return suppressDefaultAgentStorage.getStore() === true
}

/**
 * Run an internal session binding write (e.g., temporary session inheritance,
 * Workspace MCP session_create) without overwriting the global last-used Agent record.
 */
export function runWithoutLastSessionAgentRecord<T>(fn: () => T): T {
  return suppressLastUsedRecordStorage.run(true, fn)
}

/** Whether the current async execution context must skip recording the global last-used Agent. */
export function isLastSessionAgentRecordSuppressed(): boolean {
  return suppressLastUsedRecordStorage.getStore() === true
}

/**
 * Register a synchronous predicate identifying sessions that are not ordinary
 * user sessions (such as temporary sessions) so they never pollute the global
 * last-used Agent record.
 */
export function registerNonRegularSessionGuard(predicate: (sessionId: string) => boolean): () => void {
  nonRegularSessionGuards.add(predicate)
  return () => {
    nonRegularSessionGuards.delete(predicate)
  }
}

/** Whether any active guard marks `sessionId` as a non-regular session. */
export function isNonRegularSession(sessionId: string): boolean {
  const id = sessionId.trim()
  if (id === '') return false
  for (const predicate of nonRegularSessionGuards) {
    try {
      if (predicate(id)) return true
    } catch {
      // A failing guard must not break ordinary session recording.
    }
  }
  return false
}
