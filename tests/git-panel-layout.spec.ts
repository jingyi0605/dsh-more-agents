import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReactElement, ReactNode } from 'react'
import { registerGitManagementUi } from '../data/build/dist/client/git-management.js'
import { gitPanelClass, installGitPanelStyles } from '../data/build/dist/client/git-panel-styles.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

function elementWhere(node: ReactNode, predicate: (element: ReactElement<any>) => boolean): ReactElement<any> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = elementWhere(child, predicate)
      if (found !== undefined) return found
    }
  } else if (node !== null && typeof node === 'object' && 'props' in node) {
    const element = node as ReactElement<any>
    return predicate(element) ? element : elementWhere(element.props.children, predicate)
  }
  return undefined
}

test('Git layout changes preserve both column trees, draft input, and click handlers', async (t) => {
  const registered = new Map<string, { component: (props: any) => ReactElement; props: any }>()
  const snapshot = { items: [{ workspaceId: 'git-layout-workspace', sessionIds: ['git-layout-session'] }] }
  const context = {
    get: () => ({ list: { getSnapshot: () => snapshot, subscribe: () => () => undefined } }),
    sidebarRight: {},
    sidebarRightTabs: { register: () => () => undefined },
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register(options: any, component: (props: any) => ReactElement) {
        registered.set(options.name, { component, props: options.inject() })
        return () => undefined
      },
    },
  }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let cacheReads = 0
  let cacheWrites = 0
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem(key: string) { if (key === 'codingns4dsh.git.git-layout-workspace') cacheReads++; return null },
    setItem(key: string) { if (key === 'codingns4dsh.git.git-layout-workspace') cacheWrites++ },
  } })
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rpcCalls: string[] = []
  const rpc = {
    async call(_channel: string, endpoint: string) {
      rpcCalls.push(endpoint)
      const values = {
        'git/worktrees': { worktrees: [] },
        'git/status': { snapshot: { enabled: true }, changes: [{ path: 'dir/test.ts', staged: false, stagedStatus: null, worktreeStatus: 'M' }] },
        'git/history': { items: [{ commitHash: 'layout-commit', subject: 'History stays mounted' }], totalCount: 1 },
        'git/branches': { currentBranch: 'main', local: [], remote: [] },
        'git/commit-diff': { commitHash: 'layout-commit', files: [], content: '', truncated: false },
      }
      assert.ok(endpoint in values)
      return { ok: true, value: values[endpoint] }
    },
  }
  const disposeUi = registerGitManagementUi(context as never, { rpc: rpc as never })
  t.after(disposeUi)
  const panel = registered.get('sidebar.right.pane.tab')!
  const signal = new AbortController().signal
  const previous = ['getComputedStyle', 'ResizeObserver'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
      else Object.defineProperty(globalThis, key, descriptor)
    }
  })
  let tracks = '600px'
  let measurements = 0
  const resizeCallbacks: Array<() => void> = []
  Object.assign(globalThis, {
    getComputedStyle: () => { measurements++; return { gridTemplateColumns: tracks } },
    ResizeObserver: class {
      constructor(callback: () => void) { resizeCallbacks.push(callback) }
      observe() {}
      disconnect() {}
    },
  })
  const view = createHookRenderer((props: any) => {
    const tree = panel.component(props)
    const grid = elementWhere(tree, (element) => element.props.style?.alignItems === 'start')
    if ((grid as any)?.ref) (grid as any).ref.current = {}
    return tree
  }, { ...panel.props, sessionId: 'git-layout-session', useTabInfo: () => ({ tab: { signal } }) })
  t.after(() => view.dispose())
  view.render()
  await new Promise((resolve) => setImmediate(resolve))
  let tree = view.render()
  const historyBefore = elementWhere(tree, (element) => typeof element.props.onViewDiff === 'function')!
  const changes = elementWhere(tree, (element) => typeof element.props.onBatchAction === 'function')!
  const rows = createHookRenderer((changes.type as any).type, changes.props)
  t.after(() => rows.dispose())
  const changeTree = rows.render() as ReactElement
  assert.ok(elementWhere(changeTree, (element) => element.props.className === gitPanelClass.rowActions))
  assert.equal(elementWhere(changeTree, (element) => element.props.onMouseEnter !== undefined), undefined)
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  tree = view.render()
  assert.equal(rpcCalls.filter(call => call === 'git/status').length, 2)
  assert.equal(cacheReads, 1)
  assert.equal(cacheWrites, 1)
  const historyAfter = elementWhere(tree, (element) => typeof element.props.onViewDiff === 'function')!
  for (const key of Object.keys(historyBefore.props)) assert.equal(historyAfter.props[key], historyBefore.props[key], key)
  assert.equal(elementWhere(tree, (element) => typeof element.props.onBatchAction === 'function')!.props.items, changes.props.items)
  const editor = () => elementWhere(tree, (element) => typeof element.props.setGenerating === 'function')!
  const editorView = createHookRenderer(editor().type as (props: any) => ReactElement, editor().props)
  t.after(() => editorView.dispose())
  const input = () => elementWhere(editorView.render(editor().props), (element) => element.type === 'textarea')!
  assert.ok(input(), 'The Git status must load before exercising the controls')
  input().props.onChange({ currentTarget: { value: 'Keep this draft' } })
  assert.equal(input().props.value, 'Keep this draft', 'Typing updates the editor independently of the parent')
  tree = view.render()
  const switcher = elementWhere(tree, (element) => element.props.id === 'codingns4dsh-git-view')!
  for (const selected of ['history', 'files']) {
    switcher.props.onChange(selected)
    // Overflow and auto-fit collapsed tracks used to feed back into React state.
    for (tracks of ['600px', '620px 0px', '600px', '620px 0px']) {
      for (const callback of resizeCallbacks) callback()
      tree = view.render()
      const grid = elementWhere(tree, (element) => element.props.className === gitPanelClass.contentGrid)!
      assert.ok(grid)
      assert.equal(grid.props['data-active-column'], selected)
      assert.deepEqual(grid.props.children.map((column: ReactElement<any>) => column.props['data-git-column']), ['files', 'history'])
      assert.equal(input().props.value, 'Keep this draft')
    }
  }
  assert.equal(measurements, 0, 'Content resizing must not trigger grid reads or React layout updates')
  // 操作菜单与摘要同处一行并贴右：双列时它不再被挤到标题行，标题行只保留单列视图切换。
  const summaryRow = elementWhere(tree, (element) => element.props.style?.minHeight === 24 && element.props.style?.justifyContent === 'space-between')!
  assert.ok(summaryRow, 'The summary line must be one flex row')
  const summaryParts = summaryRow.props.children as ReactNode[]
  assert.equal(summaryParts.length, 2, 'The row holds the summary text and the operations menu')
  const summaryText = summaryParts[0] as ReactElement<any>
  assert.match(String(summaryText.props.children), /条提交（全部分支）/u)
  const operationsMenu = summaryParts[1] as ReactElement<any>
  assert.equal(operationsMenu.type.name, 'GitOperationsMenu')
  assert.equal(operationsMenu.props.onOperation instanceof Function, true)
  const header = elementWhere(tree, (element) => element.type === 'header')!
  assert.ok(elementWhere(header, (element) => element.props.id === 'codingns4dsh-git-view'))
  assert.equal(elementWhere(header, (element) => element.props.onOperation === undefined && element.props['aria-haspopup'] === 'menu'), undefined, 'The operations menu no longer rides the title row')
  const beforeRefresh = rpcCalls.length
  const refresh = elementWhere(editorView.render(editor().props), (element) => element.type === 'button' && element.props.children === panel.props.t('git.refresh'))!
  assert.equal(refresh.props.disabled, false)
  refresh.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  tree = view.render()
  assert.ok(rpcCalls.length > beforeRefresh)
  assert.equal(input().props.value, 'Keep this draft')

  const history = elementWhere(tree, (element) => typeof element.props.onViewDiff === 'function')!
  history.props.onViewDiff('layout-commit')
  await new Promise((resolve) => setImmediate(resolve))
  tree = view.render()
  const panelRoot = elementWhere(tree, (element) => element.props['data-git-management-panel'] === 'true')!
  assert.ok(elementWhere(tree, (element) => element.props.diff?.commitHash === 'layout-commit'))
  assert.equal(elementWhere(panelRoot, (element) => element.props.diff !== undefined), undefined,
    'The viewport diff overlay must stay outside the query container')
})

