import { isCodingNsOwnerPeer } from '../../dsh-capabilities/host/connection-peer-adapter.js'
import { readService } from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { CodingNsCliSessionConfig, CodingNsCliSessionRecord } from '../../shared/contracts/cli-adapter.js'
import type { FeatureModule } from '../../shared/contracts/feature.js'
import {
  TemporarySessionError,
  type TemporarySessionCreateRequest,
  type TemporarySessionDeleteRequest,
  type TemporarySessionListRequest,
  type TemporarySessionPromoteRequest,
  type TemporarySessionUpdateRequest,
} from '../../shared/contracts/temporary-session.js'
import {
  readCliSessionRecordsFromFile,
  resolveCliSessionsFilePath,
} from '../cli-adapters/session-store.js'
import type { ExternalCleanupEnv } from '../session-cleanup/external/types.js'
import { resolveStateDirectory } from '../state-directory.js'
import { registerNonRegularSessionGuard } from '../session-agent-context.js'
import { TemporarySessionService } from '../temporary-sessions/service.js'
import { deriveCallerKey } from './session-deletion.js'
import type { CodingNsHostServices } from './types.js'

export interface TemporarySessionsHostFeatureOptions {
  readonly stateDirectory?: string
  readonly externalCleanupEnv?: ExternalCleanupEnv
  readonly now?: () => number
}

export function createTemporarySessionsFeature(
  options: TemporarySessionsHostFeatureOptions = {},
): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'temporarySessions',
      version: '1.0.0',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
      requires: [],
    },
    async start(context) {
      const host = context.services.dshContext
      const connection = readService(host, 'connection')
      const stateDirectory = resolveStateDirectory({ explicit: options.stateDirectory })

      const service = new TemporarySessionService({
        stateDirectory,
        dshContext: host,
        ...(context.services.nativeSessions === undefined ? {} : { nativeSessions: context.services.nativeSessions }),
        readSettings: () => context.services.settings?.get(),
        getCliSessionConfig: async (sessionId) => {
          const target = context.services.rpc.resolve('cli/session/get')
          if (target === null) return undefined
          const value = await target.handler(target.action, { sessionId })
          return isRecord(value) && typeof value.adapterId === 'string'
            ? value as unknown as CodingNsCliSessionConfig
            : undefined
        },
        setCliSessionConfig: async (sessionId, config) => {
          const target = context.services.rpc.resolve('cli/session/set')
          if (target === null) return undefined
          const value = await target.handler(target.action, { sessionId, ...config })
          return isRecord(value) && typeof value.adapterId === 'string'
            ? value as unknown as CodingNsCliSessionConfig
            : undefined
        },
        readCliSessionRecord: async (sessionId) => {
          const fromFile = await readCliSessionRecordsFromFile(resolveCliSessionsFilePath(stateDirectory)).catch(() => [] as CodingNsCliSessionRecord[])
          const matchFile = fromFile.find((item) => item.dshSessionId === sessionId)
          if (matchFile !== undefined) return matchFile
          const fromSettings = context.services.settings?.get().cliSessions ?? []
          return fromSettings.find((item) => item.dshSessionId === sessionId)
        },
        deleteDshSession: async (sessionId, callerKey, signal) => {
          const prepareTarget = context.services.rpc.resolve('sessionDeletion/prepare')
          const commitTarget = context.services.rpc.resolve('sessionDeletion/commit')
          if (prepareTarget === null || commitTarget === null) return 'not_found'
          const localCaller = {
            peer: (connection as { browserPeer?: unknown; operator?: unknown } | undefined)?.browserPeer
              ?? (connection as { operator?: unknown } | undefined)?.operator,
            localRequest: true,
            signal,
            callerKey,
          }
          let prepared: unknown
          try {
            prepared = await prepareTarget.handler(prepareTarget.action, { sessionId }, localCaller)
          } catch (error) {
            const code = isRecord(error) ? error.code : undefined
            if (code === 'SESSION_DELETION_NOT_FOUND' || code === 'SESSION_DELETION_UNMATERIALIZED') {
              return 'not_found'
            }
            throw error
          }
          if (!isRecord(prepared)) return 'not_found'
          if (prepared.reasonCode === 'SESSION_DELETION_ALREADY_PENDING') return 'queued_restart'
          const mode = prepared.mode
          const token = typeof prepared.prepareToken === 'string' ? prepared.prepareToken : undefined
          if (token === undefined || (mode !== 'immediate' && mode !== 'restart-replay')) {
            if (prepared.reasonCode === 'SESSION_DELETION_NOT_FOUND' || prepared.reasonCode === 'SESSION_DELETION_UNMATERIALIZED') {
              return 'not_found'
            }
            return 'queued_restart'
          }
          const committed = await commitTarget.handler(
            commitTarget.action,
            { sessionId, prepareToken: token, mode },
            localCaller,
          )
          if (isRecord(committed) && committed.status === 'queued') return 'queued_restart'
          return 'deleted'
        },
        ...(options.externalCleanupEnv === undefined ? {} : { externalCleanupEnv: options.externalCleanupEnv }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })

      context.resources.add(registerNonRegularSessionGuard((sessionId) => service.isTemporarySession(sessionId)))

      context.resources.add(context.services.rpc.register('temporarySessions', async (action, payload, caller) => {
        const call = fields(caller ?? {})
        const signal = call.signal instanceof AbortSignal ? call.signal : undefined
        const body = fields(payload)
        switch (action) {
          case 'list':
            return service.list(body as unknown as TemporarySessionListRequest)
          case 'create':
            return service.create(body as unknown as TemporarySessionCreateRequest)
          case 'update':
            return service.update(body as unknown as TemporarySessionUpdateRequest)
          case 'promote':
            return service.promote(body as unknown as TemporarySessionPromoteRequest)
          case 'delete': {
            assertOwner(connection, call)
            return service.delete(
              body as unknown as TemporarySessionDeleteRequest,
              deriveCallerKey(call.peer),
              signal,
            )
          }
          case 'cascadeDeleteParent': {
            // Internal Host-to-Host hook triggered from sessionDeletion/sessionCleanup onSessionRemoved.
            if (call.localRequest !== true && caller !== undefined) {
              assertOwner(connection, call)
            }
            const parentSessionId = typeof body.parentSessionId === 'string' ? body.parentSessionId : ''
            return service.cascadeDeleteByParent(parentSessionId, deriveCallerKey(call.peer), signal)
          }
          default:
            throw new TemporarySessionError(
              'TEMP_SESSION_INVALID_INPUT',
              `Unknown temporarySessions action: ${action}`,
            )
        }
      }))
    },
  }
}

function assertOwner(connection: unknown, call: Record<string, unknown>): void {
  const peers = connection as { browserPeer?: unknown; operator?: unknown } | undefined
  if (
    !peers
    || (peers.browserPeer === undefined && peers.operator === undefined)
    || !isCodingNsOwnerPeer(connection, call.peer)
  ) {
    throw new TemporarySessionError(
      'TEMP_SESSION_FORBIDDEN',
      'Only the authenticated Host owner may delete temporary sessions',
    )
  }
}

function fields(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
