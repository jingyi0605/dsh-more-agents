import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptWebRtcHost,
  createHostSignalingTicketRequest,
  requestHostSignalingTicket,
  type HostPeerConnectionLike,
} from '../data/build/dist/transport/index.js'
import {
  adaptWeriftPeerConnection,
  type WeriftPeerConnectionLike,
} from '../data/build/dist/host/index.js'

function ticket() {
  return {
    ticket: 'host-ticket',
    expiresAt: '2026-09-21T00:01:00.000Z',
    signalingBaseUrl: 'https://relay.example.com',
    iceServers: [{ urls: 'stun:stun.example.com:3478' }],
    iceTransportPolicy: 'all' as const,
    hostDtlsFingerprint: 'SHA-256 AA:BB:CC',
    bindingId: 'binding-1',
    tunnelDomain: 'host.example',
    trafficRemainingBytes: '0',
    credentialVersion: 3,
  }
}

test('Host ticket DTO 校验 binding、fingerprint 和 credentialVersion 边界', () => {
  assert.deepEqual(createHostSignalingTicketRequest({
    bindingId: ' binding-1 ',
    hostDtlsFingerprint: ' SHA-256 AA:BB:CC ',
    credentialVersion: 3,
  }), {
    bindingId: 'binding-1',
    hostDtlsFingerprint: 'SHA-256 AA:BB:CC',
    credentialVersion: 3,
  })
  assert.throws(() => createHostSignalingTicketRequest({ bindingId: '', hostDtlsFingerprint: 'x' }), /bindingId/u)
  assert.throws(() => createHostSignalingTicketRequest({ bindingId: 'b', hostDtlsFingerprint: 'x\n' }), /fingerprint/u)
  assert.throws(() => createHostSignalingTicketRequest({ bindingId: 'b', hostDtlsFingerprint: 'x', credentialVersion: 0 }), /credentialVersion/u)
})

test('Host acceptor 为每个客户端 offer 创建 answer，并接管 DataChannel carrier', async () => {
  const listeners = new Map<string, (event: Event) => void>()
  const sent: Array<Record<string, unknown>> = []
  const socket = {
    send(data: string) { sent.push(JSON.parse(data) as Record<string, unknown>) },
    close() {},
    addEventListener(type: string, listener: (event: Event) => void) { listeners.set(type, listener) },
    removeEventListener(type: string) { listeners.delete(type) },
  }
  const channelListeners = new Map<string, (event: Event) => void>()
  const channel = {
    readyState: 'open',
    send() {},
    close() {},
    addEventListener(type: string, listener: (event: Event) => void) { channelListeners.set(type, listener) },
    removeEventListener(type: string) { channelListeners.delete(type) },
  }
  let peer: HostPeerConnectionLike
  const peerListeners = new Map<string, (event: Event) => void>()
  let remoteSdp = ''
  let closed = false
  const candidates: string[] = []
  peer = {
    connectionState: 'connected',
    onicecandidate: null,
    ondatachannel: null,
    createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\n' }),
    setRemoteDescription: async (description) => { remoteSdp = description.sdp },
    setLocalDescription: async () => {},
    addIceCandidate: async (candidate) => { candidates.push(candidate.candidate) },
    addEventListener: (type, listener) => { peerListeners.set(type, listener) },
    removeEventListener: (type) => { peerListeners.delete(type) },
    close: () => { closed = true },
  }
  const carriers: unknown[] = []
  const closedSessions: string[] = []
  const host = await acceptWebRtcHost({
    signalingTicket: ticket(),
    signalingSocketFactory: () => socket,
    peerConnectionFactory: () => peer,
    onConnection: (connection) => { carriers.push(connection.carrier) },
    onSessionClosed: (sessionId) => { closedSessions.push(sessionId) },
  })
  listeners.get('message')?.({ data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:early', mid: '0', senderRole: 'client', sessionId: 'session-1',
  }) } as MessageEvent<string>)
  listeners.get('message')?.({ data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=client\r\n', senderRole: 'client', sessionId: 'session-1',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(remoteSdp, 'v=0\r\no=client\r\n')
  assert.deepEqual(candidates, ['candidate:early'])
  assert.deepEqual(sent, [{ type: 'answer', sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\n', sessionId: 'session-1' }])
  peer.ondatachannel?.({ channel })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.sessions.size, 1)
  assert.equal(carriers.length, 1)
  peer.connectionState = 'disconnected'
  peerListeners.get('connectionstatechange')?.({} as Event)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(host.sessions.size, 1)
  peer.connectionState = 'failed'
  peerListeners.get('connectionstatechange')?.({} as Event)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.sessions.size, 0)
  assert.deepEqual(closedSessions, ['session-1'])
  channelListeners.get('close')?.({} as Event)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.sessions.size, 0)
  assert.deepEqual(closedSessions, ['session-1'])
  await host.close()
  assert.equal(closed, true)
  assert.equal(host.sessions.size, 0)
})

