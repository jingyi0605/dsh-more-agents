import type { Context } from '@deepseek-ai/cordis'

/** DSH 原生 Workspace 列表 Store；消费方只用到这两条读取通道。 */
export interface NativeWorkspaceListStore {
  getSnapshot: () => unknown
  subscribe: (listener: () => void) => () => void
}

/** 原生 Workspace 列表项的最小结构；PeerHost 虚拟工作区也由这份读取提供。 */
export interface NativeWorkspaceRecord {
  readonly workspaceId: string
  readonly path?: string
  /** 用于界面展示的真实工作区路径；远程工作区的 `path` 保留为虚拟路由路径。 */
  readonly workspacePath?: string
  readonly title: string
  /** 远程工作区所属的目标 Host；本机工作区没有该字段。 */
  readonly hostId?: string
  /** 远程工作区所属 Host 的友好名称；缺失时由界面回退到 hostId。 */
  readonly hostLabel?: string
  /** 远程工作区所属 Host 的配置颜色；非法值由显示层回退到稳定推导色。 */
  readonly hostColor?: string
  readonly sessionIds: readonly string[]
}

/** `workspaces.list` 快照的最小结构；归档集合是 Registry 级共享的一份列表。 */
export interface NativeWorkspaceSnapshot {
  readonly items: readonly NativeWorkspaceRecord[]
  readonly archivedSessionIds: readonly string[]
}

/**
 * 读取原生 Workspace 列表 Store 对象本身。
 *
 * PeerHost 顺序投影必须就地改写这个对象的方法，归档入口只读它的快照。
 */
