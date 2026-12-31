import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import * as tempLocale from '../src/client/locales/temporarySessions.js'
import type { CodingNsLocale } from '../src/client/locale.js'
import {
  TemporarySessionSelectionActionButton,
  inspectMessageSelection,
  positionMessageSelectionPopover,
} from '../src/client/temporary-sessions/selection-popover.js'

interface FakeElement {
  readonly nodeType: number
  readonly attrs: Record<string, string>
  readonly parent: FakeElement | null
  closest(selector: string): FakeElement | null
  contains(other: FakeElement): boolean
  getAttribute(name: string): string | null
}

function makeEl(attrs: Record<string, string>, parent: FakeElement | null = null): FakeElement {
  const el: FakeElement = {
    nodeType: 1,
    attrs,
    parent,
    getAttribute(name: string) {
      return name in attrs ? attrs[name]! : null
    },
    contains(other: FakeElement) {
      let cur: FakeElement | null = other
      while (cur !== null) {
        if (cur === el) return true
        cur = cur.parent
      }
      return false
    },
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim())
      let cur: FakeElement | null = el
      while (cur !== null) {
        for (const part of parts) {
          if (matchesSimple(cur, part)) return cur
        }
        cur = cur.parent
      }
      return null
    },
  }
  return el
}

function matchesSimple(el: FakeElement, selector: string): boolean {
  const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/u.exec(selector)
  if (attrEq) return el.attrs[attrEq[1]!] === attrEq[2]!
  const attrHas = /^\[([^\]]+)\]$/u.exec(selector)
  if (attrHas) return attrHas[1]! in el.attrs
  if (selector === 'textarea' || selector === 'input') return el.attrs.tag === selector
  return false
}

function makeFakeDoc(params: {
  readonly text: string
  readonly startEl: FakeElement
  readonly endEl?: FakeElement
  readonly collapsed?: boolean
  readonly hasNativeSelectionBar?: boolean
}): Document {
  const rect = { left: 100, top: 200, right: 260, bottom: 220, width: 160, height: 20 }
  const selection = {
    isCollapsed: params.collapsed === true,
    rangeCount: 1,
    toString: () => params.text,
    getRangeAt: () => ({
      startContainer: { nodeType: 3, parentElement: params.startEl },
      endContainer: { nodeType: 3, parentElement: params.endEl ?? params.startEl },
      getClientRects: () => [rect],
      getBoundingClientRect: () => rect,
    }),
  }
  return {
    defaultView: { getSelection: () => selection, innerWidth: 1280, innerHeight: 800 },
    getSelection: () => selection,
    querySelector: (selector: string) => (
      params.hasNativeSelectionBar && selector === '[data-selection-action-bar]' ? {} : null
    ),
  } as unknown as Document
}

function createTestLocale(localeCode: 'zh-CN' | 'en-US'): CodingNsLocale {
  const dict = localeCode === 'zh-CN' ? tempLocale.zh : tempLocale.en
  return {
    getSnapshot: () => ({ locale: localeCode, revision: 1 }) as never,
    subscribe: () => () => undefined,
    register: () => () => undefined,
    bind: () => (key: string) => dict[key] ?? key,
  } as unknown as CodingNsLocale
}

test('native conversation.chat.selection-actions button renders create-temp for main sessions, bring-back for temporary sessions, and null for remote sessions', () => {
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ items: [], allHiddenSessionIds: [], loaded: true }),
    isTemporarySession: (id: string) => id === 'temp-1',
  }
  const locale = createTestLocale('zh-CN')

  const mainHtml = renderToStaticMarkup(createElement(TemporarySessionSelectionActionButton, {
    sessionId: 'main-1',
    store,
    locale,
    onCreateFromSelection: () => undefined,
    onBringBackSelection: () => undefined,
  }))
  assert.ok(mainHtml.includes('data-codingns-temp-session-action="create-temp"'))
  assert.ok(mainHtml.includes('新建临时会话'))

  const tempHtml = renderToStaticMarkup(createElement(TemporarySessionSelectionActionButton, {
    sessionId: 'temp-1',
    store,
    locale,
    onCreateFromSelection: () => undefined,
    onBringBackSelection: () => undefined,
  }))
  assert.ok(tempHtml.includes('data-codingns-temp-session-action="bring-back"'))
  assert.ok(tempHtml.includes('带回主会话'))

  const remoteHtml = renderToStaticMarkup(createElement(TemporarySessionSelectionActionButton, {
    sessionId: createVirtualSessionId('win', 's1'),
    store,
    locale,
    onCreateFromSelection: () => undefined,
    onBringBackSelection: () => undefined,
  }))
  assert.equal(remoteHtml, '')
})