test('Host ticket 请求委托给 Control API 并保留 credentialVersion', async () => {
  let received: unknown
  const result = await requestHostSignalingTicket({
    createSignalingTicket: async (_token, request) => {
      received = request
      return ticket()
    },
  }, 'access-token', { bindingId: 'binding-1', hostDtlsFingerprint: 'SHA256:AA:BB:CC', credentialVersion: 3 })
  assert.equal(result.bindingId, 'binding-1')
  assert.deepEqual(received, { bindingId: 'binding-1', hostDtlsFingerprint: 'SHA256:AA:BB:CC', credentialVersion: 3 })
})

function createWeriftPeerStub(overrides: Partial<WeriftPeerConnectionLike> = {}) {
  let connectCalls = 0
  const peer: WeriftPeerConnectionLike & { connectCalls: number } = {
    connectionState: 'new',
    iceConnectionState: 'new',
    onicecandidate: null,
    ondatachannel: null,
    createAnswer: async () => ({ sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\n' }),
    setRemoteDescription: async () => {},
    setLocalDescription: async () => {},
    addIceCandidate: async () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    close: () => {},
    connect: async () => { connectCalls += 1 },
    get connectCalls() { return connectCalls },
    ...overrides,
  }
  return peer
}

test('首个本地候选出现即提前 connect，绕开 STUN 收集的 5s 等待', async () => {
  // werift 的 setLocalDescription(answer) 会先 await gatherCandidates() 再 connect()，
  // STUN 不可达时要等满 5s 才建连。适配层必须在首个本地候选出现时提前 connect()。
  const peer = createWeriftPeerStub()
  const adapted = adaptWeriftPeerConnection(peer)
  const seen: unknown[] = []
  adapted.onicecandidate = (event) => { seen.push(event) }
  await adapted.setRemoteDescription({ type: 'offer', sdp: 'v=0\r\n' })
  const emit = peer.onicecandidate as (event: unknown) => void
  // 没有候选的 icecandidate（收集结束）绝不能触发 connect。
  emit({ type: 'icecandidate', candidate: undefined })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(peer.connectCalls, 0, '零候选时不得调用 connect')
  emit({ type: 'icecandidate', candidate: { candidate: 'candidate:1' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(peer.connectCalls, 1)
  assert.equal(seen.length, 2, '原始 onicecandidate 回调必须继续收到全部事件')
  // 后续候选与 werift 自己的收尾 connect() 都不能重复握手。
  emit({ type: 'icecandidate', candidate: { candidate: 'candidate:2' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(peer.connectCalls, 1, 'connect 只能调用一次')
})

test('remote description 就绪前不提前 connect', async () => {
  // iceTransport.start() 缺 remoteParams 会直接抛错，因此必须等 setRemoteDescription。
  const peer = createWeriftPeerStub()
  const adapted = adaptWeriftPeerConnection(peer)
  adapted.onicecandidate = () => {}
  const emit = peer.onicecandidate as (event: unknown) => void
  emit({ type: 'icecandidate', candidate: { candidate: 'candidate:1' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(peer.connectCalls, 0)
  await adapted.setRemoteDescription({ type: 'offer', sdp: 'v=0\r\n' })
  emit({ type: 'icecandidate', candidate: { candidate: 'candidate:1' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(peer.connectCalls, 1)
})

test('提前 connect 抛错不会影响主流程', async () => {
  const peer = createWeriftPeerStub({ connect: async () => { throw new Error('boom') } })
  const adapted = adaptWeriftPeerConnection(peer)
  adapted.onicecandidate = () => {}
  await adapted.setRemoteDescription({ type: 'offer', sdp: 'v=0\r\n' })
  const emit = peer.onicecandidate as (event: unknown) => void
  emit({ type: 'icecandidate', candidate: { candidate: 'candidate:1' } })
  await new Promise((resolve) => setImmediate(resolve))
  // 仍可继续走正常 answer 流程。
  assert.equal((await adapted.createAnswer()).type, 'answer')
})

test('缺少 private connect 时适配层退化为原行为', async () => {
  const peer = createWeriftPeerStub()
  delete (peer as { connect?: unknown }).connect
  const adapted = adaptWeriftPeerConnection(peer)
  adapted.onicecandidate = () => {}
  await adapted.setRemoteDescription({ type: 'offer', sdp: 'v=0\r\n' })
  const emit = peer.onicecandidate as (event: unknown) => void
  assert.doesNotThrow(() => emit({ type: 'icecandidate', candidate: { candidate: 'candidate:1' } }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await adapted.createAnswer()).type, 'answer')
})

test('acceptWebRtcHost 在 addIceCandidate/answerOffer/signaling.send/onConnection 抛错及乱序断网时不产生 unhandledRejection 且隔离单会话', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })

  const listeners = new Map<string, Set<(event: Event) => void>>()
  let failSendForSession: string | null = null
  const sent: Array<Record<string, unknown>> = []
  const socket = {
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>
      if (failSendForSession !== null && parsed.sessionId === failSendForSession) {
        throw new Error('signaling websocket half-closed')
      }
      sent.push(parsed)
    },
    close() {},
    addEventListener(type: string, listener: (event: Event) => void) {
      let bucket = listeners.get(type)
      if (!bucket) { bucket = new Set(); listeners.set(type, bucket) }
      bucket.add(listener)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
  }
  const emitSocket = (type: string, event: Event): void => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
  }

  let peerIndex = 0
  const createdPeers: Array<{ peer: HostPeerConnectionLike; closed: boolean }> = []
  const makeChannel = () => {
    const channelListeners = new Map<string, (event: Event) => void>()
    return {
      readyState: 'open',
      send() {},
      close() {},
      addEventListener(type: string, listener: (event: Event) => void) { channelListeners.set(type, listener) },
      removeEventListener(type: string) { channelListeners.delete(type) },
    }
  }

  let throwOnConnectionSession: string | null = null
  const host = await acceptWebRtcHost({
    signalingTicket: ticket(),
    signalingSocketFactory: () => socket,
    peerConnectionFactory: () => {
      const index = ++peerIndex
      const record = {
        closed: false,
        peer: {
          connectionState: 'connected',
          onicecandidate: null,
          ondatachannel: null,
          createAnswer: async () => ({ type: 'answer' as const, sdp: `v=0\r\no=host-${index}\r\n` }),
          setRemoteDescription: async () => {
            if (index === 2) throw new Error('invalid remote SDP')
          },
          setLocalDescription: async () => {},
          addIceCandidate: async (candidate) => {
            if (candidate.candidate.includes('bad')) throw new Error('peer closed or out-of-order candidate')
          },
          addEventListener: () => {},
          removeEventListener: () => {},
          close: () => { record.closed = true },
        } as HostPeerConnectionLike,
      }
      createdPeers.push(record)
      return record.peer
    },
    onConnection: async (session) => {
      if (session.sessionId === throwOnConnectionSession) {
        throw new Error('onConnection handler failed')
      }
    },
    onSessionClosed: async (sessionId) => {
      if (sessionId === 'session-offer-fail') throw new Error('onSessionClosed hook failed')
    },
  })

  // 1. 健康会话（peerIndex = 1）：提前乱序 candidate 抛错不影响建连，且 onicecandidate 发送失败也不崩溃。
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:bad-early', mid: '0', senderRole: 'client', sessionId: 'session-ok',
  }) } as MessageEvent<string>)
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=ok\r\n', senderRole: 'client', sessionId: 'session-ok',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(host.sessions.has('session-ok'), true)

  // 运行期收到异常 candidate 不崩溃、不破坏健康会话。
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:bad-late', mid: '0', senderRole: 'client', sessionId: 'session-ok',
  }) } as MessageEvent<string>)
  failSendForSession = 'session-ok'
  assert.doesNotThrow(() => {
    createdPeers[0]?.peer.onicecandidate?.({ candidate: { candidate: 'candidate:local-1', sdpMid: '0' } })
  })
  failSendForSession = null

  // 2. answerOffer 抛错（peerIndex = 2）：隔离清理该会话，保留健康会话。
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=bad\r\n', senderRole: 'client', sessionId: 'session-offer-fail',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(host.sessions.has('session-offer-fail'), false)
  assert.equal(createdPeers[1]?.closed, true)
  assert.equal(host.sessions.has('session-ok'), true)

  // 3. answer 阶段 signaling.send 抛错（peerIndex = 3）：隔离清理该会话。
  failSendForSession = 'session-send-fail'
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=send-fail\r\n', senderRole: 'client', sessionId: 'session-send-fail',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))
  failSendForSession = null
  assert.equal(host.sessions.has('session-send-fail'), false)
  assert.equal(createdPeers[2]?.closed, true)
  assert.equal(host.sessions.has('session-ok'), true)

  // 4. onConnection 异步抛错（peerIndex = 4）：仅隔离关闭受影响会话。
  throwOnConnectionSession = 'session-conn-fail'
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=conn-fail\r\n', senderRole: 'client', sessionId: 'session-conn-fail',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))
  createdPeers[3]?.peer.ondatachannel?.({ channel: makeChannel() })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(host.sessions.has('session-conn-fail'), false)
  assert.equal(createdPeers[3]?.closed, true)
  assert.equal(host.sessions.has('session-ok'), true)

  // 5. signaling 触发 error / close 事件时安全收敛，不抛未捕获异常。
  assert.ok((listeners.get('error')?.size ?? 0) >= 1)
  assert.doesNotThrow(() => emitSocket('error', Object.assign(new Event('error'), { error: new Error('ws reset') })))
  emitSocket('close', new Event('close'))
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(host.sessions.size, 0)
  assert.equal(createdPeers[0]?.closed, true)
  assert.equal(unhandled.length, 0)
  assert.ok(sent.some((item) => item.type === 'answer' && item.sessionId === 'session-ok'))

  await host.close()
})

test('acceptWebRtcHost 在 offer 进行期间到达的 candidate 按顺序排空且不丢失', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })

  const listeners = new Map<string, Set<(event: Event) => void>>()
  const socket = {
    send() {},
    close() {},
    addEventListener(type: string, listener: (event: Event) => void) {
      let bucket = listeners.get(type)
      if (!bucket) { bucket = new Set(); listeners.set(type, bucket) }
      bucket.add(listener)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
  }
  const emitSocket = (type: string, event: Event): void => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
  }

  let releaseRemoteDescription!: () => void
  const remoteDescriptionGate = new Promise<void>((resolve) => { releaseRemoteDescription = resolve })
  const appliedCandidates: string[] = []
  const peer: HostPeerConnectionLike = {
    connectionState: 'connected',
    onicecandidate: null,
    ondatachannel: null,
    createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\no=host\r\n' }),
    setRemoteDescription: async () => { await remoteDescriptionGate },
    setLocalDescription: async () => {},
    addIceCandidate: async (candidate) => {
      appliedCandidates.push(candidate.candidate)
      if (candidate.candidate === 'candidate:in-flight-bad') {
        throw new Error('stale candidate')
      }
      await new Promise((resolve) => setImmediate(resolve))
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    close: () => {},
  }

  const host = await acceptWebRtcHost({
    signalingTicket: ticket(),
    signalingSocketFactory: () => socket,
    peerConnectionFactory: () => peer,
  })

  // 1. offer 之前到达的 candidate。
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:before-offer', mid: '0', senderRole: 'client', sessionId: 's-order',
  }) } as MessageEvent<string>)
  // 2. offer 开始处理，但停在 setRemoteDescription。
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=client\r\n', senderRole: 'client', sessionId: 's-order',
  }) } as MessageEvent<string>)
  // 3. offer 进行期间到达的 candidate（含一个会抛错的候选与一个正常候选）。
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:in-flight-bad', mid: '0', senderRole: 'client', sessionId: 's-order',
  }) } as MessageEvent<string>)
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:in-flight-ok', mid: '0', senderRole: 'client', sessionId: 's-order',
  }) } as MessageEvent<string>)

  assert.deepEqual(appliedCandidates, [])
  releaseRemoteDescription()
  await new Promise((resolve) => setTimeout(resolve, 25))

  // 4. offer 完成后到达的 candidate。
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:after-offer', mid: '0', senderRole: 'client', sessionId: 's-order',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 25))

  assert.deepEqual(appliedCandidates, [
    'candidate:before-offer',
    'candidate:in-flight-bad',
    'candidate:in-flight-ok',
    'candidate:after-offer',
  ])
  assert.equal(unhandled.length, 0)
  await host.close()
})