export function readNativeWorkspaceListStore(uiContext: Context | undefined): NativeWorkspaceListStore | undefined {
  const store = readNativeService(uiContext, 'workspaces', 'list')
  if (!isRecord(store) || typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
  return store as unknown as NativeWorkspaceListStore
}

/** 读取原生 Workspace 快照；形状不符或服务缺失时返回 undefined，调用方退回原生 Remote。 */
export function readNativeWorkspaceSnapshot(uiContext: Context | undefined): NativeWorkspaceSnapshot | undefined {
  const store = readNativeWorkspaceListStore(uiContext)
  return parseNativeWorkspaceSnapshot(store?.getSnapshot())
}

interface FilterableWorkspaceStore extends NativeWorkspaceListStore {
  invalidate?: (immediate?: boolean) => void
  listeners?: Set<() => void>
}

interface WorkspaceFilterEntry {
  readonly predicate: (sessionId: string) => boolean
  readonly disposeSubscribe: () => void
}

interface WorkspaceFilterState {
  readonly entries: Set<WorkspaceFilterEntry>
  readonly ownsGetSnapshot: boolean
  readonly originalGetSnapshot: () => unknown
  readonly ownsSubscribe: boolean
  readonly originalSubscribe: (listener: () => void) => () => void
  readonly wrappedListeners: Set<() => void>
  readonly localListeners: Set<() => void>
  version: number
  cachedBase: unknown
  cachedVersion: number
  cachedFiltered: unknown
}

const workspaceFilterStates = new WeakMap<FilterableWorkspaceStore, WorkspaceFilterState>()

/**
 * Composable, order-independent filter for hiding specific `sessionId`s from DSH's
 * native `workspaces.list` sidebar store without depending on `peerHost` being enabled.
 */
export function registerHiddenWorkspaceSessionPredicate(
  uiContext: Context | undefined,
  predicate: (sessionId: string) => boolean,
  subscribe?: (listener: () => void) => () => void,
): () => void {
  const immediate = readNativeWorkspaceListStore(uiContext) as FilterableWorkspaceStore | undefined
  if (immediate !== undefined) {
    return attachWorkspaceSessionFilter(immediate, predicate, subscribe)
  }
  const injectable = uiContext as {
    inject?: (deps: readonly string[], callback: (scope: Context) => void) => { dispose(): void }
  } | undefined
  if (typeof injectable?.inject !== 'function') return () => undefined
  let disposed = false
  let unmount: (() => void) | undefined
  const fiber = injectable.inject(['workspaces'], (scope) => {
    if (disposed || unmount !== undefined) return
    const delayed = readNativeWorkspaceListStore(scope) as FilterableWorkspaceStore | undefined
    if (delayed === undefined) return
    unmount = attachWorkspaceSessionFilter(delayed, predicate, subscribe)
  })
  return () => {
    disposed = true
    unmount?.()
    unmount = undefined
    fiber?.dispose()
  }
}

function attachWorkspaceSessionFilter(
  store: FilterableWorkspaceStore,
  predicate: (sessionId: string) => boolean,
  subscribe?: (listener: () => void) => () => void,
): () => void {
  let state = workspaceFilterStates.get(store)
  if (state === undefined) {
    const ownsGetSnapshot = Object.hasOwn(store, 'getSnapshot')
    const ownsSubscribe = Object.hasOwn(store, 'subscribe')
    const originalGetSnapshot = store.getSnapshot
    const originalSubscribe = store.subscribe
    const nextState: WorkspaceFilterState = {
      entries: new Set(),
      ownsGetSnapshot,
      originalGetSnapshot,
      ownsSubscribe,
      originalSubscribe,
      wrappedListeners: new Set(),
      localListeners: new Set(),
      version: 0,
      cachedBase: undefined,
      cachedVersion: -1,
      cachedFiltered: undefined,
    }
    store.getSnapshot = function filteredGetSnapshot(this: unknown): unknown {
      const base = nextState.originalGetSnapshot.call(this)
      if (base === nextState.cachedBase && nextState.version === nextState.cachedVersion) {
        return nextState.cachedFiltered
      }
      nextState.cachedBase = base
      nextState.cachedVersion = nextState.version
      nextState.cachedFiltered = filterWorkspaceSnapshotByPredicates(base, nextState.entries)
      return nextState.cachedFiltered
    }
    store.subscribe = function filteredSubscribe(this: unknown, listener: () => void): () => void {
      const disposeStore = nextState.originalSubscribe.call(this, listener)
      if (typeof store.invalidate === 'function') return disposeStore
      nextState.wrappedListeners.add(listener)
      nextState.localListeners.add(listener)
      return () => {
        nextState.wrappedListeners.delete(listener)
        nextState.localListeners.delete(listener)
        disposeStore()
      }
    }
    workspaceFilterStates.set(store, nextState)
    state = nextState
  }

  const notify = (): void => {
    state!.version += 1
    if (typeof store.invalidate === 'function') {
      store.invalidate.call(store)
      return
    }
    for (const listener of [...state!.localListeners]) {
      try { listener() } catch { /* ignore listener errors */ }
    }
    if (store.listeners instanceof Set) {
      for (const listener of [...store.listeners]) {
        if (state!.wrappedListeners.has(listener)) continue
        try { listener() } catch { /* ignore listener errors */ }
      }
    }
  }

  const entry: WorkspaceFilterEntry = {
    predicate,
    disposeSubscribe: subscribe?.(notify) ?? (() => undefined),
  }
  state.entries.add(entry)
  notify()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    entry.disposeSubscribe()
    state!.entries.delete(entry)
    if (state!.entries.size === 0) {
      workspaceFilterStates.delete(store)
      if (state!.ownsGetSnapshot) store.getSnapshot = state!.originalGetSnapshot
      else delete (store as { getSnapshot?: unknown }).getSnapshot
      if (state!.ownsSubscribe) store.subscribe = state!.originalSubscribe
      else delete (store as { subscribe?: unknown }).subscribe
      if (typeof store.invalidate === 'function') store.invalidate.call(store)
      else {
        for (const listener of [...state!.localListeners]) {
          try { listener() } catch { /* ignore listener errors */ }
        }
      }
      return
    }
    notify()
  }
}

