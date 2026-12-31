import {
  createElement as h,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TemporarySessionRecord } from '../../shared/contracts/temporary-session.js'
import {
  TEMPORARY_SESSION_CONVERSATION_SLOT,
  type DshSidebarRightSessionPaneAdapter,
} from '../../dsh-capabilities/client/sidebar-right-session-pane-adapter.js'
import { resolveControlIcon } from '../../dsh-capabilities/client/primitives-adapter.js'
import { useCodingNsTranslator, type CodingNsLocale } from '../locale.js'
import { uiFontSize } from '../font-scale.js'
import { dshThemeColor } from '../theme.js'
import type { TemporarySessionClientStore } from './store.js'

export interface TemporarySessionContextLabels {
  readonly workspaceLabel?: string
  readonly parentTitle?: string
}

export interface TemporarySessionPaneActions {
  readonly onRename: (record: TemporarySessionRecord, title: string) => Promise<void> | void
  readonly onPromote: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onClose: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onDelete: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onReturnMain: (record: TemporarySessionRecord) => void
  readonly onReferenceParent?: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onReferenceInParent?: (record: TemporarySessionRecord) => Promise<void> | void
}

interface RightbarPaneBodyProps {
  readonly tempSessionId: string
  readonly store: TemporarySessionClientStore
  readonly adapter: DshSidebarRightSessionPaneAdapter
  readonly locale: CodingNsLocale
  readonly actions: TemporarySessionPaneActions
  readonly resolveContextLabels?: (record: TemporarySessionRecord) => TemporarySessionContextLabels
  readonly SessionProvider?: unknown
  readonly renderSlot?: (name: string, ownerProps?: Record<string, unknown>) => ReactNode
}

function TemporarySessionRightbarBody({
  tempSessionId,
  store,
  adapter,
  locale,
  actions,
  resolveContextLabels,
  SessionProvider,
  renderSlot,
}: RightbarPaneBodyProps): ReactElement {
  const t = useCodingNsTranslator(locale)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const record = useMemo(
    () => snapshot.items.find((item) => item.sessionId === tempSessionId),
    [snapshot.items, tempSessionId],
  )
  const [retainedRef, setRetainedRef] = useState<unknown>(undefined)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const handle = adapter.retainSession(tempSessionId)
    setRetainedRef(handle?.reference)
    return () => {
      setRetainedRef(undefined)
      handle?.release()
    }
  }, [adapter, tempSessionId])

  const title = record?.title ?? t('tempSession.defaultTitle')
  const contextLabels = record !== undefined ? resolveContextLabels?.(record) : undefined
  const workspaceLabel = contextLabels?.workspaceLabel
  const parentTitle = contextLabels?.parentTitle
  const ChatIcon = resolveControlIcon('chat')
  const CloseIcon = resolveControlIcon('close')

  const submitRename = async (): Promise<void> => {
    const next = renameValue.trim()
    if (!record || next === '' || busy) return
    setBusy(true)
    try {
      await actions.onRename(record, next)
      setRenaming(false)
    } finally {
      setBusy(false)
    }
  }

  const runAction = async (fn: () => Promise<void> | void): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const Provider = typeof SessionProvider === 'function'
    ? SessionProvider as ComponentType<{ readonly session: unknown; readonly children?: ReactNode }>
    : undefined

  return h('div', {
    'data-codingns-temp-session-pane': tempSessionId,
    style: paneRootStyle,
  },
    h('div', { style: paneHeaderStyle },
      h('div', { style: paneTitleWrapStyle, title: t('tempSession.header.hint') },
        h('span', { style: paneBadgeStyle },
          h(ChatIcon, { size: 13 }),
          h('span', null, t('tempSession.badge')),
        ),
        renaming
          ? h('form', {
            style: renameFormStyle,
            onSubmit: (event: Event) => {
              event.preventDefault()
              void submitRename()
            },
          },
            h('input', {
              type: 'text',
              value: renameValue,
              autoFocus: true,
              placeholder: t('tempSession.rename.placeholder'),
              onChange: (event: { target: { value: string } }) => setRenameValue(event.target.value),
              onKeyDown: (event: { key: string }) => { if (event.key === 'Escape') setRenaming(false) },
              style: renameInputStyle,
            }),
            h('button', { type: 'submit', disabled: busy || renameValue.trim() === '', style: headerActionBtnStyle }, t('tempSession.action.save')),
            h('button', { type: 'button', onClick: () => setRenaming(false), style: headerActionBtnStyle }, t('tempSession.action.cancel')),
          )
          : h('span', { style: paneTitleTextStyle }, title),
      ),
      record !== undefined && !renaming
        ? h('div', { style: paneActionsStyle },
          h('button', {
            type: 'button',
            disabled: busy,
            style: headerActionBtnStyle,
            onClick: () => { setRenameValue(record.title); setRenaming(true) },
          }, t('tempSession.action.rename')),
          h('button', {
            type: 'button',
            disabled: busy,
            'data-codingns-temp-session-promote': record.sessionId,
            style: headerActionBtnStyle,
            onClick: () => void runAction(() => actions.onPromote(record)),
          }, t('tempSession.action.promote')),
          h('button', {
            type: 'button',
            disabled: busy,
            'data-codingns-temp-session-delete': record.sessionId,
            style: dangerActionBtnStyle,
            onClick: () => void runAction(() => actions.onDelete(record)),
          }, t('tempSession.action.delete')),
          h('button', {
            type: 'button',
            disabled: busy,
            'aria-label': t('tempSession.action.close'),
            title: t('tempSession.action.close'),
            style: iconCloseBtnStyle,
            onClick: () => void runAction(() => actions.onClose(record)),
          }, h(CloseIcon, { size: 14 })),
        )
        : null,
    ),
    record !== undefined && (workspaceLabel !== undefined || parentTitle !== undefined || actions.onReferenceParent !== undefined || actions.onReferenceInParent !== undefined)
      ? h('div', { style: contextBarStyle, 'data-codingns-temp-session-context': record.sessionId },
        h('div', { style: contextMetaStyle },
          workspaceLabel !== undefined
            ? h('span', { style: contextChipStyle, title: record.cwd }, t('tempSession.context.workspace', { name: workspaceLabel }))
            : null,
          parentTitle !== undefined
            ? h('span', { style: contextParentStyle, title: parentTitle }, t('tempSession.context.parent', { title: parentTitle }))
            : null,
        ),
        h('div', { style: contextActionsStyle },
          actions.onReferenceParent !== undefined
            ? h('button', {
              type: 'button',
              disabled: busy,
              title: t('tempSession.action.referenceParentTitle'),
              'data-codingns-temp-session-ref-parent': record.sessionId,
              style: contextActionBtnStyle,
              onClick: () => void runAction(() => actions.onReferenceParent!(record)),
            }, t('tempSession.action.referenceParent'))
            : null,
          actions.onReferenceInParent !== undefined
            ? h('button', {
              type: 'button',
              disabled: busy,
              title: t('tempSession.action.referenceInParentTitle'),
              'data-codingns-temp-session-ref-in-parent': record.sessionId,
              style: contextActionBtnStyle,
              onClick: () => void runAction(() => actions.onReferenceInParent!(record)),
            }, t('tempSession.action.referenceInParent'))
            : null,
        ),
      )
      : null,
    h('div', {
      'data-conversation-session': tempSessionId,
      style: paneConversationWrapStyle,
    },
      Provider !== undefined && renderSlot !== undefined && retainedRef !== undefined
        ? h(Provider, { session: retainedRef }, renderSlot(TEMPORARY_SESSION_CONVERSATION_SLOT, {}))
        : null,
    ),
  )
}