test('fallback DOM inspector matches both assistant-step and user messages, and suppresses when native selection bar is open', () => {
  const sessionEl = makeEl({ 'data-conversation-session': 'main-1' })
  const assistantStepEl = makeEl({ 'data-chat-flow-kind': 'assistant-step' }, sessionEl)
  const userEl = makeEl({ 'data-chat-flow-kind': 'user' }, sessionEl)

  const aRes = inspectMessageSelection(makeFakeDoc({ text: 'assistant snippet', startEl: assistantStepEl }), {
    isTemporarySession: () => false,
  })
  assert.equal(aRes?.mode, 'create-temp')
  assert.equal(aRes?.sessionId, 'main-1')
  assert.equal(aRes?.text, 'assistant snippet')

  const uRes = inspectMessageSelection(makeFakeDoc({ text: 'user prompt text', startEl: userEl }), {
    isTemporarySession: () => false,
  })
  assert.equal(uRes?.mode, 'create-temp')
  assert.equal(uRes?.sessionId, 'main-1')

  // When DSH's native [data-selection-action-bar] is already open, DOM fallback must NOT spawn a duplicate overlapping popover.
  assert.equal(
    inspectMessageSelection(
      makeFakeDoc({ text: 'user prompt text', startEl: userEl, hasNativeSelectionBar: true }),
      { isTemporarySession: () => false },
    ),
    undefined,
  )
})

test('switches to bring-back inside temporary sessions and skips excluded or remote sessions', () => {
  const tempSessionEl = makeEl({ 'data-conversation-session': 'temp-1' })
  const tempAssistantEl = makeEl({ 'data-chat-flow-kind': 'assistant-step' }, tempSessionEl)
  const bringBack = inspectMessageSelection(makeFakeDoc({ text: 'side chat conclusion', startEl: tempAssistantEl }), {
    isTemporarySession: (id) => id === 'temp-1',
  })
  assert.equal(bringBack?.mode, 'bring-back')
  assert.equal(bringBack?.sessionId, 'temp-1')

  const composerEl = makeEl({ 'data-composer-card': '' }, tempSessionEl)
  assert.equal(
    inspectMessageSelection(makeFakeDoc({ text: 'draft text', startEl: composerEl }), { isTemporarySession: () => false }),
    undefined,
  )

  assert.equal(
    inspectMessageSelection(makeFakeDoc({ text: '   \n ', startEl: tempAssistantEl }), { isTemporarySession: () => false }),
    undefined,
  )

  const remoteSessionEl = makeEl({ 'data-conversation-session': createVirtualSessionId('win', 's1') })
  const remoteMsgEl = makeEl({ 'data-chat-flow-kind': 'assistant-step' }, remoteSessionEl)
  assert.equal(
    inspectMessageSelection(makeFakeDoc({ text: 'remote text', startEl: remoteMsgEl }), { isTemporarySession: () => false }),
    undefined,
  )
})

test('clamps selection popover coordinates cleanly inside the viewport', () => {
  const pos = positionMessageSelectionPopover(
    { left: 1200, top: 780, right: 1270, bottom: 795 },
    { left: 0, top: 0, width: 1280, height: 800 },
    { popoverWidth: 168, popoverHeight: 34 },
  )
  assert.ok(pos.left >= 8 && pos.left <= 1280 - 168 - 8)
  assert.ok(pos.top >= 8 && pos.top < 780)
})