function filterWorkspaceSnapshotByPredicates(
  base: unknown,
  entries: ReadonlySet<WorkspaceFilterEntry>,
): unknown {
  if (entries.size === 0 || !isRecord(base) || !Array.isArray(base.items)) return base
  const isHidden = (sessionId: string): boolean => {
    for (const entry of entries) {
      if (entry.predicate(sessionId)) return true
    }
    return false
  }
  let changed = false
  const nextItems = base.items.map((raw) => {
    if (!isRecord(raw) || !Array.isArray(raw.sessionIds)) return raw
    const filteredIds = raw.sessionIds.filter((id) => typeof id !== 'string' || !isHidden(id))
    const archivedList = Array.isArray(raw.archivedSessionIds) ? raw.archivedSessionIds : undefined
    const filteredArchived = archivedList?.filter((id) => typeof id !== 'string' || !isHidden(id))
    const idsChanged = filteredIds.length !== raw.sessionIds.length
    const archivedChanged = archivedList !== undefined && filteredArchived !== undefined && filteredArchived.length !== archivedList.length
    if (!idsChanged && !archivedChanged) return raw
    changed = true
    return {
      ...raw,
      sessionIds: filteredIds,
      ...(filteredArchived === undefined ? {} : { archivedSessionIds: filteredArchived }),
    }
  })
  const topArchived = Array.isArray(base.archivedSessionIds) ? base.archivedSessionIds : undefined
  const nextTopArchived = topArchived?.filter((id) => typeof id !== 'string' || !isHidden(id))
  const topArchivedChanged = topArchived !== undefined && nextTopArchived !== undefined && nextTopArchived.length !== topArchived.length
  if (!changed && !topArchivedChanged) return base
  return {
    ...base,
    items: nextItems,
    ...(nextTopArchived === undefined ? {} : { archivedSessionIds: nextTopArchived }),
  }
}

interface SideSessionOverlayEntry {
  readonly resolveParentId: (sessionId: string) => string | undefined
  readonly disposeSubscribe: () => void
}

interface SideSessionOverlayState {
  readonly entries: Set<SideSessionOverlayEntry>
  readonly ownsGetSnapshot: boolean
  readonly originalGetSnapshot: () => unknown
  readonly ownsSubscribe: boolean
  readonly originalSubscribe: (listener: () => void) => () => void
  readonly wrappedListeners: Set<() => void>
  readonly localListeners: Set<() => void>
  version: number
  cachedBase: unknown
  cachedVersion: number
  cachedProjected: unknown
}

const sideSessionOverlayStates = new WeakMap<FilterableWorkspaceStore, SideSessionOverlayState>()

/**
 * Composable, order-independent overlay on DSH's `sessions.list` store that marks unpromoted
 * temporary sessions with `origin: 'side'` and `parentId`.
 *
 * Unlike stripping `sessionId` from `workspaces.list`, keeping workspace membership intact lets
 * DSH's `ConversationContent` recognize the bound workspace immediately (no "Choose workspace"
 * blocker), while DSH's `WorkspaceBrowser` (`tree.ts`) hides `origin === 'side'` rows from both
 * workspace groups and the "Ungrouped" bucket and preserves parent ancestry breadcrumbs.
 */
export function registerSideSessionListOverlay(
  uiContext: Context | undefined,
  resolveParentId: (sessionId: string) => string | undefined,
  subscribe?: (listener: () => void) => () => void,
): () => void {
  const immediate = readNativeSessionListStore(uiContext)
  if (immediate !== undefined) {
    return attachSideSessionOverlay(immediate, resolveParentId, subscribe)
  }
  const injectable = uiContext as {
    inject?: (deps: readonly string[], callback: (scope: Context) => void) => { dispose(): void }
  } | undefined
  if (typeof injectable?.inject !== 'function') return () => undefined
  let disposed = false
  let unmount: (() => void) | undefined
  const fiber = injectable.inject(['sessions'], (scope) => {
    if (disposed || unmount !== undefined) return
    const delayed = readNativeSessionListStore(scope)
    if (delayed === undefined) return
    unmount = attachSideSessionOverlay(delayed, resolveParentId, subscribe)
  })
  return () => {
    disposed = true
    unmount?.()
    unmount = undefined
    fiber?.dispose()
  }
}

