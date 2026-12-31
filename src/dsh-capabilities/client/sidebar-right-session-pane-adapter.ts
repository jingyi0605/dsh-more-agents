import { createElement as h, type ReactNode } from 'react'

export const TEMPORARY_SESSION_RESOURCE_PREFIX = 'dsh-resource://codingns-temp-session/session/'
export const TEMPORARY_SESSION_TAB_KIND = 'codingns-temporary-session'
export const TEMPORARY_SESSION_TAB_PROVIDER_ID = 'codingns-temporary-session'
export const TEMPORARY_SESSION_CONVERSATION_SLOT = 'codingns.temp-session.conversation'

export function buildTemporarySessionResourceAddress(
  tempSessionId: string,
  parentSessionId: string,
): string {
  const query = new URLSearchParams({ parent: parentSessionId })
  return `${TEMPORARY_SESSION_RESOURCE_PREFIX}${encodeURIComponent(tempSessionId)}?${query.toString()}`
}

export function parseTemporarySessionResourceAddress(
  address: string | undefined,
): { readonly tempSessionId: string; readonly parentSessionId?: string } | undefined {
  if (typeof address !== 'string' || !address.startsWith(TEMPORARY_SESSION_RESOURCE_PREFIX)) return undefined
  const rest = address.slice(TEMPORARY_SESSION_RESOURCE_PREFIX.length)
  const queryIndex = rest.indexOf('?')
  const rawId = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest
  if (rawId === '') return undefined
  let tempSessionId: string
  try {
    tempSessionId = decodeURIComponent(rawId)
  } catch {
    return undefined
  }
  if (tempSessionId.trim() === '') return undefined
  const parentSessionId = queryIndex >= 0
    ? new URLSearchParams(rest.slice(queryIndex + 1)).get('parent') ?? undefined
    : undefined
  return {
    tempSessionId,
    ...(parentSessionId === undefined || parentSessionId === '' ? {} : { parentSessionId }),
  }
}

interface NativeSidebarRightTabDefinition {
  readonly id: string
  readonly kind: string
  readonly multiple?: boolean
  readonly keepMounted?: boolean
  readonly patterns?: readonly string[]
  readonly priority?: 'extension' | 'builtin' | 'fallback'
  readonly canOpen?: (address: string) => boolean
  readonly title: (address: string) => string
}

interface NativeSidebarRightTabRegistry {
  register(definition: NativeSidebarRightTabDefinition): () => void
}

interface NativeSidebarRightOpenTab {
  readonly id?: string
  readonly tabId?: string
  readonly kind?: string
  readonly contentId?: string
  readonly address?: string
  readonly sessionId?: string
}

interface NativeSidebarRightService {
  readonly mounted?: { getSnapshot?(): string | undefined }
  isExpanded?(): boolean
  setExpanded?(expanded: boolean): void
  toggleExpanded?(): void
  openResource?(address: string, options?: Readonly<Record<string, unknown>>): unknown
  openResourceIn?(sessionId: string, address: string, options?: Readonly<Record<string, unknown>>): unknown
  tabsIn?(sessionId: string): readonly NativeSidebarRightOpenTab[]
  closeIn?(sessionId: string, tabId: string): void
}

interface NativeSlotsService {
  inject(name: string, callback: () => () => void): () => void
  register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => ReactNode): () => void
}

interface NativeUiWorkspaceService {
  openSession?(sessionId: string): unknown
  openWorkspace?(workspaceId: string, adopt?: boolean): unknown
}

interface NativeSessionsRetainService {
  retain?(
    target: unknown,
    options?: {
      readonly source?: string
      readonly facets?: { readonly conversation?: boolean }
      readonly signal?: AbortSignal
    },
  ): {
    readonly sessionId?: string
    readonly ready?: Promise<unknown>
    dispose?(): void
    release?(): void
  }
}

interface CordisLikeContext {
  inject?(deps: readonly string[], callback: (scope: unknown) => void): { dispose?(): void } | void
}

export interface DshSidebarRightSessionPaneRegistration {
  readonly resolveTitle: (tempSessionId: string) => string
  readonly renderTabBody: (props: {
    readonly hostSessionId: string
    readonly tempSessionId: string
    readonly parentSessionId?: string
    readonly address: string
    readonly SessionProvider?: unknown
    readonly renderSlot?: (name: string, ownerProps?: Record<string, unknown>) => ReactNode
    readonly tabId?: string
  }) => ReactNode
  readonly renderTabTitle: (props: {
    readonly tempSessionId: string
    readonly address: string
  }) => ReactNode
}

