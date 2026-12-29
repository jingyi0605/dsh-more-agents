import type {
  RelayIceServer,
  RelaySignalingTicketRequest,
  RelaySignalingTicketResponse,
} from '../shared/contracts/signaling.js'
import type { CodingNsControlApiClient } from '../host/control-api-client.js'
import { createDataChannelCarrier, createRelayTunnelHostCarrier, TUNNEL_DATA_CHANNEL_LABEL, type CodingNsCarrier, type DataChannelLike } from './carrier.js'
import {
  createSignalingUrl,
  waitForSignalingRegistered,
  type PeerConnectionLike,
  type SignalingSocketLike,
} from './webrtc-client.js'
import { createDshTransportDebugLogger, type DshTransportDebugLogger } from './debug.js'

/** Host 侧每个客户端会话使用一个独立的 PeerConnection。真实 Node WebRTC 实现由调用方注入。 */
export interface HostPeerConnectionLike extends Omit<PeerConnectionLike, 'createDataChannel' | 'createOffer'> {
  readonly connectionState?: string
  readonly iceConnectionState?: string
  createAnswer(): Promise<{ type: 'answer'; sdp?: string }>
  ondatachannel: ((event: { channel: DataChannelLike }) => void) | null
}

export interface HostSignalingTicketRequest {
  bindingId: string
  hostDtlsFingerprint: string
  credentialVersion?: number
}

export interface WebRtcHostAcceptorOptions {
  signalingTicket: RelaySignalingTicketResponse
  signalingSocketFactory(url: string): Promise<SignalingSocketLike> | SignalingSocketLike
  peerConnectionFactory(options: {
    iceServers: RelayIceServer[]
    iceTransportPolicy: 'all' | 'relay'
  }): HostPeerConnectionLike
  /** 已保留的兼容参数；disconnected 不再单独移除 Host session。 */
  disconnectedGracePeriodMs?: number
  channelLabel?: string
  onConnection?: (connection: WebRtcHostSession) => void | Promise<void>
  onSessionClosed?: (sessionId: string) => void | Promise<void>
  debug?: DshTransportDebugLogger
}

export interface WebRtcHostSession {
  readonly sessionId: string
  readonly peerConnection: HostPeerConnectionLike
  readonly carrier: CodingNsCarrier | null
  close(): Promise<void>
}

export interface WebRtcHostAcceptor {
  readonly signaling: SignalingSocketLike
  readonly sessions: ReadonlyMap<string, WebRtcHostSession>
  close(): Promise<void>
}

/**
 * 构造 Host 申请角色票据的请求 DTO，并在进入 Control API 前检查边界。
 * 指纹只做非空和控制字符校验，具体格式由 Codingns4DSH 绑定记录比较逻辑决定。
 */
export function createHostSignalingTicketRequest(input: HostSignalingTicketRequest): RelaySignalingTicketRequest {
  if (/[\r\n]/u.test(input.hostDtlsFingerprint)) {
    throw new TypeError('Host signaling ticket 的 DTLS fingerprint 无效')
  }
  const bindingId = input.bindingId.trim()
  const hostDtlsFingerprint = input.hostDtlsFingerprint.trim()
  if (!bindingId) throw new TypeError('Host signaling ticket 的 bindingId 不能为空')
  if (!hostDtlsFingerprint) {
    throw new TypeError('Host signaling ticket 的 DTLS fingerprint 无效')
  }
  if (input.credentialVersion !== undefined
    && (!Number.isInteger(input.credentialVersion) || input.credentialVersion < 1)) {
    throw new TypeError('Host signaling ticket 的 credentialVersion 必须是正整数')
  }
  return {
    bindingId,
    hostDtlsFingerprint,
    ...(input.credentialVersion === undefined ? {} : { credentialVersion: input.credentialVersion }),
  }
}

/** 通过已认证 Host 控制面会话申请 Host 角色信令票据。 */
export function requestHostSignalingTicket(
  controlClient: Pick<CodingNsControlApiClient, 'createSignalingTicket'>,
  accessToken: string,
  input: HostSignalingTicketRequest,
): Promise<RelaySignalingTicketResponse> {
  if (!accessToken.trim()) throw new TypeError('Host signaling ticket 的 accessToken 不能为空')
  return controlClient.createSignalingTicket(accessToken, createHostSignalingTicketRequest(input))
}

/**
 * 接收客户端 offer 并回传 answer 的 Host 侧 WebRTC 骨架。
 * 该函数只编排信令和可注入的 PeerConnection，不创建 Node WebRTC runtime 或网络服务。
 */