test('恢复一批会话只读一次工作区和偏好，忽略流式更新及无关键', async (t) => {
  const sessionIds = Array.from({ length: 500 }, (_, index) => 'session-' + index)
  const tabs = sessionIds.slice(1).map(sessionId => ({ sessionId, tabId: sessionId, kind: 'git' }))
  const opened: string[] = []
  let reads = 0
  let follows = 0
  const win = new EventTarget()
  for (const [key, value] of Object.entries({ window: win, localStorage: { getItem() { reads++; return '1' } } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  let recovery!: (props: any) => null
  let props: any
  const context = {
    sidebarRight: { openTabs: { getSnapshot: () => tabs }, openTabIn: (session: string) => opened.push(session) },
    sidebarRightTabs: { register: () => () => undefined },
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register(options: any, component: typeof recovery) {
        if (options.name === 'shell.overlay') { recovery = component; props = options.inject() }
        return () => undefined
      },
    },
  }
  let listReads = 0
  const remote = {
    workspace: { async *follow() { follows++; yield { items: [{ workspaceId: 'w', sessionIds: sessionIds.slice(0, 250) }] } } },
    session: { async list() {
      listReads++
      return { items: sessionIds.slice(250).map(sessionId => ({ sessionId, workspaceId: 'w' })) }
    } },
  }
  t.after(registerGitManagementUi(context as never, { rpc: {} as never, remote }))
  let revision = 0
  const view = createHookRenderer(recovery, { ...props, useSessions: (select: Function) => select({ byId: Object.fromEntries(sessionIds.map(id => [id, revision++])) }) })
  t.after(() => view.dispose())
  const update = async (key: string | null) => {
    win.dispatchEvent(Object.assign(new Event('storage'), { key }))
    view.render()
    await new Promise(resolve => setImmediate(resolve))
  }
  view.render()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(opened, ['session-0'])
  await update('unrelated')
  assert.deepEqual([follows, reads], [1, 1])
  await update('codingns4dsh.git.open.w')
  await update(null)
  assert.deepEqual([follows, reads], [3, 3])
  assert.equal(listReads, 1, '旧宿主在同一恢复批次和短时间内复用列表')
})

test('Git responsive styles keep a stable scrollport and preserve the two-column breakpoint', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let css = ''
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild: (style: { textContent: string }) => { css = style.textContent } },
  } })
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', previous)
  })
  const dispose = installGitPanelStyles()
  t.after(dispose)
  assert.ok(css.includes(':not(:hover):not(:focus-within) > .' + gitPanelClass.rowActions))
  assert.match(css, /container-type:inline-size;container-name:codingns4dsh-git;scrollbar-gutter:stable/u)
  assert.match(css, /@container codingns4dsh-git \(min-width:612px\)/u)
  assert.match(css, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/u)
  assert.ok(css.includes(`[data-active-column='files']>[data-git-column='history']`))
  assert.ok(css.includes(`[data-active-column='history']>[data-git-column='files']`))
  assert.ok(css.includes(`.${gitPanelClass.columnSwitch}{display:none}`))
  assert.ok(css.includes('[data-active-column]>[data-git-column]{display:flex}'))
})