test('acceptWebRtcHost 在 peer-left 后丢弃残留 candidate，不污染同 sessionId 重建的新会话', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })

  const listeners = new Map<string, Set<(event: Event) => void>>()
  const socket = {
    send() {},
    close() {},
    addEventListener(type: string, listener: (event: Event) => void) {
      let bucket = listeners.get(type)
      if (!bucket) { bucket = new Set(); listeners.set(type, bucket) }
      bucket.add(listener)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
  }
  const emitSocket = (type: string, event: Event): void => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
  }

  const peerRecords: Array<{ candidates: string[]; closed: boolean }> = []
  const host = await acceptWebRtcHost({
    signalingTicket: ticket(),
    signalingSocketFactory: () => socket,
    peerConnectionFactory: () => {
      const record = { candidates: [] as string[], closed: false }
      peerRecords.push(record)
      return {
        connectionState: 'connected',
        onicecandidate: null,
        ondatachannel: null,
        createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\no=host\r\n' }),
        setRemoteDescription: async () => {},
        setLocalDescription: async () => {},
        addIceCandidate: async (candidate) => { record.candidates.push(candidate.candidate) },
        addEventListener: () => {},
        removeEventListener: () => {},
        close: () => { record.closed = true },
      }
    },
  })

  // 1. 建立初始会话。
  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=old\r\n', senderRole: 'client', sessionId: 's-reuse',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(peerRecords.length, 1)

  // 2. peer-left 后立刻到达旧会话残留 candidate，随后同 ID 发起新 offer 与新 candidate。
  emitSocket('message', { data: JSON.stringify({
    type: 'peer-left', peerRole: 'client', sessionId: 's-reuse',
  }) } as MessageEvent<string>)
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:stale-after-left', mid: '0', senderRole: 'client', sessionId: 's-reuse',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 15))

  emitSocket('message', { data: JSON.stringify({
    type: 'offer', sdp: 'v=0\r\no=new\r\n', senderRole: 'client', sessionId: 's-reuse',
  }) } as MessageEvent<string>)
  emitSocket('message', { data: JSON.stringify({
    type: 'candidate', candidate: 'candidate:fresh-for-reused', mid: '0', senderRole: 'client', sessionId: 's-reuse',
  }) } as MessageEvent<string>)
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(peerRecords.length, 2)
  assert.equal(peerRecords[0]?.closed, true)
  assert.deepEqual(peerRecords[1]?.candidates, ['candidate:fresh-for-reused'])
  assert.equal(unhandled.length, 0)
  await host.close()
})
