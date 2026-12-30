import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  indexTurnExternalStates,
  isHiddenExternalContextNode,
  readContextNodeTurn,
  readEventSourceTurnStates,
  registerExternalContextInjectionFilter,
  resolveTurnExternalFromEntries,
  shouldHideExternalContextInjection,
} from '../src/client/external-context-injection.js'
import { toCliProviderId } from '../src/shared/cli-provider-route.js'
import { publishSessionAdapter, replaceSessionAdapters } from '../src/client/session-adapter-cache.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

interface MockSlotEntry {
  readonly component: ComponentType<any>
  readonly options: { id?: string; key?: string; order?: number; priority?: number; label?: unknown }
  readonly locale?: string
  readonly inject?: unknown
  readonly store?: unknown
  readonly select?: unknown
  readonly children?: Readonly<Record<string, { kind: string; scope: string }>>
}

function createMockSlots() {
  const entriesByName = new Map<string, MockSlotEntry[]>()
  const listenersByName = new Map<string, Set<() => void>>()
  const notify = (name: string) => {
    for (const listener of [...(listenersByName.get(name) ?? [])]) listener()
  }
  const slots = {
    inject(_name: string, callback: () => () => void) {
      return callback()
    },
    register(options: Record<string, unknown>, component: ComponentType<any>) {
      const name = String(options.name)
      const entry: MockSlotEntry = {
        component,
        options: {
          ...(typeof options.id === 'string' ? { id: options.id } : {}),
          ...(typeof options.key === 'string' ? { key: options.key } : {}),
          ...(typeof options.order === 'number' ? { order: options.order } : {}),
          ...(typeof options.priority === 'number' ? { priority: options.priority } : {}),
        },
        ...(typeof options.locale === 'string' ? { locale: options.locale } : {}),
        ...(options.inject === undefined ? {} : { inject: options.inject }),
      }
      const list = entriesByName.get(name) ?? []
      list.push(entry)
      entriesByName.set(name, list)
      notify(name)
      return () => {
        const current = entriesByName.get(name)
        if (current === undefined) return
        const index = current.indexOf(entry)
        if (index >= 0) current.splice(index, 1)
        notify(name)
      }
    },
    entries(name: string) {
      return [...(entriesByName.get(name) ?? [])]
    },
    subscribe(name: string, listener: () => void) {
      const set = listenersByName.get(name) ?? new Set<() => void>()
      set.add(listener)
      listenersByName.set(name, set)
      return () => { set.delete(listener) }
    },
    resolveWinner(name: string, key: string) {
      return (entriesByName.get(name) ?? [])
        .filter(entry => entry.options.key === key)
        .sort((left, right) => (left.options.priority ?? 0) - (right.options.priority ?? 0))[0]
    },
  }
  return slots
}

function contextNode(kind: string, turn?: number, form?: string) {
  return {
    kind: 'context',
    data: {
      source: { kind, ...(form === undefined ? {} : { form }) },
    },
    location: turn === undefined
      ? { kind: 'unresolved' }
      : { kind: 'step', turn: { turn }, step: { turn, step: 1 } },
  }
}

test('isHiddenExternalContextNode matches only the DSH boilerplate context injection kinds', () => {
  for (const kind of ['agent-instructions', 'ptc-mode', 'runtime-context', 'skill-catalog', 'time-context']) {
    assert.equal(isHiddenExternalContextNode(contextNode(kind, 1)), true, `${kind} should be hideable`)
  }
  for (const kind of ['session-reference', 'skill-invocation', 'tool-registry', 'user', 'unknown']) {
    assert.equal(isHiddenExternalContextNode(contextNode(kind, 1)), false, `${kind} should remain visible`)
  }
  assert.equal(isHiddenExternalContextNode(null), false)
  assert.equal(isHiddenExternalContextNode({ data: {} }), false)
})

test('readContextNodeTurn reads turn numbers from turn and step locations', () => {
  assert.equal(readContextNodeTurn({ location: { kind: 'turn', turn: { turn: 3 } } }), 3)
  assert.equal(readContextNodeTurn({ location: { kind: 'step', turn: { turn: 5 }, step: { turn: 5, step: 2 } } }), 5)
  assert.equal(readContextNodeTurn({ location: { kind: 'unresolved' } }), undefined)
  assert.equal(readContextNodeTurn({ location: { kind: 'session' } }), undefined)
})