function readNativeSessionListStore(uiContext: Context | undefined): FilterableWorkspaceStore | undefined {
  const store = readNativeService(uiContext, 'sessions', 'list')
  if (!isRecord(store) || typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
  return store as unknown as FilterableWorkspaceStore
}

function attachSideSessionOverlay(
  store: FilterableWorkspaceStore,
  resolveParentId: (sessionId: string) => string | undefined,
  subscribe?: (listener: () => void) => () => void,
): () => void {
  let state = sideSessionOverlayStates.get(store)
  if (state === undefined) {
    const ownsGetSnapshot = Object.hasOwn(store, 'getSnapshot')
    const ownsSubscribe = Object.hasOwn(store, 'subscribe')
    const originalGetSnapshot = store.getSnapshot
    const originalSubscribe = store.subscribe
    const nextState: SideSessionOverlayState = {
      entries: new Set(),
      ownsGetSnapshot,
      originalGetSnapshot,
      ownsSubscribe,
      originalSubscribe,
      wrappedListeners: new Set(),
      localListeners: new Set(),
      version: 0,
      cachedBase: undefined,
      cachedVersion: -1,
      cachedProjected: undefined,
    }
    store.getSnapshot = function projectedSessionListGetSnapshot(this: unknown): unknown {
      const base = nextState.originalGetSnapshot.call(this)
      if (base === nextState.cachedBase && nextState.version === nextState.cachedVersion) {
        return nextState.cachedProjected
      }
      nextState.cachedBase = base
      nextState.cachedVersion = nextState.version
      nextState.cachedProjected = projectSideSessionsSnapshot(base, nextState.entries)
      return nextState.cachedProjected
    }
    store.subscribe = function projectedSessionListSubscribe(this: unknown, listener: () => void): () => void {
      const disposeStore = nextState.originalSubscribe.call(this, listener)
      if (typeof store.invalidate === 'function') return disposeStore
      nextState.wrappedListeners.add(listener)
      nextState.localListeners.add(listener)
      return () => {
        nextState.wrappedListeners.delete(listener)
        nextState.localListeners.delete(listener)
        disposeStore()
      }
    }
    sideSessionOverlayStates.set(store, nextState)
    state = nextState
  }

  const notify = (): void => {
    state!.version += 1
    if (typeof store.invalidate === 'function') {
      store.invalidate.call(store)
      return
    }
    for (const listener of [...state!.localListeners]) {
      try { listener() } catch { /* ignore listener errors */ }
    }
    if (store.listeners instanceof Set) {
      for (const listener of [...store.listeners]) {
        if (state!.wrappedListeners.has(listener)) continue
        try { listener() } catch { /* ignore listener errors */ }
      }
    }
  }

  const entry: SideSessionOverlayEntry = {
    resolveParentId,
    disposeSubscribe: subscribe?.(notify) ?? (() => undefined),
  }
  state.entries.add(entry)
  notify()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    entry.disposeSubscribe()
    state!.entries.delete(entry)
    if (state!.entries.size === 0) {
      sideSessionOverlayStates.delete(store)
      if (state!.ownsGetSnapshot) store.getSnapshot = state!.originalGetSnapshot
      else delete (store as { getSnapshot?: unknown }).getSnapshot
      if (state!.ownsSubscribe) store.subscribe = state!.originalSubscribe
      else delete (store as { subscribe?: unknown }).subscribe
      if (typeof store.invalidate === 'function') store.invalidate.call(store)
      else {
        for (const listener of [...state!.localListeners]) {
          try { listener() } catch { /* ignore listener errors */ }
        }
      }
      return
    }
    notify()
  }
}