function TemporarySessionMainHeaderBanner({
  sessionId,
  store,
  locale,
  actions,
}: {
  readonly sessionId: string
  readonly store: TemporarySessionClientStore
  readonly locale: CodingNsLocale
  readonly actions: TemporarySessionPaneActions
}): ReactElement | null {
  const t = useCodingNsTranslator(locale)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const record = useMemo(
    () => snapshot.items.find((item) => item.sessionId === sessionId),
    [snapshot.items, sessionId],
  )
  const [busy, setBusy] = useState(false)
  if (record === undefined) return null

  const runAction = async (fn: () => Promise<void> | void): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await fn() } finally { setBusy(false) }
  }

  return h('div', {
    'data-codingns-temp-session-main-banner': record.sessionId,
    style: mainBannerStyle,
    title: t('tempSession.header.hint'),
  },
    h('span', { style: paneBadgeStyle }, t('tempSession.badge')),
    h('button', {
      type: 'button',
      disabled: busy,
      style: headerActionBtnStyle,
      onClick: () => actions.onReturnMain(record),
    }, t('tempSession.action.returnMain')),
    h('button', {
      type: 'button',
      disabled: busy,
      style: headerActionBtnStyle,
      onClick: () => void runAction(() => actions.onPromote(record)),
    }, t('tempSession.action.promote')),
    h('button', {
      type: 'button',
      disabled: busy,
      style: headerActionBtnStyle,
      onClick: () => void runAction(() => actions.onClose(record)),
    }, t('tempSession.action.close')),
  )
}

function TemporarySessionTabTitle({
  tempSessionId,
  store,
  locale,
}: {
  readonly tempSessionId: string
  readonly store: TemporarySessionClientStore
  readonly locale: CodingNsLocale
}): ReactElement {
  const t = useCodingNsTranslator(locale)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const title = snapshot.items.find((item) => item.sessionId === tempSessionId)?.title
    ?? t('tempSession.defaultTitle')
  const ChatIcon = resolveControlIcon('chat')
  return h('span', { style: tabTitleWrapStyle },
    h(ChatIcon, { size: 14 }),
    h('span', { style: tabTitleStyle }, title),
  )
}