test('indexTurnExternalStates resolves per-turn external status across mixed DSH and external Agent turns', () => {
  const entries = [
    // Turn 1: native DSH
    { event: { type: 'turn/start', data: { turn: 1 } } },
    { event: { type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4' } } } } },
    { event: { type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'deepseek-official' } } } } },
    { event: { type: 'turn/end', data: { turn: 1 } } },
    // Turn 2: switched to Codex (request/context logged)
    { event: { type: 'turn/start', data: { turn: 2 } } },
    { event: { type: 'request/context', data: { provider: toCliProviderId('codex'), model: 'gpt-5' } } },
    { event: { type: 'assistant/message', data: { turn: 2, message: { source: { kind: 'model', provider: toCliProviderId('codex') } } } } },
    { event: { type: 'turn/end', data: { turn: 2 } } },
    // Turn 3: closed turn with no provider events after an external turn must stay unresolved
    // (must NOT blindly inherit turn 2's external status, so a subsequent unmarked DSH turn stays visible)
    { event: { type: 'turn/start', data: { turn: 3 } } },
    { event: { type: 'turn/end', data: { turn: 3 } } },
    // Turn 4: open turn with no provider event yet (must stay unresolved so live selection decides)
    { event: { type: 'turn/start', data: { turn: 4 } } },
  ]

  const indexed = indexTurnExternalStates(entries)
  assert.equal(indexed.turns.get(1), false)
  assert.equal(indexed.turns.get(2), true)
  assert.equal(indexed.turns.has(3), false)
  assert.equal(indexed.turns.has(4), false)

  assert.equal(resolveTurnExternalFromEntries(entries, 1), false)
  assert.equal(resolveTurnExternalFromEntries(entries, 2), true)
  assert.equal(resolveTurnExternalFromEntries(entries, 3), undefined)
  assert.equal(resolveTurnExternalFromEntries(entries, 4), undefined)
})

test('unmarked DSH turn after an external turn stays visible via live DSH selection instead of inheriting external status', (t) => {
  replaceSessionAdapters([])
  t.after(() => replaceSessionAdapters([]))

  const slots = createMockSlots()
  const NativeContextView = ({ node }: { readonly node: { readonly data: { readonly source: { readonly kind: string } } } }) =>
    createElement('div', { 'data-native-context': node.data.source.kind }, node.data.source.kind)
  slots.register({ name: 'conversation.chat.node', key: 'context', locale: 'chat' }, NativeContextView)

  const entries = [
    { event: { type: 'turn/start', data: { turn: 1 } } },
    { event: { type: 'request/context', data: { provider: toCliProviderId('codex'), model: 'gpt-5' } } },
    { event: { type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: toCliProviderId('codex') } } } } },
    { event: { type: 'turn/end', data: { turn: 1 } } },
    // Subsequent DSH turn with no provider events logged
    { event: { type: 'turn/start', data: { turn: 2 } } },
    { event: { type: 'turn/end', data: { turn: 2 } } },
  ]

  const dispose = registerExternalContextInjectionFilter({
    slots,
    sessions: {
      binding: () => ({
        eventSource: {
          getSnapshot: () => ({ entries }),
          subscribe: () => () => undefined,
        },
      }),
    },
  } as never)
  t.after(dispose)

  const winner = slots.resolveWinner('conversation.chat.node', 'context')!
  const injected = (winner.inject as (id: string) => Record<string, unknown>)('mixed-after-external')

  // Turn 1 (Codex) stays hidden even when current session switched back to DSH
  assert.equal(renderToStaticMarkup(createElement(winner.component, {
    ...injected,
    node: contextNode('runtime-context', 1),
    useSession: (select: (state: { modelSelection?: { provider?: string } }) => unknown) =>
      select({ modelSelection: { provider: 'deepseek-official' } }),
  })), '')

  // Turn 2 (unmarked DSH turn after Codex turn) falls back to live DSH selection and stays visible
  assert.match(renderToStaticMarkup(createElement(winner.component, {
    ...injected,
    node: contextNode('runtime-context', 2),
    useSession: (select: (state: { modelSelection?: { provider?: string } }) => unknown) =>
      select({ modelSelection: { provider: 'deepseek-official' } }),
  })), /runtime-context/)
})

