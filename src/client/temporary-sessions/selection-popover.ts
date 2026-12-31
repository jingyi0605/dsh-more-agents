import {
  createElement as h,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { parseVirtualSessionId } from '../../shared/contracts/peer-host.js'
import { resolveCodingNsTranslator, useCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from '../locale.js'
import { dshPopupSurfaceStyle, dshThemeColor } from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import type { TemporarySessionClientStore } from './store.js'

export const TEMP_SESSION_SELECTION_POPOVER_ATTR = 'data-codingns-temp-session-selection-popover'
export const TEMP_SESSION_SELECTION_ACTION_SLOT = 'conversation.chat.selection-actions'
const SELECTION_ACTION_STYLE_ID = 'codingns4dsh-temp-session-selection-action-style'

/** Selectors identifying conversation message bodies (both assistant and user messages across DSH 0.3/0.4). */
const MESSAGE_BODY_SELECTOR = [
  '[data-chat-flow-kind="assistant-step"]',
  '[data-chat-flow-kind="assistant"]',
  '[data-chat-flow-kind="user"]',
  '[data-chat-flow-kind="steering"]',
  '[class*="assistantRow"]',
  '[class*="userRow"]',
  '[data-submission-echo]',
].join(', ')

/** Containers where text selection must NEVER spawn the temporary session popover. */
const EXCLUDED_SELECTION_SELECTOR = [
  `[${TEMP_SESSION_SELECTION_POPOVER_ATTR}]`,
  '[data-selection-action-bar]',
  '[data-composer-card]',
  'textarea',
  'input',
  '[contenteditable="true"]',
  '[data-sidebar-list-area]',
  '[role="tree"]',
  '[role="treeitem"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
  '.xterm',
].join(', ')

export type MessageSelectionMode = 'create-temp' | 'bring-back'

export interface MessageSelectionCandidate {
  readonly sessionId: string
  readonly mode: MessageSelectionMode
  readonly text: string
  readonly left: number
  readonly top: number
}

export interface SelectionViewportRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface SelectionActionSlotProps {
  readonly sessionId?: string
  readonly readText?: () => string | null
  readonly clearSelection?: () => void
  readonly dismiss?: () => void
}

function installSelectionActionStyles(): void {
  if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css="${SELECTION_ACTION_STYLE_ID}"]`) !== null) return
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = SELECTION_ACTION_STYLE_ID
  style.textContent = [
    '.codingns4dsh-selection-action:focus-visible{background:var(--dsw-alias-button-floating-hover,rgba(127,127,127,0.1))!important;outline:none}',
    '@media (hover:hover){.codingns4dsh-selection-action:hover:not(:disabled){background:var(--dsw-alias-button-floating-hover,rgba(127,127,127,0.1))!important}}',
  ].join('')
  document.head.appendChild(style)
}

export interface TemporarySessionSelectionActionButtonProps extends SelectionActionSlotProps {
  readonly store: Pick<TemporarySessionClientStore, 'subscribe' | 'getSnapshot' | 'isTemporarySession'>
  readonly locale: CodingNsLocale
  readonly onCreateFromSelection: (sessionId: string, selectedText: string) => Promise<void> | void
  readonly onBringBackSelection: (tempSessionId: string, selectedText: string) => Promise<void> | void
}

/**
 * Native DSH selection-pill button rendered inside `conversation.chat.selection-actions`
 * right after DSH's built-in "Quote text" ("引用文本") button.
 */
export function TemporarySessionSelectionActionButton({
  sessionId,
  readText,
  clearSelection,
  dismiss,
  store,
  locale,
  onCreateFromSelection,
  onBringBackSelection,
}: TemporarySessionSelectionActionButtonProps): ReactElement | null {
  const t = useCodingNsTranslator(locale)
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [busy, setBusy] = useState(false)

  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (sid === '' || parseVirtualSessionId(sid) !== null) return null

  const isTemp = store.isTemporarySession(sid)
  const mode: MessageSelectionMode = isTemp ? 'bring-back' : 'create-temp'
  const label = busy
    ? (mode === 'create-temp' ? t('tempSession.action.creating') : t('tempSession.action.bringingBack'))
    : (mode === 'create-temp' ? t('tempSession.action.newFromSelection') : t('tempSession.action.bringBack'))

  return h('button', {
    type: 'button',
    disabled: busy,
    className: 'codingns4dsh-selection-action',
    'data-codingns-temp-session-action': mode,
    'aria-label': label,
    style: nativeSelectionActionBtnStyle,
    onPointerDown: (event: Event) => { event.preventDefault() },
    onMouseDown: (event: Event) => { event.preventDefault() },
    onClick: () => {
      if (busy) return
      const raw = readText?.()
      const text = typeof raw === 'string' ? raw.replace(/\r\n?/gu, '\n').trim() : ''
      if (text === '') {
        dismiss?.()
        return
      }
      setBusy(true)
      clearSelection?.()
      dismiss?.()
      const promise = mode === 'create-temp'
        ? Promise.resolve(onCreateFromSelection(sid, text))
        : Promise.resolve(onBringBackSelection(sid, text))
      void promise.finally(() => { setBusy(false) })
    },
  }, label)
}

/**
 * Registers the temporary session action inside DSH's official `conversation.chat.selection-actions`
 * floating selection pill (`[ 引用文本 | 新建临时会话 ]` / `[ 引用文本 | 带回主会话 ]`).
 */
export function registerTemporarySessionSelectionAction(options: {
  readonly slots: SlotRegistry | undefined
  readonly store: Pick<TemporarySessionClientStore, 'subscribe' | 'getSnapshot' | 'isTemporarySession'>
  readonly locale: CodingNsLocale
  readonly onCreateFromSelection: (sessionId: string, selectedText: string) => Promise<void> | void
  readonly onBringBackSelection: (tempSessionId: string, selectedText: string) => Promise<void> | void
}): { readonly registered: boolean; readonly dispose: () => void } {
  const slots = options.slots as unknown as {
    inject?(name: string, cb: () => () => void): () => void
    register?(opts: Record<string, unknown>, comp: (props: SelectionActionSlotProps) => ReactNode): () => void
  } | undefined
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') {
    return { registered: false, dispose: () => undefined }
  }
  installSelectionActionStyles()
  const dispose = slots.inject(TEMP_SESSION_SELECTION_ACTION_SLOT, () => slots.register!({
    name: TEMP_SESSION_SELECTION_ACTION_SLOT,
    id: 'codingns-temporary-session-action',
    order: 50,
  }, (props) => h(TemporarySessionSelectionActionButton, {
    ...props,
    store: options.store,
    locale: options.locale,
    onCreateFromSelection: options.onCreateFromSelection,
    onBringBackSelection: options.onBringBackSelection,
  })))
  return { registered: true, dispose }
}

/** Check whether DSH's native `message-quotes` selection bar is registered on `slots`. */
export function hasNativeQuoteSelectionBar(slots: SlotRegistry | undefined): boolean {
  const registry = slots as unknown as {
    entries?(name: string): readonly { readonly options?: { readonly key?: string }; readonly key?: string }[]
  } | undefined
  if (typeof registry?.entries !== 'function') return false
  try {
    const entries = registry.entries('conversation.chat.text-interaction')
    return Array.isArray(entries) && entries.some((entry) => entry?.key === 'quote' || entry?.options?.key === 'quote')
  } catch {
    return false
  }
}

/**
 * Pure position calculator clamping the floating action button inside the visible viewport.
 * Prefers below the selection end; flips above if there is insufficient bottom clearance.
 */
export function positionMessageSelectionPopover(
  selectionRect: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
  viewport: SelectionViewportRect,
  options: { readonly popoverWidth?: number; readonly popoverHeight?: number; readonly avoidOverlapTop?: number } = {},
): { readonly left: number; readonly top: number } {
  const width = options.popoverWidth ?? 168
  const height = options.popoverHeight ?? 34
  const margin = 8
  const gap = 8
  const preferredLeft = selectionRect.right - width / 2
  const left = Math.max(
    viewport.left + margin,
    Math.min(preferredLeft, viewport.left + viewport.width - width - margin),
  )
  let top = selectionRect.bottom + gap + height <= viewport.top + viewport.height - margin
    ? selectionRect.bottom + gap
    : selectionRect.top - height - gap
  if (options.avoidOverlapTop !== undefined && Math.abs(top - options.avoidOverlapTop) < height + 4) {
    const shifted = top + height + 6
    top = shifted + height <= viewport.top + viewport.height - margin
      ? shifted
      : Math.max(viewport.top + margin, top - height - 6)
  }
  top = Math.max(viewport.top + margin, Math.min(top, viewport.top + viewport.height - height - margin))
  return { left: Math.round(left), top: Math.round(top) }
}

/**
 * Inspect the current DOM text selection and decide whether the fallback floating action button
 * should appear, and whether it should act as "New temporary session" (main session)
 * or "Bring back to main session" (temporary session).
 */
export function inspectMessageSelection(
  doc: Document,
  options: {
    readonly isTemporarySession: (sessionId: string) => boolean
    readonly viewport?: SelectionViewportRect
  },
): MessageSelectionCandidate | undefined {
  // Never spawn a duplicate DOM popover if DSH's native selection action bar is already visible.
  if (typeof doc.querySelector === 'function' && doc.querySelector('[data-selection-action-bar]') !== null) {
    return undefined
  }
  const view = doc.defaultView
  const selection = view?.getSelection?.() ?? doc.getSelection?.()
  if (selection === null || selection === undefined || selection.isCollapsed || selection.rangeCount === 0) {
    return undefined
  }
  const text = selection.toString().replace(/\r\n?/gu, '\n').trim()
  if (text === '') return undefined

  const range = selection.getRangeAt(0)
  const startElement = toElement(range.startContainer)
  const endElement = toElement(range.endContainer)
  if (startElement === null || endElement === null) return undefined

  if (
    startElement.closest(EXCLUDED_SELECTION_SELECTOR) !== null
    || endElement.closest(EXCLUDED_SELECTION_SELECTOR) !== null
  ) {
    return undefined
  }

  const startSessionEl = startElement.closest<HTMLElement>('[data-conversation-session]')
  const endSessionEl = endElement.closest<HTMLElement>('[data-conversation-session]')
  if (startSessionEl === null || startSessionEl !== endSessionEl) return undefined

  const sessionId = startSessionEl.getAttribute('data-conversation-session')?.trim() ?? ''
  if (sessionId === '') return undefined
  // Phase 1: skip remote PeerHost virtual sessions cleanly.
  if (parseVirtualSessionId(sessionId) !== null) return undefined

  // Both endpoints must live inside an assistant or user message body.
  const startMessageEl = startElement.closest(MESSAGE_BODY_SELECTOR)
  const endMessageEl = endElement.closest(MESSAGE_BODY_SELECTOR)
  if (startMessageEl === null || endMessageEl === null) return undefined
  if (!startSessionEl.contains(startMessageEl) || !startSessionEl.contains(endMessageEl)) return undefined

  const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
  const lastRect = rects && rects.length > 0 ? rects[rects.length - 1]! : range.getBoundingClientRect?.()
  if (lastRect === undefined || (lastRect.width === 0 && lastRect.height === 0)) return undefined

  const vv = view?.visualViewport
  const viewport: SelectionViewportRect = options.viewport ?? {
    left: vv?.offsetLeft ?? 0,
    top: vv?.offsetTop ?? 0,
    width: vv?.width ?? view?.innerWidth ?? 1280,
    height: vv?.height ?? view?.innerHeight ?? 800,
  }
  const mode: MessageSelectionMode = options.isTemporarySession(sessionId) ? 'bring-back' : 'create-temp'
  const pos = positionMessageSelectionPopover(lastRect, viewport)
  return {
    sessionId,
    mode,
    text,
    left: pos.left,
    top: pos.top,
  }
}

export interface TemporarySessionSelectionPopoverOptions {
  readonly document?: Document
  readonly locale?: CodingNsLocale
  readonly slots?: SlotRegistry
  readonly isTemporarySession: (sessionId: string) => boolean
  readonly onCreateFromSelection: (sessionId: string, selectedText: string) => Promise<void> | void
  readonly onBringBackSelection: (tempSessionId: string, selectedText: string) => Promise<void> | void
}

export interface TemporarySessionSelectionPopoverController {
  hide(): void
  dispose(): void
}

/**
 * Fallback DOM selection floating button used ONLY when DSH's native `conversation.chat.selection-actions`
 * pill (`dsh-message-quotes`) is not active on the host.
 */
export function startTemporarySessionSelectionPopover(
  options: TemporarySessionSelectionPopoverOptions,
): TemporarySessionSelectionPopoverController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const win = dom?.defaultView ?? (typeof window === 'undefined' ? undefined : window)
  if (dom === undefined || win === undefined) {
    return { hide: () => undefined, dispose: () => undefined }
  }

  let disposed = false
  let pointerSelecting = false
  let busy = false
  let rafId: number | undefined
  let current: MessageSelectionCandidate | undefined
  let popoverEl: HTMLDivElement | undefined

  const getT = (): CodingNsTranslator => resolveCodingNsTranslator(options.locale)

  const cancelFrame = (): void => {
    if (rafId !== undefined) {
      win.cancelAnimationFrame?.(rafId)
      rafId = undefined
    }
  }

  const removePopover = (): void => {
    if (popoverEl !== undefined) {
      popoverEl.remove()
      popoverEl = undefined
    }
    current = undefined
  }

  const hide = (): void => {
    cancelFrame()
    if (!busy) removePopover()
  }

  const renderPopover = (candidate: MessageSelectionCandidate): void => {
    removePopover()
    const t = getT()
    const root = dom.createElement('div')
    root.setAttribute(TEMP_SESSION_SELECTION_POPOVER_ATTR, candidate.mode)
    root.setAttribute('role', 'toolbar')
    const surface = dshPopupSurfaceStyle
    Object.assign(root.style, {
      position: 'fixed',
      left: `${candidate.left}px`,
      top: `${candidate.top}px`,
      zIndex: '2147483000',
      display: 'inline-flex',
      alignItems: 'center',
      padding: '3px',
      borderRadius: '10px',
      background: String(surface.background ?? dshThemeColor.menuBackground),
      border: String(surface.border ?? `1px solid ${dshThemeColor.menuBorder}`),
      boxShadow: String(surface.boxShadow ?? dshThemeColor.prominentShadow),
      backdropFilter: 'blur(12px)',
      pointerEvents: 'auto',
    })

    const btn = dom.createElement('button')
    btn.type = 'button'
    btn.dataset.codingnsTempSessionAction = candidate.mode
    btn.textContent = candidate.mode === 'create-temp'
      ? t('tempSession.action.newFromSelection')
      : t('tempSession.action.bringBack')
    Object.assign(btn.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      height: '28px',
      padding: '0 10px',
      border: 'none',
      borderRadius: '7px',
      background: 'transparent',
      color: dshThemeColor.labelPrimary,
      fontSize: uiFontSize(12),
      fontWeight: '500',
      lineHeight: '1',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    })
    btn.addEventListener('pointerenter', () => {
      btn.style.background = 'color-mix(in srgb, currentColor 8%, transparent)'
    })
    btn.addEventListener('pointerleave', () => {
      btn.style.background = 'transparent'
    })
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    btn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (busy || disposed) return
      const active = current
      if (active === undefined) return
      busy = true
      btn.disabled = true
      btn.style.opacity = '0.65'
      btn.textContent = active.mode === 'create-temp'
        ? t('tempSession.action.creating')
        : t('tempSession.action.bringingBack')
      const actionPromise = active.mode === 'create-temp'
        ? Promise.resolve(options.onCreateFromSelection(active.sessionId, active.text))
        : Promise.resolve(options.onBringBackSelection(active.sessionId, active.text))
      void actionPromise.finally(() => {
        busy = false
        removePopover()
        try {
          win.getSelection?.()?.removeAllRanges()
        } catch {
          // Ignore selection clear failures.
        }
      })
    })

    root.appendChild(btn)
    dom.body.appendChild(root)
    popoverEl = root
    current = candidate
  }

  const refreshSelection = (): void => {
    cancelFrame()
    if (disposed || busy || pointerSelecting) return
    // Defer to DSH's native `conversation.chat.selection-actions` pill when `message-quotes` is active.
    if (hasNativeQuoteSelectionBar(options.slots)) {
      removePopover()
      return
    }
    const run = (): void => {
      rafId = undefined
      if (disposed || busy || pointerSelecting || hasNativeQuoteSelectionBar(options.slots)) return
      const candidate = inspectMessageSelection(dom, {
        isTemporarySession: options.isTemporarySession,
      })
      if (candidate === undefined) {
        removePopover()
        return
      }
      renderPopover(candidate)
    }
    if (typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(run)
    } else {
      run()
    }
  }

  const onPointerDown = (event: Event): void => {
    const target = event.target as Element | null
    if (popoverEl !== undefined && target !== null && popoverEl.contains(target)) return
    pointerSelecting = true
    hide()
  }

  const onPointerUp = (): void => {
    if (!pointerSelecting) return
    pointerSelecting = false
    refreshSelection()
  }

  const onKeyUp = (event: Event): void => {
    const key = (event as KeyboardEvent).key
    if (key === 'Escape') {
      hide()
      return
    }
    if (key === 'Shift' || key?.startsWith('Arrow')) {
      refreshSelection()
    }
  }

  const onKeyDown = (event: Event): void => {
    if ((event as KeyboardEvent).key === 'Escape') hide()
  }

  const onSelectionChange = (): void => {
    if (pointerSelecting || busy) return
    const sel = win.getSelection?.() ?? dom.getSelection?.()
    if (sel === null || sel === undefined || sel.isCollapsed) {
      removePopover()
    }
  }

  const onScrollOrResize = (): void => {
    if (popoverEl !== undefined && !busy) hide()
  }

  dom.addEventListener('pointerdown', onPointerDown, true)
  win.addEventListener('pointerup', onPointerUp, true)
  win.addEventListener('pointercancel', onPointerUp, true)
  dom.addEventListener('keyup', onKeyUp, true)
  dom.addEventListener('keydown', onKeyDown, true)
  dom.addEventListener('selectionchange', onSelectionChange)
  dom.addEventListener('scroll', onScrollOrResize, true)
  win.addEventListener('resize', onScrollOrResize)
  win.visualViewport?.addEventListener('resize', onScrollOrResize)

  return {
    hide,
    dispose() {
      if (disposed) return
      disposed = true
      cancelFrame()
      removePopover()
      dom.removeEventListener('pointerdown', onPointerDown, true)
      win.removeEventListener('pointerup', onPointerUp, true)
      win.removeEventListener('pointercancel', onPointerUp, true)
      dom.removeEventListener('keyup', onKeyUp, true)
      dom.removeEventListener('keydown', onKeyDown, true)
      dom.removeEventListener('selectionchange', onSelectionChange)
      dom.removeEventListener('scroll', onScrollOrResize, true)
      win.removeEventListener('resize', onScrollOrResize)
      win.visualViewport?.removeEventListener('resize', onScrollOrResize)
    },
  }
}

function toElement(node: Node | null): Element | null {
  if (node === null) return null
  return node.nodeType === 1 ? node as Element : node.parentElement
}

const nativeSelectionActionBtnStyle: CSSProperties = {
  padding: '5px 10px',
  border: 0,
  borderLeft: `1px solid ${dshThemeColor.menuBorder}`,
  borderRadius: 0,
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  font: 'var(--dsw-font-xs-13)',
  fontSize: uiFontSize(13),
  whiteSpace: 'nowrap',
  cursor: 'pointer',
}
