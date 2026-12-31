import {
  buildTemporarySessionQuoteSummary,
  type TemporarySessionRecord,
} from '../../shared/contracts/temporary-session.js'
import { createSidebarRightSessionPaneAdapter } from '../../dsh-capabilities/client/sidebar-right-session-pane-adapter.js'
import { createTemporarySessionDraftAdapter } from '../../dsh-capabilities/client/temporary-session-draft-adapter.js'
import { readSessionDeletionUiRefresh } from '../../dsh-capabilities/client/session-deletion-adapter.js'
import { resolveCodingNsTranslator } from '../locale.js'
import {
  readNativeWorkspaceSnapshot,
  registerSideSessionListOverlay,
} from '../native-workspace-store.js'
import { registerTemporarySessionComposerBar } from '../temporary-sessions/composer-bar.js'
import { registerTemporarySessionRightbarPane } from '../temporary-sessions/rightbar-pane.js'
import {
  registerTemporarySessionSelectionAction,
  startTemporarySessionSelectionPopover,
} from '../temporary-sessions/selection-popover.js'
import { TemporarySessionClientStore } from '../temporary-sessions/store.js'
import type { CodingNsClientFeatureModule } from './types.js'

const fallbackT = resolveCodingNsTranslator()
const NARROW_VIEWPORT_MAX_PX = 900

function createClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `ts-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= NARROW_VIEWPORT_MAX_PX
}

/**
 * Client-side Temporary Sessions feature module:
 * - Sole creation entry: text selection on assistant/user messages -> "New temporary session"
 * - Reverse flow: text selection inside a temporary session -> "Bring back to main session"
 * - Full external Agent adapter inheritance & switching via real DSH sessions
 * - Desktop right-sidebar split pane, narrow-screen fallback, and `conversation.input.dock` switcher
 * - Composable left-sidebar hiding independent of `peerHost`, plus Promote & spec021/spec025 Delete
 */
export const temporarySessionsFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'temporarySessions',
    version: '1.0.0',
    enabledByDefault: true,
    dependencies: ['cliAdapters'],
    runtime: 'client',
    requires: [
      { capability: 'conversation.input.quote', required: false, fallback: 'degrade' },
      { capability: 'conversation.input.dock', required: false, fallback: 'degrade' },
      { capability: 'sidebar.right.session-pane', required: false, fallback: 'degrade' },
    ],
    ui: {
      label: fallbackT('feature.temporarySessions.label'),
      description: fallbackT('feature.temporarySessions.description'),
      labelKey: 'feature.temporarySessions.label',
      descriptionKey: 'feature.temporarySessions.description',
      order: 36,
      defaultOpen: false,
    },
  },
  start(context) {
    const services = context.services
    const t = resolveCodingNsTranslator(services.locale)
    const store = new TemporarySessionClientStore(services.rpc)
    const uiContext = services.uiContext
    const draftAdapter = createTemporarySessionDraftAdapter(uiContext ?? {
      sessions: services.sessions,
      uiWorkspace: services.uiWorkspace,
    })
    const paneAdapter = createSidebarRightSessionPaneAdapter(uiContext ?? {
      slots: services.slots,
      sidebarRight: services.sidebarRight,
      uiWorkspace: services.uiWorkspace,
      sessions: services.sessions,
    })
    const uiRefresh = readSessionDeletionUiRefresh(uiContext ?? {
      sessions: services.sessions,
      uiWorkspace: services.uiWorkspace,
    })

    const notify = (sessionId: string, level: 'info' | 'error', message: string): void => {
      if (typeof services.contextMenus?.notify === 'function') {
        services.contextMenus.notify(message, level === 'info')
        return
      }
      draftAdapter.notifySession(sessionId, level, message)
    }

    const openTemp = async (record: TemporarySessionRecord): Promise<void> => {
      if (!record.isOpen) {
        await store.update({ sessionId: record.sessionId, isOpen: true })
      }
      paneAdapter.openTemporarySession(record.parentSessionId, record.sessionId, {
        preferMainView: isNarrowViewport(),
      })
    }

    const closeTemp = async (record: TemporarySessionRecord): Promise<void> => {
      paneAdapter.closeTemporarySessionTabs(record.parentSessionId, record.sessionId)
      await store.update({ sessionId: record.sessionId, isOpen: false })
      if (uiRefresh?.isMainViewSession(record.sessionId)) {
        paneAdapter.openMainSession(record.parentSessionId)
      }
    }

    const renameTemp = async (record: TemporarySessionRecord, title: string): Promise<void> => {
      await store.update({ sessionId: record.sessionId, title })
    }

    const promoteTemp = async (record: TemporarySessionRecord): Promise<void> => {
      const result = await store.promote({ sessionId: record.sessionId })
      if (!result.ok) {
        notify(record.parentSessionId, 'error', t('tempSession.error.promoteFailed', { reason: result.message }))
        return
      }
      paneAdapter.closeTemporarySessionTabs(record.parentSessionId, record.sessionId)
      uiRefresh?.refreshSessionListNow()
      notify(record.parentSessionId, 'info', t('tempSession.notice.promoted'))
    }

    const deleteTemp = async (record: TemporarySessionRecord): Promise<void> => {
      const result = await store.delete(record.sessionId)
      if (!result.ok) {
        notify(record.parentSessionId, 'error', t('tempSession.error.deleteFailed', { reason: result.message }))
        return
      }
      paneAdapter.closeTemporarySessionTabs(record.parentSessionId, record.sessionId)
      if (uiRefresh?.isMainViewSession(record.sessionId)) {
        paneAdapter.openMainSession(record.parentSessionId)
      }
      uiRefresh?.refreshSessionList(record.sessionId)
      if (result.value.status === 'queued_restart') {
        notify(record.parentSessionId, 'info', t('tempSession.delete.queuedRestart'))
      }
    }

    const resolveSessionTitle = (sessionId: string): string => {
      const tempRecord = store.getById(sessionId)
      if (tempRecord !== undefined && tempRecord.title.trim() !== '') return tempRecord.title
      const listSnapshot = (services.sessions as {
        readonly list?: { getSnapshot?(): { readonly byId?: Record<string, { readonly displayTitle?: string; readonly title?: string }> } }
      } | undefined)?.list?.getSnapshot?.()
      const summary = listSnapshot?.byId?.[sessionId]
      const rawTitle = summary?.displayTitle ?? summary?.title
      return typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : sessionId
    }

    const resolveWorkspaceLabel = (record: TemporarySessionRecord): string | undefined => {
      const snapshot = readNativeWorkspaceSnapshot(uiContext)
      if (snapshot !== undefined) {
        const matched = (record.workspaceId !== undefined
          ? snapshot.items.find((item) => item.workspaceId === record.workspaceId)
          : undefined)
          ?? snapshot.items.find((item) => item.sessionIds.includes(record.sessionId) || item.sessionIds.includes(record.parentSessionId))
        if (matched !== undefined && matched.title.trim() !== '') return matched.title.trim()
      }
      const normalized = record.cwd.replace(/[\\/]+$/u, '')
      const segment = normalized.split(/[\\/]/u).pop()?.trim()
      return segment !== undefined && segment !== '' ? segment : undefined
    }

    const referenceParentInTemp = async (record: TemporarySessionRecord): Promise<void> => {
      const parentTitle = resolveSessionTitle(record.parentSessionId)
      const outcome = await draftAdapter.insertSessionReferenceIntoSession(record.sessionId, {
        sessionId: record.parentSessionId,
        label: parentTitle,
      }, { navigateIfUnmounted: false, waitTimeoutMs: 2_500 })
      if (!outcome.ok) {
        notify(record.sessionId, 'error', t('tempSession.error.referenceFailed', { reason: outcome.message }))
        return
      }
      notify(record.sessionId, 'info', t('tempSession.notice.referencedParent'))
    }

    const referenceTempInParent = async (record: TemporarySessionRecord): Promise<void> => {
      const outcome = await draftAdapter.insertSessionReferenceIntoSession(record.parentSessionId, {
        sessionId: record.sessionId,
        label: record.title,
      }, { navigateIfUnmounted: true, waitTimeoutMs: 2_500 })
      if (!outcome.ok) {
        notify(record.parentSessionId, 'error', t('tempSession.error.referenceFailed', { reason: outcome.message }))
        return
      }
      notify(record.parentSessionId, 'info', t('tempSession.notice.referencedInParent'))
    }

    const handleCreateFromSelection = async (parentSessionId: string, selectedText: string): Promise<void> => {
      const created = await store.create({
        parentSessionId,
        selectedText,
        clientId: createClientId(),
      })
      if (!created.ok) {
        notify(parentSessionId, 'error', t('tempSession.error.createFailed', { reason: created.message }))
        return
      }
      const record = created.value.record
      uiRefresh?.refreshSessionListNow()
      const mode = paneAdapter.openTemporarySession(parentSessionId, record.sessionId, {
        preferMainView: isNarrowViewport(),
      })
      const parentTitle = resolveSessionTitle(parentSessionId)
      const summary = buildTemporarySessionQuoteSummary(selectedText, {
        label: t('tempSession.quote.fromMainLabel'),
        title: parentTitle,
      })
      const inserted = await draftAdapter.insertQuoteIntoSession(record.sessionId, selectedText, {
        summary,
        sessionReference: { sessionId: parentSessionId, label: parentTitle },
        navigateIfUnmounted: mode === 'main',
        waitTimeoutMs: 5_000,
      })
      if (!inserted.ok) {
        notify(record.sessionId, 'error', t('tempSession.error.quoteInsertFailed', { reason: inserted.message }))
      }
    }

    const handleBringBackSelection = async (tempSessionId: string, selectedText: string): Promise<void> => {
      const record = store.getById(tempSessionId)
      if (record === undefined) return
      const summary = buildTemporarySessionQuoteSummary(selectedText, {
        label: t('tempSession.quote.fromTempLabel'),
        title: record.title,
      })
      const inserted = await draftAdapter.insertQuoteIntoSession(record.parentSessionId, selectedText, {
        summary,
        navigateIfUnmounted: true,
      })
      if (!inserted.ok) {
        notify(tempSessionId, 'error', t('tempSession.error.bringBackFailed', { reason: inserted.message }))
        return
      }
      notify(record.parentSessionId, 'info', t('tempSession.notice.broughtBack'))
    }

    // 1. Mark unpromoted temporary sessions with `origin: 'side'` & `parentId` in `sessions.list`
    //    so DSH hides them from both workspace groups and "Ungrouped" in the left sidebar while
    //    preserving genuine workspace binding (`workspaces.list`) for the embedded composer.
    context.resources.add(registerSideSessionListOverlay(
      uiContext,
      (sid) => store.getById(sid)?.parentSessionId,
      store.subscribe,
    ))

    // 2. Register right-sidebar temporary session tab + narrow-screen main header banner.
    context.resources.add(registerTemporarySessionRightbarPane({
      adapter: paneAdapter,
      slots: services.slots,
      store,
      locale: services.locale,
      resolveContextLabels: (record) => {
        const workspaceLabel = resolveWorkspaceLabel(record)
        const parentTitle = resolveSessionTitle(record.parentSessionId)
        return {
          ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
          parentTitle,
        }
      },
      actions: {
        onRename: renameTemp,
        onPromote: promoteTemp,
        onClose: closeTemp,
        onDelete: deleteTemp,
        onReturnMain: (record) => { paneAdapter.openMainSession(record.parentSessionId) },
        onReferenceParent: referenceParentInTemp,
        onReferenceInParent: referenceTempInParent,
      },
    }))

    // 3. Register parent-composer switcher capsule in `conversation.input.dock`.
    context.resources.add(registerTemporarySessionComposerBar({
      slots: services.slots,
      store,
      sessionsService: services.sessions,
      locale: services.locale,
      handlers: {
        onOpenTemp: openTemp,
        onReferenceTemp: referenceTempInParent,
        onRenameTemp: renameTemp,
        onPromoteTemp: promoteTemp,
        onCloseTemp: closeTemp,
        onDeleteTemp: deleteTemp,
      },
    }))

    // 4. Register the sole creation & bring-back entry:
    //    - Primary path: DSH's native `conversation.chat.selection-actions` pill (sits beside "Quote text" on both AI & user messages).
    //    - Fallback path: DOM selection popover, auto-suppressed whenever DSH's native quote bar is active.
    const nativeSelectionAction = registerTemporarySessionSelectionAction({
      slots: services.slots,
      store,
      locale: services.locale,
      onCreateFromSelection: handleCreateFromSelection,
      onBringBackSelection: handleBringBackSelection,
    })
    context.resources.add(() => nativeSelectionAction.dispose())

    const popover = startTemporarySessionSelectionPopover({
      locale: services.locale,
      ...(services.slots === undefined ? {} : { slots: services.slots }),
      isTemporarySession: (sid) => store.isTemporarySession(sid),
      onCreateFromSelection: handleCreateFromSelection,
      onBringBackSelection: handleBringBackSelection,
    })
    context.resources.add(() => popover.dispose())

    // 5. Hydrate existing temporary sessions from Host.
    void store.refresh()
  },
}