export interface DshSidebarRightSessionPaneAdapter {
  readonly supportsRightPane: boolean
  registerTabType(registration: DshSidebarRightSessionPaneRegistration): () => void
  openTemporarySession(
    parentSessionId: string,
    tempSessionId: string,
    options?: { readonly preferMainView?: boolean },
  ): 'rightbar' | 'main' | 'unavailable'
  closeTemporarySessionTabs(parentSessionId: string, tempSessionId: string): void
  openMainSession(sessionId: string): boolean
  retainSession(sessionId: string): { readonly reference: unknown; readonly release: () => void } | undefined
}

/** Fixed Chat view wrapper passed into `conversation.content`'s `views` slot (matches DSH's sidebar-chat). */
function FixedEmbeddedChatView(props: Record<string, unknown>): ReactNode {
  const renderSlot = props.renderSlot
  if (typeof renderSlot !== 'function') return null
  return renderSlot('conversation.session', { view: 'chat' }) as ReactNode
}

/**
 * Renders DSH's embedded conversation shell inside our session-scoped child slot
 * `codingns.temp-session.conversation` (mirroring `@deepseek-ai/dsh-client-ui-subagent`'s `ConversationSlotPanel`).
 */
function EmbeddedTemporarySessionConversation(props: Record<string, unknown>): ReactNode {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const useSession = props.useSession as ((select: (v: Record<string, unknown>) => Record<string, unknown>) => Record<string, unknown>) | undefined
  const useConversation = props.useConversation as ((select: (v: Record<string, unknown>) => Record<string, unknown>) => Record<string, unknown>) | undefined
  const useSessions = props.useSessions as ((select: (state: Record<string, unknown>) => unknown) => unknown) | undefined
  const renderFactorySlot = props.renderFactorySlot as ((
    name: string,
    ownerProps: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => ReactNode) | undefined
  const renderSlot = props.renderSlot as ((name: string, ownerProps?: Record<string, unknown>) => ReactNode) | undefined

  const session = typeof useSession === 'function' ? useSession((v) => v) : undefined
  const conversation = typeof useConversation === 'function' ? useConversation((v) => v) : undefined
  const summaryBlank = typeof useSessions === 'function'
    ? useSessions((state) => {
      const byId = asRecord(state?.byId)
      return asRecord(byId?.[sessionId])?.blank
    })
    : undefined

  if (typeof renderFactorySlot === 'function') {
    const activeTargets = conversation?.activeTargets as { readonly size?: number } | undefined
    const active = (activeTargets?.size ?? 0) > 0
      || (session?.blank !== true && session?.awaitingFirstTurn !== true)
      || session?.running === true
    const shellPhase = active ? 'active' : session?.promptAttempted === true ? 'engaging' : 'blank'
    const settling = shellPhase === 'blank' && session?.openState === 'loading' && summaryBlank !== true
    // Always render temporary sessions in the active embedded chat shell (`hero: false`),
    // avoiding the blank-session hero splash & workspace picker inside the right sidebar.
    const phase = settling ? 'settling' : 'active'
    return renderFactorySlot('conversation.content', {
      variant: 'embedded',
      phase,
      hero: false,
      onWorkspaceSelected: (workspaceId: string, adopt?: boolean) => {
        const openWorkspace = props.openWorkspace
        if (typeof openWorkspace === 'function') openWorkspace(workspaceId, adopt)
      },
    }, {
      slots: { views: FixedEmbeddedChatView },
    })
  }

  return typeof renderSlot === 'function' ? renderSlot('conversation.session', { view: 'chat' }) : null
}

/** Detect whether DSH exposes `sidebarRightTabs`, `sidebarRight.openResource`, and `slots` (directly or via Cordis inject). */
export function supportsSidebarRightSessionPane(context: unknown): boolean {
  const tabs = readService<NativeSidebarRightTabRegistry>(context, 'sidebarRightTabs')
  const sidebar = readService<NativeSidebarRightService>(context, 'sidebarRight')
  const slots = readService<NativeSlotsService>(context, 'slots')
  if (
    typeof tabs?.register === 'function'
    && (typeof sidebar?.openResource === 'function' || typeof sidebar?.openResourceIn === 'function')
    && typeof slots?.inject === 'function'
    && typeof slots?.register === 'function'
  ) {
    return true
  }
  const cordis = context as CordisLikeContext | undefined
  return typeof cordis?.inject === 'function'
    && typeof slots?.inject === 'function'
    && typeof slots?.register === 'function'
}

/** Detect whether DSH exposes `slots` suitable for registering into `conversation.input.dock`. */
export function supportsConversationInputDock(context: unknown): boolean {
  const slots = readService<NativeSlotsService>(context, 'slots')
  return typeof slots?.inject === 'function' && typeof slots?.register === 'function'
}

export function createSidebarRightSessionPaneAdapter(context: unknown): DshSidebarRightSessionPaneAdapter {
  const resolveTabs = (): NativeSidebarRightTabRegistry | undefined =>
    readService<NativeSidebarRightTabRegistry>(context, 'sidebarRightTabs')
  const resolveSidebar = (): NativeSidebarRightService | undefined =>
    readService<NativeSidebarRightService>(context, 'sidebarRight')
  const resolveSlots = (): NativeSlotsService | undefined =>
    readService<NativeSlotsService>(context, 'slots')
  const resolveUiWorkspace = (): NativeUiWorkspaceService | undefined =>
    readService<NativeUiWorkspaceService>(context, 'uiWorkspace')
  const resolveSessions = (): NativeSessionsRetainService | undefined =>
    readService<NativeSessionsRetainService>(context, 'sessions')

  const rightPaneAvailable = supportsSidebarRightSessionPane(context)

  const mountRegistration = (
    tabs: NativeSidebarRightTabRegistry,
    slots: NativeSlotsService,
    registration: DshSidebarRightSessionPaneRegistration,
  ): (() => void) => {
    const disposers: Array<() => void> = []
    disposers.push(tabs.register({
      id: TEMPORARY_SESSION_TAB_PROVIDER_ID,
      kind: TEMPORARY_SESSION_TAB_KIND,
      multiple: true,
      keepMounted: false,
      patterns: [`${TEMPORARY_SESSION_RESOURCE_PREFIX}**`],
      priority: 'extension',
      canOpen: (address) => parseTemporarySessionResourceAddress(address) !== undefined,
      title: (address) => {
        const parsed = parseTemporarySessionResourceAddress(address)
        return parsed === undefined ? address : registration.resolveTitle(parsed.tempSessionId)
      },
    }))

    disposers.push(slots.inject('sidebar.right.pane.tab', () => slots.register({
      name: 'sidebar.right.pane.tab',
      key: TEMPORARY_SESSION_TAB_PROVIDER_ID,
      children: {
        [TEMPORARY_SESSION_CONVERSATION_SLOT]: {
          kind: 'single',
          scope: 'session',
          inject: {
            openWorkspace: (workspaceId: string, adopt?: boolean) => {
              resolveUiWorkspace()?.openWorkspace?.(workspaceId, adopt)
            },
          },
        },
      },
    }, (props) => {
      const info = readTabInfo(props)
      const parsed = parseTemporarySessionResourceAddress(info.address)
      if (parsed === undefined) return null
      return registration.renderTabBody({
        hostSessionId: String(props.sessionId ?? info.sessionId ?? ''),
        tempSessionId: parsed.tempSessionId,
        ...(parsed.parentSessionId === undefined ? {} : { parentSessionId: parsed.parentSessionId }),
        address: info.address ?? '',
        ...(props.SessionProvider === undefined ? {} : { SessionProvider: props.SessionProvider }),
        ...(typeof props.renderSlot === 'function'
          ? { renderSlot: props.renderSlot as (name: string, ownerProps?: Record<string, unknown>) => ReactNode }
          : {}),
        ...(info.tabId === undefined ? {} : { tabId: info.tabId }),
      })
    })))

    disposers.push(slots.inject(TEMPORARY_SESSION_CONVERSATION_SLOT, () => slots.register({
      name: TEMPORARY_SESSION_CONVERSATION_SLOT,
    }, (props) => h(EmbeddedTemporarySessionConversation, props))))

    disposers.push(slots.inject('sidebar.right.pane.tab.title', () => slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: TEMPORARY_SESSION_TAB_PROVIDER_ID,
    }, (props) => {
      const info = readTabInfo(props)
      const parsed = parseTemporarySessionResourceAddress(info.address)
      if (parsed === undefined) return null
      return registration.renderTabTitle({
        tempSessionId: parsed.tempSessionId,
        address: info.address ?? '',
      })
    })))

    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* Best-effort teardown on plugin reload. */ }
      }
    }
  }

  return {
    supportsRightPane: rightPaneAvailable,

    registerTabType(registration) {
      const immediateTabs = resolveTabs()
      const immediateSlots = resolveSlots()
      if (immediateTabs !== undefined && immediateSlots !== undefined) {
        return mountRegistration(immediateTabs, immediateSlots, registration)
      }
      const cordis = context as CordisLikeContext | undefined
      if (typeof cordis?.inject !== 'function') return () => undefined
      let disposed = false
      let unmount: (() => void) | undefined
      const fork = cordis.inject(['sidebarRightTabs', 'slots'], (scope) => {
        if (disposed || unmount !== undefined) return
        const delayedTabs = readService<NativeSidebarRightTabRegistry>(scope, 'sidebarRightTabs') ?? resolveTabs()
        const delayedSlots = readService<NativeSlotsService>(scope, 'slots') ?? resolveSlots()
        if (delayedTabs === undefined || delayedSlots === undefined) return
        unmount = mountRegistration(delayedTabs, delayedSlots, registration)
      })
      return () => {
        disposed = true
        unmount?.()
        unmount = undefined
        if (typeof fork === 'object' && fork !== null && typeof fork.dispose === 'function') {
          fork.dispose()
        }
      }
    },

    openTemporarySession(parentSessionId, tempSessionId, options = {}) {
      const sidebar = resolveSidebar()
      const tabs = resolveTabs()
      if (options.preferMainView !== true && sidebar !== undefined && tabs !== undefined) {
        const address = buildTemporarySessionResourceAddress(tempSessionId, parentSessionId)
        try {
          const mountedSessionId = sidebar.mounted?.getSnapshot?.()
          if (typeof sidebar.openResource === 'function' && (mountedSessionId === parentSessionId || typeof sidebar.openResourceIn !== 'function')) {
            sidebar.openResource(address, { kind: TEMPORARY_SESSION_TAB_KIND, destination: 'sidebar' })
          } else if (typeof sidebar.openResourceIn === 'function') {
            sidebar.openResourceIn(parentSessionId, address, { kind: TEMPORARY_SESSION_TAB_KIND, destination: 'sidebar' })
          }
          if (
            (mountedSessionId === parentSessionId || mountedSessionId === undefined)
            && typeof sidebar.isExpanded === 'function'
            && !sidebar.isExpanded()
          ) {
            if (typeof sidebar.setExpanded === 'function') sidebar.setExpanded(true)
            else if (typeof sidebar.toggleExpanded === 'function') sidebar.toggleExpanded()
          }
          return 'rightbar'
        } catch {
          // Fall back to main view navigation if right sidebar rejects opening.
        }
      }
      const uiWorkspace = resolveUiWorkspace()
      if (typeof uiWorkspace?.openSession === 'function') {
        uiWorkspace.openSession(tempSessionId)
        return 'main'
      }
      return 'unavailable'
    },

    closeTemporarySessionTabs(parentSessionId, tempSessionId) {
      const sidebar = resolveSidebar()
      if (sidebar === undefined || typeof sidebar.tabsIn !== 'function' || typeof sidebar.closeIn !== 'function') return
      try {
        const openTabs = sidebar.tabsIn(parentSessionId)
        for (const tab of openTabs) {
          const parsed = parseTemporarySessionResourceAddress(tab.contentId ?? tab.address)
          const tabId = tab.id ?? tab.tabId
          if (parsed?.tempSessionId === tempSessionId && typeof tabId === 'string' && tabId !== '') {
            sidebar.closeIn(parentSessionId, tabId)
          }
        }
      } catch {
        // Ignore transient close failures when sidebar store is unmounted.
      }
    },

    openMainSession(sessionId) {
      const uiWorkspace = resolveUiWorkspace()
      if (typeof uiWorkspace?.openSession !== 'function') return false
      uiWorkspace.openSession(sessionId)
      return true
    },

    retainSession(sessionId) {
      const sessions = resolveSessions()
      if (typeof sessions?.retain !== 'function') return undefined
      const abort = new AbortController()
      try {
        const ref = sessions.retain(sessionId, {
          source: 'sidebarChat',
          facets: { conversation: true },
          signal: abort.signal,
        })
        return {
          reference: ref,
          release: () => {
            abort.abort()
            try {
              if (typeof ref?.release === 'function') ref.release()
              else if (typeof ref?.dispose === 'function') ref.dispose()
            } catch {
              // Ignore best-effort release failure.
            }
          },
        }
      } catch {
        abort.abort()
        return undefined
      }
    },
  }
}

function readTabInfo(props: Record<string, unknown>): {
  readonly address?: string
  readonly tabId?: string
  readonly sessionId?: string
} {
  const hook = props.useTabInfo
  const info = typeof hook === 'function' ? hook() : (props.tabInfo ?? props.tab)
  const record = asRecord(info)
  const tab = asRecord(record?.tab) ?? record
  const navigation = asRecord(tab?.navigation)
  // DSH's `TabRecord` stores the resource URI in `tab.contentId` (and `tab.navigation.address`).
  const address = readString(tab?.contentId)
    ?? readString(navigation?.address)
    ?? readString(tab?.address)
    ?? readString(record?.contentId)
    ?? readString(record?.address)
    ?? readString(props.address)
  const tabId = readString(tab?.id) ?? readString(record?.tabId) ?? readString(props.tabId)
  const sessionId = readString(record?.sessionId) ?? readString(props.sessionId)
  return {
    ...(address === undefined ? {} : { address }),
    ...(tabId === undefined ? {} : { tabId }),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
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

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}