test('shouldHideExternalContextInjection prioritizes turn evidence and falls back to live selection on open turns', () => {
  const node = contextNode('runtime-context', 1)
  // Historical DSH turn stays visible even after session switches to Codex
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: false, liveProvider: toCliProviderId('codex'), cachedAdapterId: 'codex',
  }), false)
  // Historical Codex turn stays hidden even after session switches back to DSH
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: true, liveProvider: 'deepseek-official', cachedAdapterId: 'dsh',
  }), true)
  // Open turn uses live modelSelection first, then cachedAdapterId
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: undefined, liveProvider: toCliProviderId('claude-code'), cachedAdapterId: 'dsh',
  }), true)
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: undefined, liveProvider: 'deepseek-official', cachedAdapterId: 'codex',
  }), false)
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: undefined, liveProvider: undefined, cachedAdapterId: 'codex',
  }), true)
  assert.equal(shouldHideExternalContextInjection({
    node, turnExternal: undefined, liveProvider: undefined, cachedAdapterId: 'dsh',
  }), false)
  // Non-hidden context kind (session-reference) is never hidden
  assert.equal(shouldHideExternalContextInjection({
    node: contextNode('session-reference', 2, 'recall'), turnExternal: true, liveProvider: toCliProviderId('codex'), cachedAdapterId: 'codex',
  }), false)
})