function mountVisibilityPanel(t: any, sessionId: string) {
  const registered = new Map<string, { component: (props: any) => ReactElement; props: any }>()
  const snapshot = { items: [{ workspaceId: `${sessionId}-workspace`, sessionIds: [sessionId] }] }
  const context = {
    get: () => ({ list: { getSnapshot: () => snapshot, subscribe: () => () => undefined } }),
    sidebarRight: {},
    sidebarRightTabs: { register: () => () => undefined },
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register(options: any, component: (props: any) => ReactElement) {
        registered.set(options.name, { component, props: options.inject() })
        return () => undefined
      },
    },
  }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => undefined } })
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = { statusCalls: 0, visible: true as boolean | undefined, holdNextStatus: false, release: undefined as (() => void) | undefined }
  const rpc = {
    async call(_channel: string, endpoint: string) {
      if (endpoint === 'git/status') {
        state.statusCalls++
        if (state.holdNextStatus) {
          state.holdNextStatus = false
          await new Promise<void>((resolve) => { state.release = resolve })
        }
      }
      const values: Record<string, unknown> = {
        'git/worktrees': { worktrees: [] },
        'git/status': { snapshot: { enabled: true }, changes: [] },
        'git/history': { items: [], totalCount: 0 },
        'git/branches': { currentBranch: 'main', local: [], remote: [] },
      }
      return { ok: true, value: values[endpoint] }
    },
  }
  const disposeUi = registerGitManagementUi(context as never, { rpc: rpc as never })
  t.after(disposeUi)
  const panel = registered.get('sidebar.right.pane.tab')!
  const signal = new AbortController().signal
  const view = createHookRenderer(panel.component, {
    ...panel.props,
    sessionId,
    // Older hosts omit `visible`; `undefined` must behave like a visible tab.
    useTabInfo: () => ({ tab: state.visible === undefined ? { signal } : { signal, visible: state.visible } }),
  })
  let disposed = false
  const dispose = () => { if (!disposed) { disposed = true; view.dispose() } }
  t.after(dispose)
  const settle = async (): Promise<void> => {
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve))
    if (!disposed) view.render()
  }
  const advance = async (ms: number): Promise<void> => { t.mock.timers.tick(ms); await settle() }
  const show = async (visible: boolean): Promise<void> => { state.visible = visible; view.render(); await settle() }
  return { state, view, settle, advance, show, dispose }
}

