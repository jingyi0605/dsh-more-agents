import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshCapabilityRegistry, DSH_CAPABILITY_MATRIX } from '../src/dsh-capabilities/index.js'
import {
  buildTemporarySessionResourceAddress,
  createSidebarRightSessionPaneAdapter,
  parseTemporarySessionResourceAddress,
} from '../src/dsh-capabilities/client/sidebar-right-session-pane-adapter.js'

test('temporary session capabilities are registered in matrix and resolve on 0.3.x / 0.4.x fixtures', () => {
  for (const id of ['conversation.input.quote', 'conversation.input.dock', 'sidebar.right.session-pane'] as const) {
    const routes = DSH_CAPABILITY_MATRIX.filter((route) => route.capability === id)
    assert.ok(routes.length > 0, `matrix missing ${id}`)
    assert.ok(routes.every((route) => route.consumers.length > 0), `consumers missing ${id}`)
  }

  const readyContext = {
    sessions: { scope: () => ({}), retain: () => ({ dispose() {} }) },
    conversation: { input: { for: () => ({}) } },
    slots: { inject: () => () => undefined, register: () => () => undefined },
    sidebarRightTabs: { register: () => () => undefined },
    sidebarRight: { openResource: () => undefined, openResourceIn: () => undefined },
  }
  for (const version of ['0.3.0-rc.1', '0.4.0-rc.2']) {
    const profile = createDshCapabilityRegistry(version, 'client', readyContext).getProfile(readyContext)
    assert.equal(profile.capabilities.get('conversation.input.quote')?.status, 'ready', version)
    assert.equal(profile.capabilities.get('conversation.input.dock')?.status, 'ready', version)
    assert.equal(profile.capabilities.get('sidebar.right.session-pane')?.status, 'ready', version)
  }

  const missingProfile = createDshCapabilityRegistry('0.4.0-rc.2', 'client', {}).getProfile({})
  assert.equal(missingProfile.capabilities.get('conversation.input.quote')?.status, 'unavailable')
  assert.equal(missingProfile.capabilities.get('conversation.input.dock')?.status, 'unavailable')
  assert.equal(missingProfile.capabilities.get('sidebar.right.session-pane')?.status, 'unavailable')
})

test('sidebar right session pane adapter encodes/parses addresses and degrades to uiWorkspace.openSession', () => {
  const addr = buildTemporarySessionResourceAddress('temp/1', 'parent 1')
  assert.deepEqual(parseTemporarySessionResourceAddress(addr), {
    tempSessionId: 'temp/1',
    parentSessionId: 'parent 1',
  })
  assert.equal(parseTemporarySessionResourceAddress('dsh-resource://other/1'), undefined)

  const openedInMain: string[] = []
  const degraded = createSidebarRightSessionPaneAdapter({
    uiWorkspace: { openSession: (id: string) => { openedInMain.push(id) } },
  })
  assert.equal(degraded.supportsRightPane, false)
  assert.equal(degraded.openTemporarySession('parent-1', 'temp-1'), 'main')
  assert.deepEqual(openedInMain, ['temp-1'])
})

test('sidebar right session pane adapter reads tab.contentId, retains conversation facet, auto-expands sidebar, and closes by contentId', () => {
  const registeredSlots: Record<string, (props: Record<string, unknown>) => unknown> = {}
  const openedResources: Array<{ address: string; options: Record<string, unknown> }> = []
  const closedTabs: Array<{ sessionId: string; tabId: string }> = []
  let expanded = false
  let retainedArgs: { target: unknown; options: unknown } | undefined
  let released = 0

  const adapter = createSidebarRightSessionPaneAdapter({
    sidebarRightTabs: { register: () => () => undefined },
    sidebarRight: {
      mounted: { getSnapshot: () => 'parent-1' },
      isExpanded: () => expanded,
      toggleExpanded: () => { expanded = !expanded },
      openResource: (address: string, options: Record<string, unknown>) => {
        openedResources.push({ address, options })
      },
      tabsIn: () => [{
        id: 'tab-42',
        kind: 'codingns-temporary-session',
        contentId: buildTemporarySessionResourceAddress('temp-1', 'parent-1'),
      }],
      closeIn: (sessionId: string, tabId: string) => { closedTabs.push({ sessionId, tabId }) },
    },
    slots: {
      inject: (_name: string, cb: () => () => void) => cb(),
      register: (opts: { name: string }, comp: (props: Record<string, unknown>) => unknown) => {
        registeredSlots[opts.name] = comp
        return () => undefined
      },
    },
    sessions: {
      retain: (target: unknown, options: unknown) => {
        retainedArgs = { target, options }
        return { release: () => { released += 1 } }
      },
    },
  })

  const renderedTitles: string[] = []
  const renderedBodies: string[] = []
  const dispose = adapter.registerTabType({
    resolveTitle: (id) => `Title:${id}`,
    renderTabTitle: ({ tempSessionId }) => { renderedTitles.push(tempSessionId); return tempSessionId },
    renderTabBody: ({ tempSessionId }) => { renderedBodies.push(tempSessionId); return tempSessionId },
  })

  // Open auto-expands collapsed sidebar with destination: 'sidebar'.
  assert.equal(adapter.openTemporarySession('parent-1', 'temp-1'), 'rightbar')
  assert.equal(expanded, true)
  assert.equal(openedResources.length, 1)
  assert.equal(openedResources[0]?.options.destination, 'sidebar')

  // Slot renderers resolve tempSessionId from DSH's `useTabInfo().tab.contentId`.
  const useTabInfo = () => ({
    tab: {
      id: 'tab-42',
      contentId: buildTemporarySessionResourceAddress('temp-1', 'parent-1'),
    },
  })
  registeredSlots['sidebar.right.pane.tab.title']?.({ useTabInfo })
  registeredSlots['sidebar.right.pane.tab']?.({ useTabInfo, sessionId: 'parent-1' })
  assert.deepEqual(renderedTitles, ['temp-1'])
  assert.deepEqual(renderedBodies, ['temp-1'])

  // Retain requests the conversation facet and releases cleanly.
  const handle = adapter.retainSession('temp-1')
  assert.equal(retainedArgs?.target, 'temp-1')
  assert.deepEqual((retainedArgs?.options as { facets?: unknown })?.facets, { conversation: true })
  handle?.release()
  assert.equal(released, 1)

  // Close matches `tab.contentId`.
  adapter.closeTemporarySessionTabs('parent-1', 'temp-1')
  assert.deepEqual(closedTabs, [{ sessionId: 'parent-1', tabId: 'tab-42' }])
  dispose()
})