test('registerExternalContextInjectionFilter wraps native context slot, hides per-turn external boilerplate, and cleans up on dispose', (t) => {
  replaceSessionAdapters([])
  t.after(() => replaceSessionAdapters([]))

  const slots = createMockSlots()
  const NativeContextView = ({ node }: { readonly node: { readonly data: { readonly source: { readonly kind: string } } } }) =>
    createElement('div', { 'data-native-context': node.data.source.kind }, node.data.source.kind)
  slots.register({ name: 'conversation.chat.node', key: 'context', locale: 'chat' }, NativeContextView)

  const sessionEntries = [
    { event: { type: 'turn/start', data: { turn: 1 } } },
    { event: { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-v4' } } },
    { event: { type: 'turn/end', data: { turn: 1 } } },
    { event: { type: 'turn/start', data: { turn: 2 } } },
    { event: { type: 'request/context', data: { provider: toCliProviderId('codex'), model: 'gpt-5' } } },
    { event: { type: 'turn/end', data: { turn: 2 } } },
    { event: { type: 'turn/start', data: { turn: 3 } } },
  ]

  const services = {
    slots,
    sessions: {
      binding(id: string) {
        if (id !== 'mixed-session') return undefined
        return {
          eventSource: {
            getSnapshot: () => ({ entries: sessionEntries }),
            subscribe: () => () => undefined,
          },
        }
      },
    },
  } as never

  const dispose = registerExternalContextInjectionFilter(services)
  const winner = slots.resolveWinner('conversation.chat.node', 'context')
  assert.notEqual(winner, undefined)
  assert.notEqual(winner!.component, NativeContextView)

  const renderNode = (node: unknown, sessionId = 'mixed-session', liveProvider?: string) => {
    const injected = typeof winner!.inject === 'function' ? (winner!.inject as (id: string) => Record<string, unknown>)(sessionId) : {}
    return renderToStaticMarkup(createElement(winner!.component, {
      ...injected,
      node,
      useSession: (select: (state: { modelSelection?: { provider?: string } }) => unknown) =>
        select(liveProvider === undefined ? {} : { modelSelection: { provider: liveProvider } }),
    }))
  }

  // Turn 1 (DSH): all 4 kinds remain visible
  assert.match(renderNode(contextNode('agent-instructions', 1)), /agent-instructions/)
  assert.match(renderNode(contextNode('runtime-context', 1)), /runtime-context/)
  assert.match(renderNode(contextNode('skill-catalog', 1)), /skill-catalog/)
  assert.match(renderNode(contextNode('time-context', 1)), /time-context/)

  // Turn 2 (Codex): all 4 boilerplate kinds hidden, session-reference still visible
  assert.equal(renderNode(contextNode('agent-instructions', 2)), '')
  assert.equal(renderNode(contextNode('runtime-context', 2)), '')
  assert.equal(renderNode(contextNode('skill-catalog', 2)), '')
  assert.equal(renderNode(contextNode('time-context', 2)), '')
  assert.match(renderNode(contextNode('session-reference', 2, 'recall')), /session-reference/)

  // Turn 3 (open, no header yet): uses live modelSelection or adapter cache
  assert.equal(renderNode(contextNode('time-context', 3), 'mixed-session', toCliProviderId('claude-code')), '')
  assert.match(renderNode(contextNode('time-context', 3), 'mixed-session', 'deepseek-official'), /time-context/)

  publishSessionAdapter('cached-external-session', 'claude-code')
  assert.equal(renderNode(contextNode('runtime-context', 1), 'cached-external-session'), '')

  // Disposing restores the native component as winner
  dispose()
  assert.equal(slots.resolveWinner('conversation.chat.node', 'context')?.component, NativeContextView)
})

test('registerExternalContextInjectionFilter follows native slot replacement and reacts to eventSource and adapter cache updates', (t) => {
  replaceSessionAdapters([])
  t.after(() => replaceSessionAdapters([]))

  const slots = createMockSlots()
  const NativeV1 = ({ node }: { readonly node: { readonly data: { readonly source: { readonly kind: string } } } }) =>
    createElement('div', { 'data-version': 'v1' }, node.data.source.kind)
  const NativeV2 = ({ node }: { readonly node: { readonly data: { readonly source: { readonly kind: string } } } }) =>
    createElement('div', { 'data-version': 'v2' }, node.data.source.kind)
  const removeV1 = slots.register({ name: 'conversation.chat.node', key: 'context', locale: 'chat' }, NativeV1)

  let entries: readonly unknown[] = [
    { event: { type: 'turn/start', data: { turn: 1 } } },
  ]
  const eventListeners = new Set<() => void>()
  const emitEvents = (next: readonly unknown[]) => {
    entries = next
    for (const listener of [...eventListeners]) listener()
  }

  const dispose = registerExternalContextInjectionFilter({
    slots,
    sessions: {
      binding: (id: string) => id !== 'reactive-session' ? undefined : {
        eventSource: {
          getSnapshot: () => ({ entries }),
          subscribe: (listener: () => void) => {
            eventListeners.add(listener)
            return () => { eventListeners.delete(listener) }
          },
        },
      },
    },
  } as never)
  t.after(dispose)

  // Replace native entry (simulating hot reload / later mount)
  removeV1()
  slots.register({ name: 'conversation.chat.node', key: 'context', locale: 'chat' }, NativeV2)

  const winner = slots.resolveWinner('conversation.chat.node', 'context')!
  assert.notEqual(winner.component, NativeV2)
  const injected = (winner.inject as (id: string) => Record<string, unknown>)('reactive-session')
  const node = contextNode('time-context', 1)

  const outerProps = { ...injected, node }
  const outer = createHookRenderer(winner.component as (props: Record<string, unknown>) => any, outerProps, { checkHookOrder: true })
  t.after(() => outer.dispose())
  const guardedElement = outer.render()
  assert.notEqual(guardedElement, null)

  const inner = createHookRenderer(
    guardedElement.type as (props: Record<string, unknown>) => any,
    guardedElement.props as Record<string, unknown>,
    { checkHookOrder: true },
  )
  t.after(() => inner.dispose())

  // Initially unresolved turn + empty cache -> renders NativeV2 and subscribes to eventSource
  assert.equal(inner.render()?.type, NativeV2)
  assert.equal(eventListeners.size, 1)

  // Publishing external adapter to cache triggers subscription and hides the row
  publishSessionAdapter('reactive-session', 'codex')
  assert.equal(inner.render(), null)
  assert.equal(eventListeners.size, 1, 're-render keeps the same eventSource subscription without churn')

  // Once eventSource receives a native DSH request/context for turn 1, turn evidence overrides cache and shows NativeV2
  emitEvents([
    { event: { type: 'turn/start', data: { turn: 1 } } },
    { event: { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-v4' } } },
  ])
  assert.equal(inner.render()?.type, NativeV2)

  // Unmounting cleans up the eventSource subscription
  inner.dispose()
  assert.equal(eventListeners.size, 0)
})

/**
 * Mirrors DSH `MutableSessionEventSource`: each publish creates a snapshot whose
 * `entries` getter copies the whole window on first read. `materialized` counts copies.
 */
function createDshLikeEventSource(initial: readonly unknown[] = []) {
  let window: readonly unknown[] = initial
  let revision = 0
  let materialized = 0
  const listeners = new Set<() => void>()
  const makeSnapshot = (change: unknown) => {
    const current = window
    let entries: readonly unknown[] | undefined
    return {
      get entries() {
        if (entries === undefined) { materialized += 1; entries = [...current] }
        return entries
      },
      hasMore: false,
      revision,
      change,
    }
  }
  let snapshot = makeSnapshot({ kind: 'replace', entries: initial })
  const publish = (next: readonly unknown[], change: unknown, notify = true) => {
    window = next
    revision += 1
    snapshot = makeSnapshot(change)
    if (notify) for (const listener of [...listeners]) listener()
  }
  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    get materialized() { return materialized },
    get listenerCount() { return listeners.size },
    get window() { return window },
    append(entry: unknown, notify = true) { publish([...window, entry], { kind: 'append', entries: [entry] }, notify) },
    prepend(entries: readonly unknown[]) { publish([...entries, ...window], { kind: 'prepend', entries }) },
    replace(entries: readonly unknown[]) { publish(entries, { kind: 'replace', entries }) },
    settle(attemptId: string, entry?: { event: { seq: number } }) {
      const kept = window.filter((candidate) => {
        const record = candidate as { type?: string; event?: { data?: { attemptId?: string } } }
        return record.type !== 'transient' || record.event?.data?.attemptId !== attemptId
      })
      if (entry !== undefined) {
        const index = kept.findIndex((candidate) => ((candidate as { event: { seq: number } }).event.seq > entry.event.seq))
        if (index < 0) kept.push(entry)
        else kept.splice(index, 0, entry)
      }
      publish(kept, { kind: 'settle-assistant', attemptId, ...(entry === undefined ? {} : { entry }) })
    },
  }
}

let nextSeq = 1
const durable = (type: string, data: Record<string, unknown>) => ({ type: 'event', event: { type, seq: nextSeq++, time: 0, data } })
const liveChunk = (attemptId: string, turn: number) => ({
  type: 'transient',
  event: { type: 'assistant/live-chunk', seq: nextSeq - 0.5, time: 0, data: { attemptId, turn, step: 1, chunk: { type: 'text', text: 'x' } } },
})

test('readEventSourceTurnStates folds streamed appends without copying the event window', () => {
  const feed = createDshLikeEventSource([
    durable('turn/start', { turn: 1 }),
    durable('request/context', { provider: 'deepseek-official' }),
    durable('turn/end', { turn: 1 }),
  ])
  assert.equal(readEventSourceTurnStates(feed.source).get(1), false)
  assert.equal(feed.materialized, 1, 'the first read builds the index from the window once')

  feed.append(durable('turn/start', { turn: 2 }))
  assert.equal(readEventSourceTurnStates(feed.source).has(2), false)
  feed.append(durable('request/context', { provider: toCliProviderId('codex') }))
  assert.equal(readEventSourceTurnStates(feed.source).get(2), true)
  for (let index = 0; index < 500; index += 1) {
    feed.append(liveChunk('attempt-2', 2))
    assert.equal(readEventSourceTurnStates(feed.source).get(2), true)
  }
  assert.equal(feed.materialized, 1, 'live chunks must not materialize the window')

  // Settlement that only drops live chunks keeps the incremental path.
  feed.settle('attempt-2')
  assert.equal(readEventSourceTurnStates(feed.source).get(2), true)
  assert.equal(feed.materialized, 1)

  // A durable settlement may be inserted mid-window, so it rebuilds once.
  feed.append(liveChunk('attempt-3', 2))
  readEventSourceTurnStates(feed.source)
  feed.settle('attempt-3', durable('assistant/message', { turn: 2, message: { source: { kind: 'model', provider: toCliProviderId('codex') } } }))
  assert.equal(readEventSourceTurnStates(feed.source).get(2), true)
  assert.equal(feed.materialized, 2)

  // Older history changes the fold's starting state, so prepend rebuilds.
  feed.prepend([durable('turn/start', { turn: 0 }), durable('request/header', { header: { config: { provider: toCliProviderId('claude-code') } } })])
  assert.equal(readEventSourceTurnStates(feed.source).get(0), true)
  assert.equal(feed.materialized, 3)

  // A revision the index never saw cannot be folded and rebuilds.
  feed.append(durable('turn/start', { turn: 3 }), false)
  feed.append(durable('request/context', { provider: 'deepseek-official' }), false)
  assert.equal(readEventSourceTurnStates(feed.source).get(3), false)
  assert.equal(feed.materialized, 4)

  feed.replace([durable('turn/start', { turn: 9 }), durable('request/context', { provider: toCliProviderId('codex') })])
  assert.deepEqual([...readEventSourceTurnStates(feed.source)], [[9, true]])
  assert.equal(feed.materialized, 5)
})

test('readEventSourceTurnStates matches a full scan after every order-sensitive window change', () => {
  const fullScan = (feed: ReturnType<typeof createDshLikeEventSource>) => [...indexTurnExternalStates([...feed.window]).turns]
  const assertMatchesFullScan = (feed: ReturnType<typeof createDshLikeEventSource>, step: string) => {
    assert.deepEqual([...readEventSourceTurnStates(feed.source)], fullScan(feed), step)
  }
  const message = (seq: number, turn: number, provider: string) => ({
    type: 'event',
    event: { type: 'assistant/message', seq, time: 0, data: { turn, message: { source: { kind: 'model', provider } } } },
  })
  const at = (seq: number, type: string, data: Record<string, unknown>) => ({ type: 'event', event: { type, seq, time: 0, data } })

  // A durable settlement with a lower seq lands before newer native evidence, so the native provider wins.
  const settled = createDshLikeEventSource([at(100, 'turn/start', { turn: 5 }), message(103, 5, 'deepseek-official')])
  assertMatchesFullScan(settled, 'initial window')
  settled.append({ type: 'transient', event: { type: 'assistant/live-chunk', seq: 104, time: 0, data: { attemptId: 'late', turn: 5, step: 1, chunk: {} } } })
  assertMatchesFullScan(settled, 'live chunk')
  settled.settle('late', message(101, 5, toCliProviderId('codex')) as never)
  assert.equal(readEventSourceTurnStates(settled.source).get(5), false, 'a tail append would wrongly report the external provider')
  assertMatchesFullScan(settled, 'mid-window settlement')

  // A window starting mid-turn ignores provider evidence until older history supplies the turn start.
  const paged = createDshLikeEventSource([at(201, 'request/context', { provider: toCliProviderId('codex') })])
  assert.equal(readEventSourceTurnStates(paged.source).has(7), false)
  paged.prepend([at(200, 'turn/start', { turn: 7 })])
  assert.equal(readEventSourceTurnStates(paged.source).get(7), true, 'prepend must re-attribute existing evidence')
  assertMatchesFullScan(paged, 'prepend')

  paged.append(at(202, 'turn/end', { turn: 7 }), false)
  paged.append(at(203, 'turn/start', { turn: 8 }), false)
  assertMatchesFullScan(paged, 'skipped revision')
  paged.append(at(204, 'request/context', { provider: 'deepseek-official' }))
  assertMatchesFullScan(paged, 'append after rebuild')
  paged.replace([at(300, 'turn/start', { turn: 1 })])
  assertMatchesFullScan(paged, 'replace')
})

test('readEventSourceTurnStates keeps the open turn across appends exactly like a full scan', () => {
  const feed = createDshLikeEventSource()
  readEventSourceTurnStates(feed.source)
  const appended = [
    durable('turn/start', { turn: 1 }),
    durable('request/header', { header: { config: { provider: 'deepseek-official' } } }),
    durable('turn/end', { turn: 1 }),
    durable('turn/start', { turn: 2 }),
    durable('step/start', { turn: 2, step: 1 }),
    liveChunk('attempt-a', 2),
    durable('request/context', { provider: toCliProviderId('codex') }),
    durable('turn/end', { turn: 2 }),
    // No open turn: provider evidence must not attach to the closed turn.
    durable('request/context', { provider: 'deepseek-official' }),
    durable('turn/start', { turn: 3 }),
  ]
  for (const entry of appended) {
    feed.append(entry)
    assert.deepEqual([...readEventSourceTurnStates(feed.source)], [...indexTurnExternalStates([...feed.window]).turns])
  }
  assert.equal(feed.materialized, 1, 'only the initial build reads the window')
})

test('readEventSourceTurnStates falls back to the array-keyed cache on hosts without window revisions', () => {
  const entries = [durable('turn/start', { turn: 1 }), durable('request/context', { provider: toCliProviderId('codex') })]
  const source = { getSnapshot: () => ({ entries }), subscribe: () => () => undefined }
  assert.equal(readEventSourceTurnStates(source).get(1), true)
  assert.equal(readEventSourceTurnStates(source), indexTurnExternalStates(entries).turns)
})

test('context nodes subscribe to the event source only when their turn is known, and streaming does not copy history', (t) => {
  replaceSessionAdapters([])
  t.after(() => replaceSessionAdapters([]))

  const slots = createMockSlots()
  const NativeContextView = () => createElement('div', null, 'native')
  slots.register({ name: 'conversation.chat.node', key: 'context', locale: 'chat' }, NativeContextView)
  const feed = createDshLikeEventSource([
    durable('turn/start', { turn: 1 }),
    durable('request/context', { provider: toCliProviderId('codex') }),
  ])
  const dispose = registerExternalContextInjectionFilter({
    slots,
    sessions: { binding: (id: string) => id === 'streaming-session' ? { eventSource: feed.source } : undefined },
  } as never)
  t.after(dispose)

  const winner = slots.resolveWinner('conversation.chat.node', 'context')!
  const injected = (winner.inject as (id: string) => Record<string, unknown>)('streaming-session')
  const mountGuarded = (node: unknown) => {
    const outer = createHookRenderer(winner.component as (props: Record<string, unknown>) => any, { ...injected, node })
    t.after(() => outer.dispose())
    const element = outer.render()
    const inner = createHookRenderer(element.type as (props: Record<string, unknown>) => any, element.props as Record<string, unknown>, { checkHookOrder: true })
    t.after(() => inner.dispose())
    return inner
  }

  const unresolved = mountGuarded(contextNode('runtime-context'))
  assert.equal(unresolved.render()?.type, NativeContextView)
  assert.equal(feed.listenerCount, 0, 'a node without a turn has no history evidence to watch')

  const guarded = [1, 1, 1].map(() => mountGuarded(contextNode('runtime-context', 1)))
  for (const view of guarded) assert.equal(view.render(), null)
  assert.equal(feed.listenerCount, 3)
  const copiesBeforeStreaming = feed.materialized

  // React reads every subscriber's snapshot synchronously on each publish; the
  // fixture only marks the view dirty, so read once per chunk to match.
  for (let index = 0; index < 200; index += 1) {
    feed.append(liveChunk('attempt-1', 1))
    assert.equal(guarded[0]!.render(), null)
  }
  for (const view of guarded) assert.equal(view.render(), null)
  assert.equal(feed.materialized, copiesBeforeStreaming, 'streamed chunks never copy the event window')
})

test('registerExternalContextInjectionFilter degrades safely when slots are unavailable', () => {
  const dispose = registerExternalContextInjectionFilter({} as never)
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})