export async function acceptWebRtcHost(options: WebRtcHostAcceptorOptions): Promise<WebRtcHostAcceptor> {
  validateHostTicket(options.signalingTicket)
  const debug = options.debug ?? createDshTransportDebugLogger({ side: 'host', component: 'webrtc-host' })
  const signaling = await options.signalingSocketFactory(
    createSignalingUrl(options.signalingTicket.signalingBaseUrl, options.signalingTicket.ticket),
  )
  if ('readyState' in signaling) {
    await waitForSignalingRegistered(signaling, 15_000)
  }
  const heartbeat = 'readyState' in signaling
    ? setInterval(() => {
      if ((signaling as SignalingSocketLike & { readyState?: number }).readyState === 1) {
        try { signaling.send(JSON.stringify({ type: 'ping', at: new Date().toISOString() })) } catch { /* 断线由 close 处理 */ }
      }
    }, 20_000)
    : undefined
  const MAX_CLOSED_SESSION_IDS = 512
  const sessions = new Map<string, HostSessionImpl>()
  const queuedCandidates = new Map<string, Array<{ candidate: string; sdpMid: string | null }>>()
  const closedSessions = new Set<string>()
  let closed = false
  const markSessionClosed = (sessionId: string) => {
    closedSessions.delete(sessionId)
    closedSessions.add(sessionId)
    if (closedSessions.size > MAX_CLOSED_SESSION_IDS) {
      const oldest = closedSessions.values().next().value
      if (oldest !== undefined) closedSessions.delete(oldest)
    }
  }

  const onMessage = (event: Event) => {
    if (closed) return
    const raw = (event as MessageEvent<string>).data
    if (typeof raw !== 'string') return
    let message: HostSignalingMessage
    try { message = JSON.parse(raw) as HostSignalingMessage } catch { return }
    debug.log('signaling.message', { type: message.type, sessionId: 'sessionId' in message ? message.sessionId : null })
    if (message.type === 'offer') {
      if (message.senderRole !== 'client' || !message.sessionId || !message.sdp) return
      void handleOffer(message.sessionId, message.sdp).catch((error) => {
        debug.log('signaling.offer.error', {
          sessionId: message.sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
      return
    }
    if (message.type === 'candidate') {
      if (message.senderRole !== 'client' || !message.sessionId || !message.candidate) return
      const session = sessions.get(message.sessionId)
      if (session) {
        void session.addCandidate({ candidate: message.candidate, sdpMid: message.mid }).catch((error) => {
          debug.log('signaling.candidate.error', {
            sessionId: message.sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      } else if (closedSessions.has(message.sessionId)) {
        debug.log('signaling.candidate.drop', { sessionId: message.sessionId })
      } else {
        queuedCandidates.set(message.sessionId, [
          ...(queuedCandidates.get(message.sessionId) ?? []),
          { candidate: message.candidate, sdpMid: message.mid },
        ])
      }
      return
    }
    if (message.type === 'peer-left' && message.peerRole === 'client' && message.sessionId) {
      void closeSession(message.sessionId).catch((error) => {
        debug.log('signaling.peer-left.error', {
          sessionId: message.sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
  }
  const onClose = () => {
    void closeAllSessions().catch((error) => {
      debug.log('signaling.close.error', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
  const onError = (event: Event) => {
    const maybeError = (event as Event & { error?: unknown; message?: unknown }).error
      ?? (event as Event & { message?: unknown }).message
    debug.log('signaling.error', {
      error: maybeError instanceof Error ? maybeError.message : (maybeError === undefined ? 'signaling error' : String(maybeError)),
    })
  }
  signaling.addEventListener('message', onMessage)
  signaling.addEventListener('close', onClose)
  try {
    signaling.addEventListener('error', onError)
  } catch (error) {
    debug.log('signaling.error-listener.failed', {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const closeSession = async (sessionId: string, expectedSession?: HostSessionImpl) => {
    const current = sessions.get(sessionId)
    if (expectedSession !== undefined && current !== expectedSession) {
      try {
        await expectedSession.close()
      } catch (error) {
        debug.log('session.close.failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }
    markSessionClosed(sessionId)
    queuedCandidates.delete(sessionId)
    if (!current) return
    sessions.delete(sessionId)
    try {
      await current.close()
    } catch (error) {
      debug.log('session.close.failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      await options.onSessionClosed?.(sessionId)
    } catch (error) {
      debug.log('session.on-closed.failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const closeAllSessions = async () => {
    const current = [...sessions.keys()]
    await Promise.allSettled(current.map((sessionId) => closeSession(sessionId)))
  }
  const handleOffer = async (sessionId: string, sdp: string) => {
    if (closed) return
    closedSessions.delete(sessionId)
    let session = sessions.get(sessionId)
    try {
      if (!session) {
        let createdSession!: HostSessionImpl
        createdSession = new HostSessionImpl(
          sessionId,
          options.peerConnectionFactory({
            iceServers: options.signalingTicket.iceServers,
            iceTransportPolicy: options.signalingTicket.iceTransportPolicy,
          }),
          signaling,
          options.onConnection,
          () => closeSession(sessionId, createdSession),
          TUNNEL_DATA_CHANNEL_LABEL,
          options.disconnectedGracePeriodMs,
          debug,
        )
        session = createdSession
        sessions.set(sessionId, session)
      }
      const earlyCandidates = queuedCandidates.get(sessionId)
      if (earlyCandidates) {
        queuedCandidates.delete(sessionId)
        for (const candidate of earlyCandidates) {
          session.enqueueCandidate(candidate)
        }
      }
      await session.answerOffer(sdp)
      if (closed || sessions.get(sessionId) !== session) {
        await closeSession(sessionId, session)
        return
      }
      await session.drainCandidates()
    } catch (error) {
      debug.log('session.offer.failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      await closeSession(sessionId, session)
    }
  }

  return {
    signaling,
    get sessions() { return sessions },
    async close() {
      if (closed) return
      closed = true
      if (heartbeat !== undefined) clearInterval(heartbeat)
      signaling.removeEventListener('message', onMessage)
      signaling.removeEventListener('close', onClose)
      try {
        signaling.removeEventListener('error', onError)
      } catch {
        // 忽略最小 fake signaling socket 不支持 error 退订的情况。
      }
      queuedCandidates.clear()
      closedSessions.clear()
      await closeAllSessions()
      try {
        signaling.close(1000, 'host closed')
      } catch (error) {
        debug.log('signaling.close.failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}

type HostSignalingMessage =
  | { type: 'offer'; sdp: string; senderRole: 'client'; sessionId: string }
  | { type: 'candidate'; candidate: string; mid: string | null; senderRole: 'client'; sessionId: string }
  | { type: 'peer-left'; peerRole: 'client'; sessionId: string | null }
  | { type: 'error'; errorCode: string; detail: string }

class HostSessionImpl implements WebRtcHostSession {
  private _carrier: CodingNsCarrier | null = null
  private closed = false
  private offerPromise: Promise<void> | null = null
  private remoteDescriptionReady = false
  private drainingCandidates = false
  private readonly pendingCandidates: Array<{ candidate: string; sdpMid: string | null }> = []

  constructor(
    public readonly sessionId: string,
    public readonly peerConnection: HostPeerConnectionLike,
    private readonly signaling: SignalingSocketLike,
    private readonly onConnection: WebRtcHostAcceptorOptions['onConnection'],
    private readonly onTransportClosed: () => void | Promise<void>,
    channelLabel: string | undefined,
    private readonly disconnectedGracePeriodMs: number | undefined,
    private readonly debug?: DshTransportDebugLogger,
  ) {
    this.peerConnection.addEventListener?.('connectionstatechange', this.onPeerState)
    this.peerConnection.addEventListener?.('iceconnectionstatechange', this.onPeerState)
    this.peerConnection.onicecandidate = (event) => {
      if (this.closed || !event.candidate) return
      sendSignalingSafely(this.signaling, {
        type: 'candidate',
        candidate: event.candidate.candidate,
        mid: event.candidate.sdpMid,
        sessionId: this.sessionId,
      }, this.debug, { sessionId: this.sessionId })
    }
    this.peerConnection.ondatachannel = (event) => {
      if (this.closed) return
      const channel = event.channel
      if (channelLabel && 'label' in channel && typeof (channel as DataChannelLike & { label?: unknown }).label === 'string'
        && (channel as DataChannelLike & { label: string }).label !== channelLabel) {
        try { channel.close() } catch { /* ignore */ }
        return
      }
      if (this._carrier) {
        void this._carrier.close().catch((error) => {
          this.debug?.log('data-channel.previous-close.failed', {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
      this.debug?.log('data-channel.accepted', { sessionId: this.sessionId, label: channel.label ?? null })
      const carrier = createRelayTunnelHostCarrier(createDataChannelCarrier(channel, { ...(this.debug ? { debug: this.debug } : {}) }), this.debug)
      this._carrier = carrier
      carrier.onClosed?.(() => {
        if (this._carrier === carrier) this.notifyTransportClosed('data-channel-closed')
      })
      void (async () => {
        try {
          await this.onConnection?.(this)
        } catch (error) {
          this.debug?.log('session.on-connection.failed', {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
          this.notifyTransportClosed('on-connection-failed')
        }
      })()
    }
  }

  get carrier(): CodingNsCarrier | null { return this._carrier }

  answerOffer(sdp: string): Promise<void> {
    if (this.offerPromise) return this.offerPromise
    this.offerPromise = this.answerOfferOnce(sdp).finally(() => { this.offerPromise = null })
    return this.offerPromise
  }

  enqueueCandidate(candidate: { candidate: string; sdpMid: string | null }): void {
    if (this.closed) return
    this.pendingCandidates.push(candidate)
  }

  async addCandidate(candidate: { candidate: string; sdpMid: string | null }): Promise<void> {
    if (this.closed) return
    this.pendingCandidates.push(candidate)
    if (!this.remoteDescriptionReady || this.drainingCandidates) return
    await this.drainCandidates()
  }

  async drainCandidates(): Promise<void> {
    if (this.drainingCandidates || !this.remoteDescriptionReady || this.closed) return
    this.drainingCandidates = true
    try {
      while (!this.closed && this.pendingCandidates.length > 0) {
        const candidate = this.pendingCandidates.shift()!
        try {
          await this.peerConnection.addIceCandidate(candidate)
        } catch (error) {
          this.debug?.log('session.candidate.failed', {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    } finally {
      this.drainingCandidates = false
    }
  }

  private async answerOfferOnce(sdp: string): Promise<void> {
    if (this.closed) return
    await this.peerConnection.setRemoteDescription({ type: 'offer', sdp })
    if (this.closed) return
    this.remoteDescriptionReady = true
    await this.drainCandidates()
    if (this.closed) return
    const answer = await this.peerConnection.createAnswer()
    // 先发 answer 再 setLocalDescription：werift 的 setLocalDescription 内部会 await
    // gatherCandidates()，STUN/TURN 不可达时要等满 5s 才返回。answer SDP 由 createAnswer
    // 生成，已带 ice-ufrag/ice-pwd 与 DTLS fingerprint，候选靠 trickle 后续补发，
    // 因此这里无需等收集完成。
    if (!this.closed) {
      const sent = sendSignalingSafely(this.signaling, {
        type: 'answer',
        sdp: answer.sdp ?? '',
        sessionId: this.sessionId,
      }, this.debug, { sessionId: this.sessionId })
      if (!sent) {
        throw new Error('Relay signaling send failed while answering offer')
      }
    }
    if (this.closed) return
    await this.peerConnection.setLocalDescription(answer)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.pendingCandidates.length = 0
    this.peerConnection.onicecandidate = null
    this.peerConnection.ondatachannel = null
    this.peerConnection.removeEventListener?.('connectionstatechange', this.onPeerState)
    this.peerConnection.removeEventListener?.('iceconnectionstatechange', this.onPeerState)
    const carrier = this._carrier
    this._carrier = null
    try {
      await carrier?.close()
    } catch (error) {
      this.debug?.log('session.carrier-close.failed', {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      this.peerConnection.close()
    } catch (error) {
      this.debug?.log('session.peer-close.failed', {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private notifyTransportClosed(reason: string): void {
    void (async () => {
      try {
        await this.onTransportClosed()
      } catch (error) {
        this.debug?.log('session.transport-closed.failed', {
          sessionId: this.sessionId,
          type: reason,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  }

  private readonly onPeerState = () => {
    const state = this.peerConnection as HostPeerConnectionLike & { connectionState?: string; iceConnectionState?: string }
    const value = state.connectionState ?? state.iceConnectionState
    if (value === 'failed' || value === 'closed') {
      this.notifyTransportClosed(`peer-${value}`)
    }
  }
}

function sendSignalingSafely(
  signaling: SignalingSocketLike,
  payload: Record<string, unknown>,
  debug: DshTransportDebugLogger | undefined,
  context: Record<string, unknown>,
): boolean {
  try {
    signaling.send(JSON.stringify(payload))
    return true
  } catch (error) {
    debug?.log('signaling.send.failed', {
      ...context,
      type: typeof payload.type === 'string' ? payload.type : undefined,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

function validateHostTicket(ticket: RelaySignalingTicketResponse): void {
  if (!ticket.ticket.trim() || !ticket.bindingId.trim() || !ticket.signalingBaseUrl.trim()) {
    throw new TypeError('Host signaling ticket 缺少必需字段')
  }
  if (!ticket.hostDtlsFingerprint.trim() || /[\r\n]/u.test(ticket.hostDtlsFingerprint)) {
    throw new TypeError('Host signaling ticket 的 DTLS fingerprint 无效')
  }
  if (ticket.credentialVersion !== undefined
    && (!Number.isInteger(ticket.credentialVersion) || ticket.credentialVersion < 1)) {
    throw new TypeError('Host signaling ticket 的 credentialVersion 无效')
  }
}