/**
 * Registers both:
 * 1. The right-sidebar temporary session tab type (desktop split pane), and
 * 2. The main-view header banner fallback when a temporary session is opened in main view (narrow/mobile).
 */
export function registerTemporarySessionRightbarPane(options: {
  readonly adapter: DshSidebarRightSessionPaneAdapter
  readonly slots: SlotRegistry | undefined
  readonly store: TemporarySessionClientStore
  readonly locale: CodingNsLocale
  readonly actions: TemporarySessionPaneActions
  readonly resolveContextLabels?: (record: TemporarySessionRecord) => TemporarySessionContextLabels
}): () => void {
  const disposers: Array<() => void> = []

  if (options.adapter.supportsRightPane) {
    disposers.push(options.adapter.registerTabType({
      resolveTitle: (tempSessionId) => options.store.getById(tempSessionId)?.title ?? 'Temporary Session',
      renderTabTitle: ({ tempSessionId }) => h(TemporarySessionTabTitle, {
        tempSessionId,
        store: options.store,
        locale: options.locale,
      }),
      renderTabBody: ({ tempSessionId, SessionProvider, renderSlot }) => h(TemporarySessionRightbarBody, {
        tempSessionId,
        store: options.store,
        adapter: options.adapter,
        locale: options.locale,
        actions: options.actions,
        ...(options.resolveContextLabels === undefined ? {} : { resolveContextLabels: options.resolveContextLabels }),
        ...(SessionProvider === undefined ? {} : { SessionProvider }),
        ...(renderSlot === undefined ? {} : { renderSlot }),
      }),
    }))
  }

  if (options.slots !== undefined && typeof options.slots.inject === 'function' && typeof options.slots.register === 'function') {
    const slotRegistry = options.slots as unknown as {
      inject(name: string, cb: () => () => void): () => void
      register(opts: Record<string, unknown>, comp: (props: { readonly sessionId?: string }) => ReactNode): () => void
    }
    disposers.push(slotRegistry.inject('conversation.session.header.actions', () => slotRegistry.register({
      name: 'conversation.session.header.actions',
      id: 'codingns-temp-session-main-banner',
      order: 15,
    }, (props) => {
      const sid = typeof props.sessionId === 'string' ? props.sessionId : ''
      if (sid === '') return null
      return h(TemporarySessionMainHeaderBanner, {
        sessionId: sid,
        store: options.store,
        locale: options.locale,
        actions: options.actions,
      })
    })))
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* ignore teardown error */ }
    }
  }
}

const paneRootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
}

const paneHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '8px 12px',
  borderBottom: `1px solid ${dshThemeColor.border}`,
  flexShrink: 0,
  minWidth: 0,
}

const paneTitleWrapStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
  flex: 1,
}

const paneBadgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 7px',
  borderRadius: 999,
  fontSize: uiFontSize(11),
  fontWeight: 500,
  color: dshThemeColor.labelSecondary,
  background: 'color-mix(in srgb, currentColor 8%, transparent)',
  flexShrink: 0,
}

const paneTitleTextStyle: CSSProperties = {
  fontSize: uiFontSize(13),
  fontWeight: 500,
  color: dshThemeColor.labelPrimary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
}

const paneActionsStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  flexShrink: 0,
}

const headerActionBtnStyle: CSSProperties = {
  height: 24,
  padding: '0 8px',
  borderRadius: 6,
  border: `1px solid ${dshThemeColor.border}`,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(11),
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const dangerActionBtnStyle: CSSProperties = {
  ...headerActionBtnStyle,
  color: dshThemeColor.error,
}

const iconCloseBtnStyle: CSSProperties = {
  width: 24,
  height: 24,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 6,
  border: 'none',
  background: 'transparent',
  color: dshThemeColor.labelSecondary,
  cursor: 'pointer',
}

const renameFormStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flex: 1,
  minWidth: 0,
}

const renameInputStyle: CSSProperties = {
  flex: 1,
  minWidth: 80,
  height: 24,
  padding: '0 6px',
  borderRadius: 6,
  border: `1px solid ${dshThemeColor.border}`,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12),
}

const paneConversationWrapStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
}

const tabTitleWrapStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  minWidth: 0,
  maxWidth: 180,
}

const tabTitleStyle: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: 155,
}

const mainBannerStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
}

const contextBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '5px 12px',
  borderBottom: `1px solid ${dshThemeColor.border}`,
  flexShrink: 0,
  minWidth: 0,
  background: 'color-mix(in srgb, currentColor 2.5%, transparent)',
}

const contextMetaStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
  flex: 1,
  overflow: 'hidden',
}

const contextChipStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  color: dshThemeColor.labelSecondary,
  whiteSpace: 'nowrap',
  flexShrink: 0,
}

const contextParentStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  color: dshThemeColor.labelSecondary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
}

const contextActionsStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  flexShrink: 0,
}

const contextActionBtnStyle: CSSProperties = {
  height: 22,
  padding: '0 7px',
  borderRadius: 5,
  border: `1px solid ${dshThemeColor.border}`,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(11),
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
