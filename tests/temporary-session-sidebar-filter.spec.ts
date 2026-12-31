import assert from 'node:assert/strict'
import test from 'node:test'
import {
  registerHiddenWorkspaceSessionPredicate,
  registerSideSessionListOverlay,
} from '../src/client/native-workspace-store.js'

test('filters temporary sessions out of workspaces.list independently of peerHost and restores cleanly', () => {
  const listeners = new Set<() => void>()
  let baseSnapshot = {
    items: [
      { workspaceId: 'ws-1', title: 'App', sessionIds: ['main-1', 'temp-1', 'temp-2'] },
    ],
    archivedSessionIds: ['temp-2', 'archived-main'],
  }
  const listStore = {
    listeners,
    getSnapshot: () => baseSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const uiContext = {
    get: (name: string) => (name === 'workspaces' ? { list: listStore } : undefined),
  } as never

  const hidden = new Set<string>(['temp-1'])
  const filterListeners = new Set<() => void>()
  const disposeA = registerHiddenWorkspaceSessionPredicate(
    uiContext,
    (id) => hidden.has(id),
    (listener) => {
      filterListeners.add(listener)
      return () => { filterListeners.delete(listener) }
    },
  )

  const snap1 = listStore.getSnapshot() as typeof baseSnapshot
  assert.deepEqual(snap1.items[0]?.sessionIds, ['main-1', 'temp-2'])
  assert.deepEqual(snap1.archivedSessionIds, ['temp-2', 'archived-main'])

  // Composing a second independent predicate (e.g. another module) hides temp-2 as well.
  const disposeB = registerHiddenWorkspaceSessionPredicate(
    uiContext,
    (id) => id === 'temp-2',
  )
  const snap2 = listStore.getSnapshot() as typeof baseSnapshot
  assert.deepEqual(snap2.items[0]?.sessionIds, ['main-1'])
  assert.deepEqual(snap2.archivedSessionIds, ['archived-main'])

  // Promoting temp-1 removes it from hidden and notifies subscribers.
  let notified = 0
  const unsub = listStore.subscribe(() => { notified += 1 })
  hidden.delete('temp-1')
  for (const fn of filterListeners) fn()
  assert.equal(notified, 1)
  const snap3 = listStore.getSnapshot() as typeof baseSnapshot
  assert.deepEqual(snap3.items[0]?.sessionIds, ['main-1', 'temp-1'])

  // Disposing in arbitrary order preserves remaining predicate, then fully restores original store.
  disposeA()
  const snap4 = listStore.getSnapshot() as typeof baseSnapshot
  assert.deepEqual(snap4.items[0]?.sessionIds, ['main-1', 'temp-1'])
  disposeB()
  unsub()
  const restored = listStore.getSnapshot() as typeof baseSnapshot
  assert.deepEqual(restored.items[0]?.sessionIds, ['main-1', 'temp-1', 'temp-2'])
})

test('marks unpromoted temporary sessions as origin: side with parentId in sessions.list and clears on promote', () => {
  const listeners = new Set<() => void>()
  const baseSnapshot = {
    ids: ['main-1', 'temp-1'],
    byId: {
      'main-1': { id: 'main-1', displayTitle: 'Main', blank: false },
      'temp-1': { id: 'temp-1', displayTitle: 'Temp', blank: false },
    },
  }
  const sessionsListStore = {
    listeners,
    getSnapshot: () => baseSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const uiContext = {
    get: (name: string) => (name === 'sessions' ? { list: sessionsListStore } : undefined),
  } as never

  const parents = new Map<string, string>([['temp-1', 'main-1']])
  const storeListeners = new Set<() => void>()
  const dispose = registerSideSessionListOverlay(
    uiContext,
    (id) => parents.get(id),
    (listener) => {
      storeListeners.add(listener)
      return () => { storeListeners.delete(listener) }
    },
  )

  const snap1 = sessionsListStore.getSnapshot() as {
    byId: Record<string, { origin?: string; parentId?: string }>
  }
  assert.equal(snap1.byId['main-1']?.origin, undefined)
  assert.equal(snap1.byId['temp-1']?.origin, 'side')
  assert.equal(snap1.byId['temp-1']?.parentId, 'main-1')
  // Memoized reference stability for useSyncExternalStore.
  assert.equal(sessionsListStore.getSnapshot(), snap1)

  // Promoting removes temp-1 from the temporary-session map and restores its ordinary summary.
  let notified = 0
  const unsub = sessionsListStore.subscribe(() => { notified += 1 })
  parents.delete('temp-1')
  for (const fn of storeListeners) fn()
  assert.equal(notified, 1)
  const snap2 = sessionsListStore.getSnapshot() as {
    byId: Record<string, { origin?: string; parentId?: string }>
  }
  assert.equal(snap2.byId['temp-1']?.origin, undefined)
  assert.equal(snap2.byId['temp-1']?.parentId, undefined)

  unsub()
  dispose()
})