function projectSideSessionsSnapshot(
  base: unknown,
  entries: ReadonlySet<SideSessionOverlayEntry>,
): unknown {
  if (entries.size === 0 || !isRecord(base) || !isRecord(base.byId)) return base
  const lookupParentId = (sessionId: string): string | undefined => {
    for (const entry of entries) {
      const parentId = entry.resolveParentId(sessionId)
      if (typeof parentId === 'string' && parentId.trim() !== '') return parentId
    }
    return undefined
  }
  let changed = false
  const nextById: Record<string, unknown> = {}
  for (const [id, raw] of Object.entries(base.byId)) {
    const parentId = lookupParentId(id)
    if (parentId !== undefined && isRecord(raw)) {
      if (raw.origin === 'side' && raw.parentId === parentId) {
        nextById[id] = raw
      } else {
        changed = true
        nextById[id] = { ...raw, origin: 'side', parentId }
      }
    } else {
      nextById[id] = raw
    }
  }
  if (!changed) return base
  return { ...base, byId: nextById }
}

/** 使用调用方已取得的快照，避免投影时再次读取可能正在变化的 Store。 */
export function parseNativeWorkspaceSnapshot(snapshot: unknown): NativeWorkspaceSnapshot | undefined {
  const record = isRecord(snapshot) ? snapshot : undefined
  if (record === undefined || !Array.isArray(record.items)) return undefined
  return {
    items: record.items.flatMap((item) => {
      const value = isRecord(item) ? item : undefined
      const workspaceId = readText(value?.workspaceId)
      if (workspaceId === undefined) return []
      const path = readText(value?.path)
      const workspacePath = readText(value?.workspacePath)
      const title = readText(value?.title) ?? workspacePath ?? path ?? workspaceId
      const hostId = readText(value?.hostId)
      const hostLabel = readText(value?.hostLabel)
      const hostColor = readText(value?.hostColor)
      return [{
        workspaceId,
        ...(path === undefined ? {} : { path }),
        ...(workspacePath === undefined ? {} : { workspacePath }),
        title,
        ...(hostId === undefined ? {} : { hostId }),
        ...(hostLabel === undefined ? {} : { hostLabel }),
        ...(hostColor === undefined ? {} : { hostColor }),
        sessionIds: readTextList(value?.sessionIds),
      }]
    }),
    archivedSessionIds: readTextList(record.archivedSessionIds),
  }
}

/** 只在会话所属工作区变化时通知，避免标题/运行态增量触发昂贵的文件与 Git 查询。 */
export function subscribeNativeSessionWorkspace(
  uiContext: Context | undefined,
  sessionId: string,
  listener: () => void,
): () => void {
  const readWorkspaceId = (): string | undefined => readNativeWorkspaceSnapshot(uiContext)?.items
    .find((item) => item.sessionIds.includes(sessionId))?.workspaceId
  let workspaceId = readWorkspaceId()
  return readNativeWorkspaceListStore(uiContext)?.subscribe(() => {
    const next = readWorkspaceId()
    if (next === workspaceId) return
    workspaceId = next
    listener()
  }) ?? (() => undefined)
}

/** 读取 DSH 原生服务集合中的字段；非 Web 宿主或版本差异时保持缺失。 */
export function readNativeService(uiContext: Context | undefined, name: string, field?: string): unknown {
  if (uiContext === undefined) return undefined
  try {
    const getter = (uiContext as { get?: (service: string) => unknown }).get
    if (typeof getter !== 'function') return undefined
    const service = getter.call(uiContext, name)
    if (field === undefined) return service
    return isRecord(service) ? service[field] : undefined
  } catch {
    // 原生服务不可用（非 Web Client 宿主或版本差异）时保持本机行为。
    return undefined
  }
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readTextList(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => { const text = readText(item); return text === undefined ? [] : [text] }) : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