test('Git panel stops automatic polling while its tab is hidden and refreshes after the opening animation', async (t) => {
  const panel = mountVisibilityPanel(t, 'git-visible-session')
  panel.view.render()
  await panel.settle()
  assert.equal(panel.state.statusCalls, 1, 'the panel loads once when it mounts')
  await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 2, 'a visible panel keeps polling')

  await panel.show(false)
  for (let index = 0; index < 5; index++) await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 2, 'hiding cancels the scheduled round and stops polling')

  await panel.show(true)
  await panel.advance(399)
  assert.equal(panel.state.statusCalls, 2, 'no request during the opening animation')
  await panel.advance(1)
  assert.equal(panel.state.statusCalls, 3, 'showing the panel refreshes once the animation ends')
  await panel.advance(4999)
  assert.equal(panel.state.statusCalls, 3)
  await panel.advance(1)
  assert.equal(panel.state.statusCalls, 4, 'polling resumes on the normal interval')
})

test('Git panel does not let a round scheduled before hiding run during a quick reopen', async (t) => {
  const panel = mountVisibilityPanel(t, 'git-reopen-session')
  panel.view.render()
  await panel.settle()
  assert.equal(panel.state.statusCalls, 1)
  await panel.advance(4500)
  await panel.show(false)
  await panel.advance(400)
  await panel.show(true)
  // The round scheduled at mount would have fired here, 100 ms into the reopen animation.
  await panel.advance(399)
  assert.equal(panel.state.statusCalls, 1, 'the stale round must not run inside the animation')
  await panel.advance(1)
  assert.equal(panel.state.statusCalls, 2, 'exactly one refresh after the animation')
})

test('Git panel cancels the pending resume refresh when hidden again or unmounted', async (t) => {
  const panel = mountVisibilityPanel(t, 'git-flap-session')
  panel.view.render()
  await panel.settle()
  await panel.show(false)
  await panel.show(true)
  await panel.advance(200)
  await panel.show(false)
  for (let index = 0; index < 3; index++) await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 1, 'hiding again within the delay drops the resume refresh')

  await panel.show(true)
  await panel.advance(200)
  panel.dispose()
  for (let index = 0; index < 3; index++) await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 1, 'unmounting drops the resume refresh and polling')
})

test('Git panel keeps the previous polling cadence on hosts without tab visibility', async (t) => {
  const panel = mountVisibilityPanel(t, 'git-legacy-session')
  panel.state.visible = undefined
  panel.view.render()
  await panel.settle()
  assert.equal(panel.state.statusCalls, 1)
  for (let index = 0; index < 3; index++) await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 4)
})

test('Git panel stays paused when hidden while a refresh is still in flight', async (t) => {
  const panel = mountVisibilityPanel(t, 'git-inflight-session')
  panel.view.render()
  await panel.settle()
  assert.equal(panel.state.statusCalls, 1)
  panel.state.holdNextStatus = true
  await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 2, 'the second round is waiting on git/status')
  assert.notEqual(panel.state.release, undefined)
  await panel.show(false)
  panel.state.release!()
  await panel.settle()
  for (let index = 0; index < 3; index++) await panel.advance(5000)
  assert.equal(panel.state.statusCalls, 2, 'the finished round must not schedule another one while hidden')
  await panel.show(true)
  await panel.advance(400)
  assert.equal(panel.state.statusCalls, 3, 'showing the panel refreshes once after the animation')
})
