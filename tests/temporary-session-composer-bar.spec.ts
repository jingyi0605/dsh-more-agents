import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import * as tempLocale from '../src/client/locales/temporarySessions.js'
import type { CodingNsLocale } from '../src/client/locale.js'
import { TemporarySessionComposerBar } from '../src/client/temporary-sessions/composer-bar.js'
import type { TemporarySessionRecord } from '../src/shared/contracts/temporary-session.js'

function createTestLocale(localeCode: 'zh-CN' | 'en-US'): CodingNsLocale {
  const dict = localeCode === 'zh-CN' ? tempLocale.zh : tempLocale.en
  return {
    getSnapshot: () => ({ locale: localeCode, revision: 1 }) as never,
    subscribe: () => () => undefined,
    register: () => () => undefined,
    bind: () => (key: string, params?: Record<string, unknown>) => {
      const template = dict[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (match, name) => (name in params ? String(params[name]) : match))
    },
  } as unknown as CodingNsLocale
}

const noopHandlers = {
  onOpenTemp: () => undefined,
  onRenameTemp: () => undefined,
  onPromoteTemp: () => undefined,
  onCloseTemp: () => undefined,
  onDeleteTemp: () => undefined,
}

const sampleItems: readonly TemporarySessionRecord[] = [
  {
    sessionId: 'temp-1',
    parentSessionId: 'main-1',
    cwd: '/repo/app',
    title: 'Debug OAuth Flow',
    clientId: 'c1',
    isOpen: true,
    createdAt: 1_000,
    updatedAt: 2_000,
  },
  {
    sessionId: 'temp-2',
    parentSessionId: 'main-1',
    cwd: '/repo/app',
    title: 'Refactor Parser',
    clientId: 'c2',
    isOpen: false,
    createdAt: 1_000,
    updatedAt: 1_500,
  },
]

test('hides composer bar completely when parent session has zero temporary sessions', () => {
  const html = renderToStaticMarkup(createElement(TemporarySessionComposerBar, {
    sessionId: 'main-1',
    items: [],
    locale: createTestLocale('zh-CN'),
    ...noopHandlers,
  }))
  assert.equal(html, '')
})

test('renders compact pill and upward popover with temporary rows, hover archive/delete, closed badge, running indicator, and zero + creation buttons', () => {
  const html = renderToStaticMarkup(createElement(TemporarySessionComposerBar, {
    sessionId: 'main-1',
    items: sampleItems,
    runningSessionIds: new Set(['temp-1']),
    locale: createTestLocale('zh-CN'),
    defaultExpanded: true,
    ...noopHandlers,
  }))
  assert.ok(html.includes('data-codingns-temp-session-pill="true"'))
  assert.ok(html.includes('data-codingns-temp-session-popover="true"'))
  assert.equal(html.includes('data-codingns-temp-session-option="main"'), false)
  assert.ok(html.includes('Debug OAuth Flow'))
  assert.ok(html.includes('Refactor Parser'))
  assert.ok(html.includes('已关闭'))
  assert.ok(html.includes('运行中'))
  // Direct hover archive & delete buttons are rendered on each temporary session row.
  assert.ok(html.includes('data-codingns-temp-session-row-archive="temp-1"'))
  assert.ok(html.includes('data-codingns-temp-session-row-delete="temp-1"'))
  assert.ok(html.includes('data-codingns-temp-session-row-archive="temp-2"'))
  assert.ok(html.includes('data-codingns-temp-session-row-delete="temp-2"'))
  // Strictly no "+ New temporary session" creation button inside the switcher bar.
  assert.equal(html.includes('新建临时会话'), false)
})
