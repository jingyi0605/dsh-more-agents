import {
  createElement as h,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TemporarySessionRecord } from '../../shared/contracts/temporary-session.js'
import {
  resolveChevronDownIcon,
  resolveControlIcon,
  resolveTrashIcon,
} from '../../dsh-capabilities/client/primitives-adapter.js'
import { useCodingNsTranslator, type CodingNsLocale } from '../locale.js'
import { uiFontSize } from '../font-scale.js'
import { dshPopupSurfaceStyle, dshThemeColor } from '../theme.js'
import type { TemporarySessionClientStore } from './store.js'

const COMPOSER_BAR_STYLE_ID = 'codingns4dsh-temp-session-bar-style'

function installComposerBarStyles(): void {
  if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css="${COMPOSER_BAR_STYLE_ID}"]`) !== null) return
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = COMPOSER_BAR_STYLE_ID
  style.textContent = [
    '.codingns4dsh-temp-row{border-radius:6px;transition:background-color 120ms ease}',
    '.codingns4dsh-temp-row:hover{background:color-mix(in srgb,currentColor 6%,transparent)}',
    '.codingns4dsh-temp-hover-actions{display:inline-flex;align-items:center;gap:2px;opacity:0;pointer-events:none;transition:opacity 120ms ease;flex-shrink:0}',
    '.codingns4dsh-temp-row:hover .codingns4dsh-temp-hover-actions,.codingns4dsh-temp-row:focus-within .codingns4dsh-temp-hover-actions{opacity:1;pointer-events:auto}',
    '.codingns4dsh-temp-icon-btn:hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)}',
    '.codingns4dsh-temp-icon-btn-danger:hover:not(:disabled){background:color-mix(in srgb,#dc2626 14%,transparent);color:#dc2626!important}',
  ].join('')
  document.head.appendChild(style)
}

function ArchiveOutlineIcon({ size = 14 }: { readonly size?: number }): ReactElement {
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': true,
    focusable: false,
    stroke: 'currentColor',
    strokeWidth: 1.3,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
    h('rect', { x: 2, y: 2.5, width: 12, height: 3, rx: 0.8 }),
    h('path', { d: 'M3.2 5.5v6.8a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2V5.5' }),
    h('path', { d: 'M6.4 8.5h3.2' }),
  )
}

export interface TemporarySessionComposerBarProps {
  readonly sessionId: string
  readonly items: readonly TemporarySessionRecord[]
  readonly runningSessionIds?: ReadonlySet<string>
  readonly locale: CodingNsLocale
  /** Purely local switch / manage callbacks. Never includes a "+ New" creation button. */
  readonly onOpenTemp: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onReferenceTemp?: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onRenameTemp: (record: TemporarySessionRecord, title: string) => Promise<void> | void
  readonly onPromoteTemp: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onCloseTemp: (record: TemporarySessionRecord) => Promise<void> | void
  readonly onDeleteTemp: (record: TemporarySessionRecord) => Promise<void> | void
  /** Initial local expanded state (primarily for deterministic unit testing). */
  readonly defaultExpanded?: boolean
}

/**
 * Compact right-aligned switcher capsule mounted above the parent composer (`conversation.input.dock`).
 *
 * - Completely hidden (`null`) when the parent session has 0 temporary sessions.
 * - Never renders a `+` creation button (text selection on existing messages is the sole creation entry).
 * - Local expand/collapse state never mutates server `isOpen`, active focus, or drafts.
 */
export function TemporarySessionComposerBar({
  sessionId,
  items,
  runningSessionIds,
  locale,
  onOpenTemp,
  onReferenceTemp,
  onRenameTemp,
  onPromoteTemp,
  onCloseTemp,
  onDeleteTemp,
  defaultExpanded = false,
}: TemporarySessionComposerBarProps): ReactElement | null {
  const t = useCodingNsTranslator(locale)
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<TemporarySessionRecord | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [busy, setBusy] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    installComposerBarStyles()
  }, [])

  // Reset local popover state whenever switching parent sessions.
  useEffect(() => {
    setExpanded(false)
    setMenuSessionId(null)
    setRenameTarget(null)
  }, [sessionId])

  useEffect(() => {
    if (!expanded || typeof document === 'undefined') return
    const onPointerDown = (event: MouseEvent): void => {
      if (renameTarget !== null) return
      const target = event.target as Node | null
      if (containerRef.current !== null && target !== null && !containerRef.current.contains(target)) {
        setExpanded(false)
        setMenuSessionId(null)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && renameTarget === null) {
        setExpanded(false)
        setMenuSessionId(null)
        toggleBtnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [expanded, renameTarget])

  if (items.length === 0) return null

  const runningSet = runningSessionIds ?? EMPTY_RUNNING_SET
  const hasRunning = items.some((item) => runningSet.has(item.sessionId))
  const ChatIcon = resolveControlIcon('chat')
  const ChevronIcon = resolveChevronDownIcon()
  const TrashIcon = resolveTrashIcon()
  const surface = dshPopupSurfaceStyle

  const runBusy = async (fn: () => Promise<void> | void): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await fn() } finally { setBusy(false) }
  }

  return h('div', {
    'data-codingns-temp-session-bar': sessionId,
    style: barOuterStyle,
  },
    h('div', { style: barInnerStyle },
      h('div', { ref: containerRef, style: barAnchorStyle },
      expanded
        ? h('div', {
          role: 'dialog',
          'aria-label': t('tempSession.bar.title'),
          'data-codingns-temp-session-popover': 'true',
          style: {
            ...popoverStyle,
            background: surface.background ?? dshThemeColor.menuBackground,
            border: surface.border ?? `1px solid ${dshThemeColor.menuBorder}`,
            boxShadow: surface.boxShadow ?? dshThemeColor.prominentShadow,
          },
        },
          h('div', { style: popoverHeaderStyle },
            h('span', { style: popoverTitleStyle }, t('tempSession.bar.title')),
            h('span', { style: popoverCountStyle }, String(items.length)),
          ),
          h('div', { role: 'listbox', 'aria-label': t('tempSession.bar.title'), style: popoverListStyle },
            ...items.map((item) => {
              const isRunning = runningSet.has(item.sessionId)
              const menuOpen = menuSessionId === item.sessionId
              return h('div', {
                key: item.sessionId,
                className: 'codingns4dsh-temp-row',
                'data-codingns-temp-session-row': item.sessionId,
                style: rowWrapStyle,
              },
                h('div', { style: rowMainStyle },
                  h('button', {
                    type: 'button',
                    role: 'option',
                    'data-codingns-temp-session-option': item.sessionId,
                    style: optionBtnStyle,
                    onClick: () => {
                      setExpanded(false)
                      setMenuSessionId(null)
                      void onOpenTemp(item)
                    },
                  },
                    h('span', { style: optionTextWrapStyle },
                      h('span', { style: optionTitleStyle }, item.title),
                      !item.isOpen
                        ? h('span', { style: closedBadgeStyle }, t('tempSession.bar.closedBadge'))
                        : null,
                    ),
                    isRunning
                      ? h('span', {
                        'aria-label': t('tempSession.bar.runningLabel'),
                        title: t('tempSession.bar.runningLabel'),
                        style: runningDotStyle,
                      })
                      : null,
                  ),
                  h('div', { className: 'codingns4dsh-temp-hover-actions' },
                    h('button', {
                      type: 'button',
                      disabled: busy,
                      className: 'codingns4dsh-temp-icon-btn',
                      'aria-label': t('tempSession.action.archive'),
                      title: t('tempSession.action.archiveTitle'),
                      'data-codingns-temp-session-row-archive': item.sessionId,
                      style: rowIconActionBtnStyle,
                      onClick: (event: Event) => {
                        event.stopPropagation()
                        setMenuSessionId(null)
                        setExpanded(false)
                        void runBusy(() => onPromoteTemp(item))
                      },
                    }, h(ArchiveOutlineIcon, { size: 13 })),
                    h('button', {
                      type: 'button',
                      disabled: busy,
                      className: 'codingns4dsh-temp-icon-btn codingns4dsh-temp-icon-btn-danger',
                      'aria-label': t('tempSession.action.delete'),
                      title: t('tempSession.action.deleteTitle'),
                      'data-codingns-temp-session-row-delete': item.sessionId,
                      style: rowDangerIconBtnStyle,
                      onClick: (event: Event) => {
                        event.stopPropagation()
                        setMenuSessionId(null)
                        void runBusy(() => onDeleteTemp(item))
                      },
                    }, h(TrashIcon, { size: 13 })),
                  ),
                  h('button', {
                    type: 'button',
                    'aria-label': t('tempSession.action.more'),
                    'aria-expanded': menuOpen,
                    'data-codingns-temp-session-row-menu': item.sessionId,
                    style: rowMenuTriggerStyle,
                    onClick: (event: Event) => {
                      event.stopPropagation()
                      setMenuSessionId(menuOpen ? null : item.sessionId)
                    },
                  }, '⋯'),
                ),
                menuOpen
                  ? h('div', { style: inlineActionRowStyle, 'data-codingns-temp-session-row-actions': item.sessionId },
                    onReferenceTemp !== undefined
                      ? h('button', {
                        type: 'button',
                        disabled: busy,
                        title: t('tempSession.action.referenceInParentTitle'),
                        'data-codingns-temp-session-row-cite': item.sessionId,
                        style: inlineActionBtnStyle,
                        onClick: () => {
                          setMenuSessionId(null)
                          setExpanded(false)
                          void runBusy(() => onReferenceTemp(item))
                        },
                      }, t('tempSession.action.cite'))
                      : null,
                    h('button', {
                      type: 'button',
                      disabled: busy,
                      style: inlineActionBtnStyle,
                      onClick: () => {
                        setMenuSessionId(null)
                        setRenameTarget(item)
                        setRenameValue(item.title)
                      },
                    }, t('tempSession.action.rename')),
                    item.isOpen
                      ? h('button', {
                        type: 'button',
                        disabled: busy,
                        style: inlineActionBtnStyle,
                        onClick: () => {
                          setMenuSessionId(null)
                          void runBusy(() => onCloseTemp(item))
                        },
                      }, t('tempSession.action.close'))
                      : h('button', {
                        type: 'button',
                        disabled: busy,
                        style: inlineActionBtnStyle,
                        onClick: () => {
                          setMenuSessionId(null)
                          setExpanded(false)
                          void runBusy(() => onOpenTemp(item))
                        },
                      }, t('tempSession.action.reopen')),
                  )
                  : null,
              )
            }),
          ),
          renameTarget !== null
            ? h('form', {
              style: inlineDialogBoxStyle,
              onSubmit: (event: Event) => {
                event.preventDefault()
                const next = renameValue.trim()
                if (next === '') return
                const target = renameTarget
                void runBusy(async () => {
                  await onRenameTemp(target, next)
                  setRenameTarget(null)
                  setRenameValue('')
                })
              },
            },
              h('div', { style: inlineDialogTitleStyle }, t('tempSession.rename.title')),
              h('input', {
                type: 'text',
                value: renameValue,
                autoFocus: true,
                placeholder: t('tempSession.rename.placeholder'),
                onChange: (event: { target: { value: string } }) => setRenameValue(event.target.value),
                style: inlineInputStyle,
              }),
              h('div', { style: inlineDialogActionsStyle },
                h('button', { type: 'button', style: inlineActionBtnStyle, onClick: () => setRenameTarget(null) }, t('tempSession.action.cancel')),
                h('button', { type: 'submit', disabled: busy || renameValue.trim() === '', style: inlineActionBtnStyle }, t('tempSession.action.save')),
              ),
            )
            : null,
        )
        : null,
      h('button', {
        ref: toggleBtnRef,
        type: 'button',
        'aria-expanded': expanded,
        'aria-label': t('tempSession.bar.toggleAria'),
        'data-codingns-temp-session-pill': 'true',
        style: {
          ...pillBtnStyle,
          background: surface.background ?? dshThemeColor.menuBackground,
          border: surface.border ?? `1px solid ${dshThemeColor.menuBorder}`,
        },
        onClick: () => {
          setExpanded((prev) => !prev)
          setMenuSessionId(null)
        },
      },
        h(ChatIcon, { size: 13 }),
        h('span', null, t('tempSession.bar.title')),
        hasRunning ? h('span', { style: runningDotStyle, 'aria-hidden': true }) : null,
        h('span', { style: pillCountStyle }, String(items.length)),
        h('span', {
          style: {
            display: 'inline-flex',
            transition: 'transform 160ms ease',
            transform: expanded ? 'rotate(0deg)' : 'rotate(180deg)',
          },
        }, h(ChevronIcon, { size: 12 })),
      ),
    ),
    ),
  )
}

interface NativeSessionsListStore {
  readonly list?: {
    getSnapshot?(): { readonly byId?: Record<string, { readonly running?: boolean }> }
    subscribe?(listener: () => void): () => void
  }
}

function ConnectedComposerBar({
  sessionId,
  store,
  sessionsService,
  locale,
  handlers,
}: {
  readonly sessionId: string
  readonly store: TemporarySessionClientStore
  readonly sessionsService: NativeSessionsListStore | undefined
  readonly locale: CodingNsLocale
  readonly handlers: Omit<TemporarySessionComposerBarProps, 'sessionId' | 'items' | 'runningSessionIds' | 'locale'>
}): ReactElement | null {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const sessionsSnapshot = useSyncExternalStore(
    sessionsService?.list?.subscribe ?? noopSubscribe,
    sessionsService?.list?.getSnapshot ?? emptySessionsSnapshot,
    emptySessionsSnapshot,
  )
  const items = useMemo(
    () => snapshot.items.filter((item) => item.parentSessionId === sessionId),
    [snapshot.items, sessionId],
  )
  const runningSet = useMemo(() => {
    const byId = sessionsSnapshot?.byId
    if (!byId || items.length === 0) return EMPTY_RUNNING_SET
    const running = new Set<string>()
    for (const item of items) {
      if (byId[item.sessionId]?.running === true) running.add(item.sessionId)
    }
    return running
  }, [sessionsSnapshot, items])

  // Never show the parent switcher capsule inside a temporary session itself.
  if (store.isTemporarySession(sessionId) || items.length === 0) return null

  return h(TemporarySessionComposerBar, {
    sessionId,
    items,
    runningSessionIds: runningSet,
    locale,
    ...handlers,
  })
}

/** Mounts the switcher capsule in `conversation.input.dock` above the parent composer card. */
export function registerTemporarySessionComposerBar(options: {
  readonly slots: SlotRegistry | undefined
  readonly store: TemporarySessionClientStore
  readonly sessionsService: unknown
  readonly locale: CodingNsLocale
  readonly handlers: Omit<TemporarySessionComposerBarProps, 'sessionId' | 'items' | 'runningSessionIds' | 'locale'>
}): () => void {
  const slots = options.slots as unknown as {
    inject?(name: string, cb: () => () => void): () => void
    register?(opts: Record<string, unknown>, comp: (props: { readonly sessionId?: string }) => ReactNode): () => void
  } | undefined
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') {
    return () => undefined
  }
  const sessionsService = options.sessionsService as NativeSessionsListStore | undefined
  return slots.inject('conversation.input.dock', () => slots.register!({
    name: 'conversation.input.dock',
    id: 'codingns-temporary-session-bar',
    order: 20,
  }, (props) => {
    const sid = typeof props.sessionId === 'string' ? props.sessionId : ''
    if (sid === '') return null
    return h(ConnectedComposerBar, {
      sessionId: sid,
      store: options.store,
      sessionsService,
      locale: options.locale,
      handlers: options.handlers,
    })
  }))
}

const EMPTY_RUNNING_SET: ReadonlySet<string> = new Set()
const noopSubscribe = (): (() => void) => () => undefined
const emptySessionsSnapshot = (): { readonly byId?: Record<string, { readonly running?: boolean }> } => ({})

const barOuterStyle: CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  justifyContent: 'center',
  width: '100%',
  padding: '0 var(--dsh-composer-side-clearance, 0px)',
  pointerEvents: 'none',
}

const barInnerStyle: CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  justifyContent: 'flex-end',
  width: '100%',
  maxWidth: 'var(--dsh-composer-card-max-width, 100%)',
  pointerEvents: 'none',
}

const barAnchorStyle: CSSProperties = {
  position: 'relative',
  pointerEvents: 'auto',
}

const pillBtnStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  height: 28,
  padding: '0 10px',
  borderRadius: 999,
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12),
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const pillCountStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  color: dshThemeColor.labelSecondary,
  fontVariantNumeric: 'tabular-nums',
}

const popoverStyle: CSSProperties = {
  position: 'absolute',
  bottom: 'calc(100% + 8px)',
  right: 0,
  width: 304,
  maxWidth: 'calc(100vw - 24px)',
  borderRadius: 12,
  padding: 8,
  zIndex: 60,
  backdropFilter: 'blur(12px)',
}

const popoverHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '2px 6px 6px',
}

const popoverTitleStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  fontWeight: 600,
  color: dshThemeColor.labelSecondary,
}

const popoverCountStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  color: dshThemeColor.labelSecondary,
}

const popoverListStyle: CSSProperties = {
  maxHeight: 280,
  overflowY: 'auto',
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
}

const rowWrapStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
}

const rowMainStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
}

const optionBtnStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '6px 8px',
  border: 'none',
  borderRadius: 8,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12),
  textAlign: 'left',
  cursor: 'pointer',
}

const optionTextWrapStyle: CSSProperties = {
  minWidth: 0,
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
}

const optionTitleStyle: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const closedBadgeStyle: CSSProperties = {
  fontSize: uiFontSize(10),
  color: dshThemeColor.labelSecondary,
}

const runningDotStyle: CSSProperties = {
  width: 7,
  height: 7,
  borderRadius: '50%',
  background: dshThemeColor.success,
  flexShrink: 0,
}

const rowMenuTriggerStyle: CSSProperties = {
  width: 24,
  height: 24,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: 'none',
  borderRadius: 6,
  background: 'transparent',
  color: dshThemeColor.labelSecondary,
  cursor: 'pointer',
  flexShrink: 0,
}

const rowIconActionBtnStyle: CSSProperties = {
  width: 24,
  height: 24,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: 'none',
  borderRadius: 6,
  background: 'transparent',
  color: dshThemeColor.labelSecondary,
  cursor: 'pointer',
  flexShrink: 0,
}

const rowDangerIconBtnStyle: CSSProperties = {
  ...rowIconActionBtnStyle,
  color: dshThemeColor.error,
}

const inlineActionRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
  padding: '0 8px 6px',
}

const inlineActionBtnStyle: CSSProperties = {
  height: 22,
  padding: '0 7px',
  borderRadius: 6,
  border: `1px solid ${dshThemeColor.border}`,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(11),
  cursor: 'pointer',
}

const inlineDialogBoxStyle: CSSProperties = {
  marginTop: 8,
  paddingTop: 8,
  borderTop: `1px solid ${dshThemeColor.border}`,
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
}

const inlineDialogTitleStyle: CSSProperties = {
  fontSize: uiFontSize(12),
  fontWeight: 600,
  color: dshThemeColor.labelPrimary,
}

const inlineInputStyle: CSSProperties = {
  height: 28,
  padding: '0 8px',
  borderRadius: 6,
  border: `1px solid ${dshThemeColor.border}`,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12),
}

const inlineDialogActionsStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 6,
}
