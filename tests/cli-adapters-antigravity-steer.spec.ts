import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AcpCliDriver } from '../src/host/cli-adapters/acp-cli-driver.js'
import { AntigravityDriver } from '../src/host/cli-adapters/antigravity-driver.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import type { CodingNsAgentEvent } from '../src/shared/contracts/cli-adapter.js'

const ACP_FULL_ACCESS = {
  nativeApprovalMode: 'full-access' as const,
  sandboxMode: 'danger-full-access' as const,
  approvalPolicy: 'never' as const,
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timed out')
}

interface MockAcpPromptRecord {
  readonly id: number | string
  readonly sessionId: string
  readonly prompt: readonly Record<string, unknown>[]
  readonly text: string
}

interface MockAcpInstance {
  readonly index: number
  readonly requests: Array<{ readonly id?: number | string; readonly method: string; readonly params?: Record<string, unknown> }>
  readonly prompts: MockAcpPromptRecord[]
  killed: boolean
  cancelReceivedBeforeKill: boolean
  sendUpdate(update: Record<string, unknown>): void
  resolvePrompt(id: number | string, result: Record<string, unknown>): void
  rejectPrompt(id: number | string, code: number, message: string): void
}

function createMockAcpAntigravity(options: {
  readonly onPrompt?: (instance: MockAcpInstance, prompt: MockAcpPromptRecord) => void
  readonly onCancel?: (instance: MockAcpInstance) => void
} = {}) {
  const instances: MockAcpInstance[] = []
  const sessionId = 'agy-acp-session-1'
  const driver = new AntigravityDriver({
    binaries: ['mock-agy'],
    resolveContextWindow: () => 200_000,
    resolveModelId: () => null,
    resolveEffort: () => null,
    readToolDetail: () => null,
    readRequestSamples: () => null,
    autoUpdater: { check() {}, dispose() {} },
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.4', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      assert.ok(args.includes('acp'), 'expected ACP launch')
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const send = (body: object) => {
        if (!stdout.writableEnded) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...body })}\n`)
      }
      const instance: MockAcpInstance = {
        index: instances.length,
        requests: [],
        prompts: [],
        killed: false,
        cancelReceivedBeforeKill: false,
        sendUpdate(update) {
          send({ method: 'session/update', params: { sessionId, update } })
        },
        resolvePrompt(id, result) {
          send({ id, result })
        },
        rejectPrompt(id, code, message) {
          send({ id, error: { code, message } })
        },
      }
      instances.push(instance)
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        kill() {
          instance.killed = true
          stdout.end()
          stderr.end()
          queueMicrotask(() => child.emit('close', 0))
          return true
        },
        stdin: {
          write(raw: string) {
            for (const line of raw.split(/\r?\n/u)) {
              if (!line.trim()) continue
              const message = JSON.parse(line) as { id?: number | string; method: string; params?: Record<string, unknown> }
              instance.requests.push(message)
              if (message.method === 'session/cancel') {
                if (!instance.killed) instance.cancelReceivedBeforeKill = true
                options.onCancel?.(instance)
                continue
              }
              if (message.id === undefined) continue
              if (message.method === 'initialize') {
                send({ id: message.id, result: { protocolVersion: 1 } })
              } else if (message.method === 'session/new' || message.method === 'session/load') {
                send({ id: message.id, result: { sessionId } })
              } else if (message.method === 'session/prompt') {
                const blocks = (Array.isArray(message.params?.prompt) ? message.params.prompt : []) as Record<string, unknown>[]
                const text = blocks.filter((block) => block.type === 'text').map((block) => String(block.text ?? '')).join('\n')
                const record: MockAcpPromptRecord = {
                  id: message.id,
                  sessionId: String(message.params?.sessionId ?? sessionId),
                  prompt: blocks,
                  text,
                }
                instance.prompts.push(record)
                options.onPrompt?.(instance, record)
              } else {
                send({ id: message.id, result: {} })
              }
            }
            return true
          },
        },
      })
      return child
    }) as never,
  })
  return { driver, instances, sessionId }
}

test('Antigravity ACP live steer during active tool takes over same process, preserves step usage, and deduplicates at step-boundary', async () => {
  const { driver, instances } = createMockAcpAntigravity({
    onPrompt(instance, prompt) {
      if (instance.prompts.length === 1) {
        queueMicrotask(() => {
          instance.sendUpdate({
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            status: 'in_progress',
            name: 'run_command',
            rawInput: { command: 'sleep 5' },
          })
        })
      } else if (instance.prompts.length === 2) {
        // Real agy 1.6.4 immediately settles the superseded prompt with step 1 usage.
        const previous = instance.prompts[0]!
        queueMicrotask(() => {
          instance.resolvePrompt(previous.id, {
            stopReason: 'end_turn',
            usage: { inputTokens: 1200, outputTokens: 200, totalTokens: 1400 },
          })
        })
      }
    },
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    assert.ok((driver.descriptor.capabilities as readonly string[]).includes('steer'))
    const step1Promise = (async () => {
      const events: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: 'antigravity',
        sessionId: 'agy-live-steer',
        permission: ACP_FULL_ACCESS,
        splitToolSteps: true,
        messages: [{ id: 'u1', role: 'user', content: '先跑工具再做第二步', source: { kind: 'user', rpcId: 'r1' } }],
        prompt: '先跑工具再做第二步',
      })) {
        events.push(event)
        if (event.type === 'step-boundary') break
      }
      return events
    })()

    await waitFor(() => instances.length === 1 && instances[0]!.prompts.length === 1)
    await waitFor(() => registry.canDeliverLiveSteer('agy-live-steer'))

    const delivered = await registry.deliverLiveSteer('agy-live-steer', 'u2', async () => ({
      prompt: '立刻转向只回复 STEER_LIVE_OK',
    }))
    assert.equal(delivered, true)
    assert.equal(instances.length, 1, 'live steer must reuse the running ACP process')
    assert.equal(instances[0]!.prompts.length, 2)
    assert.equal(instances[0]!.prompts[1]!.text, '立刻转向只回复 STEER_LIVE_OK')

    // Complete tool 1 and produce the steered reply on prompt 2.
    instances[0]!.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      name: 'run_command',
      rawOutput: 'ok',
    })
    const step1 = await step1Promise
    assert.equal(step1.at(-1)?.type, 'step-boundary')
    assert.ok(step1.some((event) => event.type === 'usage' && event.inputTokens === 1200 && event.outputTokens === 200))

    const step2Events: CodingNsAgentEvent[] = []
    const step2Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'antigravity',
        sessionId: 'agy-live-steer',
        permission: ACP_FULL_ACCESS,
        splitToolSteps: true,
        messages: [
          { id: 'u1', role: 'user', content: '先跑工具再做第二步', source: { kind: 'user', rpcId: 'r1' } },
          { id: 'u2', role: 'user', content: '立刻转向只回复 STEER_LIVE_OK', source: { kind: 'user', rpcId: 'r2' } },
        ],
        prompt: '立刻转向只回复 STEER_LIVE_OK',
      })) {
        step2Events.push(event)
      }
    })()

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(instances[0]!.prompts.length, 2, 'step-boundary must deduplicate live steer and not send a 3rd prompt')
    instances[0]!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEER_LIVE_OK' } })
    instances[0]!.resolvePrompt(instances[0]!.prompts[1]!.id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 300, cachedReadTokens: 1000, outputTokens: 50, totalTokens: 1350 },
    })
    await step2Promise

    assert.equal(instances.length, 1)
    assert.ok(step2Events.some((event) => event.type === 'text-delta' && event.text === 'STEER_LIVE_OK'))
    assert.ok(step2Events.some((event) => event.type === 'usage' && event.outputTokens === 50 && event.cacheReadTokens === 1000))
    assert.equal(step2Events.at(-1)?.type, 'finish')
  } finally {
    await registry.dispose()
  }
})

test('Antigravity ACP step-boundary steer reuses live process and forwards image + file attachments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-steer-attach-'))
  const imagePath = join(dir, 'diagram.png')
  const docPath = join(dir, 'notes.txt')
  writeFileSync(imagePath, Buffer.from('89504e470d0a1a0a', 'hex'))
  writeFileSync(docPath, 'spec notes')

  const { driver, instances } = createMockAcpAntigravity({
    onPrompt(instance, prompt) {
      if (instance.prompts.length === 1) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'read_file' })
          instance.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', name: 'read_file', rawOutput: 'done' })
        })
      } else if (instance.prompts.length === 2) {
        const previous = instance.prompts[0]!
        queueMicrotask(() => {
          instance.resolvePrompt(previous.id, { stopReason: 'end_turn' })
          instance.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `STEERED:${prompt.text}` } })
          instance.resolvePrompt(prompt.id, { stopReason: 'end_turn' })
        })
      }
    },
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-step-steer',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      messages: [{ id: 'm1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'r1' } }],
      prompt: '原任务',
    })) {
      if (event.type === 'step-boundary') break
    }
    assert.equal(instances.length, 1)

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-step-steer',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      attachments: [
        { kind: 'image', path: imagePath, mimeType: 'image/png', name: 'diagram.png' },
        { kind: 'file', path: docPath, mimeType: 'text/plain', name: 'notes.txt' },
      ],
      messages: [
        { id: 'm1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'r1' } },
        { id: 'm2', role: 'user', content: '改看附件', source: { kind: 'user', rpcId: 'r2' } },
      ],
      prompt: '改看附件',
    })) {
      step2.push(event)
    }

    assert.equal(instances.length, 1, 'step-boundary steer must reuse the active ACP process')
    assert.equal(instances[0]!.prompts.length, 2)
    const steerBlocks = instances[0]!.prompts[1]!.prompt
    assert.ok(steerBlocks.some((block) => block.type === 'image' && block.mimeType === 'image/png'), 'image attachment must be inlined')
    assert.match(instances[0]!.prompts[1]!.text, /notes\.txt/u, 'non-image file attachment must keep @path reference')
    assert.ok(step2.some((event) => event.type === 'text-delta' && event.text.startsWith('STEERED:')))
    assert.equal(step2.at(-1)?.type, 'finish')
  } finally {
    await registry.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Antigravity ACP supports consecutive steers on the same live process', async () => {
  const { driver, instances } = createMockAcpAntigravity({
    onPrompt(instance, prompt) {
      if (instance.prompts.length === 1) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'run_command' })
        })
      } else {
        const previous = instance.prompts[instance.prompts.length - 2]!
        queueMicrotask(() => {
          instance.resolvePrompt(previous.id, { stopReason: 'end_turn' })
        })
      }
      if (instance.prompts.length === 3) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', name: 'run_command', rawOutput: 'ok' })
          instance.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FINAL:${prompt.text}` } })
          instance.resolvePrompt(prompt.id, { stopReason: 'end_turn' })
        })
      }
    },
  })
  try {
    const events: CodingNsAgentEvent[] = []
    const turnPromise = (async () => {
      for await (const event of driver.executeTurn({
        sessionId: 'agy-multi-steer',
        permission: ACP_FULL_ACCESS,
        messages: [],
        prompt: 'initial',
      })) {
        events.push(event)
      }
    })()

    await waitFor(() => instances.length === 1 && instances[0]!.prompts.length === 1)
    await driver.steer('agy-multi-steer', 'steer-1')
    await driver.steer('agy-multi-steer', 'steer-2')
    await turnPromise

    assert.equal(instances.length, 1)
    assert.deepEqual(instances[0]!.prompts.map((item) => item.text), ['initial', 'steer-1', 'steer-2'])
    assert.ok(events.some((event) => event.type === 'text-delta' && event.text === 'FINAL:steer-2'))
    assert.equal(events.at(-1)?.type, 'finish')
  } finally {
    driver.dispose()
  }
})

test('Antigravity ACP idle-race steer rejects with CODINGNS_CLI_NO_ACTIVE_TURN and Registry falls back to fresh resumed turn', async () => {
  const { driver, instances, sessionId } = createMockAcpAntigravity({
    onPrompt(instance, prompt) {
      if (instance.index === 0) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'run_command' })
          instance.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', name: 'run_command', rawOutput: 'ok' })
        })
      } else {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FRESH:${prompt.text}` } })
          instance.resolvePrompt(prompt.id, { stopReason: 'end_turn' })
        })
      }
    },
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-idle-race',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      messages: [{ id: 'm1', role: 'user', content: '第一轮', source: { kind: 'user' } }],
      prompt: '第一轮',
    })) {
      if (event.type === 'step-boundary') break
    }

    // Turn 1 settles naturally before step 2 steer runs.
    instances[0]!.resolvePrompt(instances[0]!.prompts[0]!.id, { stopReason: 'end_turn' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    await assert.rejects(
      driver.steer('agy-idle-race', '迟到的插话'),
      (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CODINGNS_CLI_NO_ACTIVE_TURN',
    )

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-idle-race',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      messages: [
        { id: 'm1', role: 'user', content: '第一轮', source: { kind: 'user' } },
        { id: 'm2', role: 'user', content: '降级新回合插话', source: { kind: 'user' } },
      ],
      prompt: '降级新回合插话',
    })) {
      step2.push(event)
    }

    assert.equal(instances.length, 2, 'idle race must cleanly launch a resumed ACP process')
    assert.ok(instances[1]!.requests.some((request) => request.method === 'session/load' && request.params?.sessionId === sessionId))
    assert.ok(step2.some((event) => event.type === 'text-delta' && event.text === 'FRESH:降级新回合插话'))
  } finally {
    await registry.dispose()
  }
})

test('Antigravity ACP rolls back and falls back to cancel+restart when an older server rejects concurrent session/prompt', async () => {
  const { driver, instances, sessionId } = createMockAcpAntigravity({
    onPrompt(instance, prompt) {
      if (instance.index === 0 && instance.prompts.length === 1) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'run_command' })
          instance.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', name: 'run_command', rawOutput: 'ok' })
        })
      } else if (instance.index === 0 && instance.prompts.length === 2) {
        queueMicrotask(() => {
          instance.rejectPrompt(prompt.id, -32600, 'prompt already in progress')
        })
      } else if (instance.index === 1) {
        queueMicrotask(() => {
          instance.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `RESTARTED:${prompt.text}` } })
          instance.resolvePrompt(prompt.id, { stopReason: 'end_turn' })
        })
      }
    },
    onCancel(instance) {
      const first = instance.prompts[0]
      if (first !== undefined) {
        setTimeout(() => instance.resolvePrompt(first.id, { stopReason: 'cancelled' }), 15)
      }
    },
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-reject-fallback',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      messages: [{ id: 'm1', role: 'user', content: '旧任务', source: { kind: 'user' } }],
      prompt: '旧任务',
    })) {
      if (event.type === 'step-boundary') break
    }

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-reject-fallback',
      permission: ACP_FULL_ACCESS,
      splitToolSteps: true,
      messages: [
        { id: 'm1', role: 'user', content: '旧任务', source: { kind: 'user' } },
        { id: 'm2', role: 'user', content: '新任务', source: { kind: 'user' } },
      ],
      prompt: '新任务',
    })) {
      step2.push(event)
    }

    assert.equal(instances.length, 2)
    assert.equal(instances[0]!.cancelReceivedBeforeKill, true, 'session/cancel must be delivered before killing the old ACP process')
    assert.equal(instances[0]!.killed, true)
    assert.ok(instances[1]!.requests.some((request) => request.method === 'session/load' && request.params?.sessionId === sessionId))
    assert.ok(step2.some((event) => event.type === 'text-delta' && event.text === 'RESTARTED:新任务'))
  } finally {
    await registry.dispose()
  }
})

test('Antigravity ACP early iterator close awaits session/cancel settlement before terminating process', async () => {
  let cancelSettledBeforeKill = false
  const { driver, instances } = createMockAcpAntigravity({
    onPrompt(instance) {
      queueMicrotask(() => {
        instance.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', name: 'run_command' })
      })
    },
    onCancel(instance) {
      const prompt = instance.prompts[0]!
      setTimeout(() => {
        cancelSettledBeforeKill = !instance.killed
        instance.resolvePrompt(prompt.id, { stopReason: 'cancelled' })
      }, 25)
    },
  })
  try {
    const iterator = driver.executeTurn({
      sessionId: 'agy-cancel-grace',
      permission: ACP_FULL_ACCESS,
      messages: [],
      prompt: 'long tool',
    })[Symbol.asyncIterator]()
    // Advance until tool-event running arrives
    while (true) {
      const next = await iterator.next()
      assert.equal(next.done, false)
      if (next.value.type === 'tool-event') break
    }
    await iterator.return?.()
    assert.equal(instances.length, 1)
    assert.equal(instances[0]!.cancelReceivedBeforeKill, true)
    assert.equal(cancelSettledBeforeKill, true, 'closeSessionOnTurnEnd must wait for session/cancel to settle before killing process')
    assert.equal(instances[0]!.killed, true)
  } finally {
    driver.dispose()
  }
})

test('Antigravity stream-json fallback rejects live steer cleanly and restarts with --conversation at step-boundary', async () => {
  const spawnedArgs: string[][] = []
  const prompts: string[] = []
  const driver = new AntigravityDriver({
    binaries: ['mock-agy'],
    resolveContextWindow: () => undefined,
    resolveModelId: () => null,
    readToolDetail: () => null,
    autoUpdater: { check() {}, dispose() {} },
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.4', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      spawnedArgs.push([...args])
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      return Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        kill() { stdout.end(); stderr.end(); return true },
        stdin: {
          end(value: string) {
            const text = JSON.parse(value).message.content as string
            prompts.push(text)
            queueMicrotask(() => {
              if (prompts.length === 1) {
                stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'sj-conv-1', step_type: 'tool', step_index: 1, state: 'RUNNING', tool_name: 'run_command', tool_info: { arguments: { command: 'ls' } } } })}\n`)
                stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'sj-conv-1', step_type: 'tool', step_index: 1, state: 'DONE', tool_name: 'run_command', tool_info: { output: 'ok' } } })}\n`)
              } else {
                stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: 'sj-conv-1', status: 'SUCCESS', response: `SJ_STEER:${text}` } })}\n`)
                stdout.end()
                stderr.end()
              }
            })
          },
        },
      })
    }) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-stream-json-steer',
      permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
      splitToolSteps: true,
      messages: [{ id: 's1', role: 'user', content: '初始任务', source: { kind: 'user' } }],
      prompt: '初始任务',
    })) {
      if (event.type === 'step-boundary') break
    }

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'antigravity',
      sessionId: 'agy-stream-json-steer',
      permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
      splitToolSteps: true,
      messages: [
        { id: 's1', role: 'user', content: '初始任务', source: { kind: 'user' } },
        { id: 's2', role: 'user', content: '流式模式插话', source: { kind: 'user' } },
      ],
      prompt: '流式模式插话',
    })) {
      step2.push(event)
    }

    assert.deepEqual(prompts, ['初始任务', '流式模式插话'])
    assert.ok(spawnedArgs[1]?.includes('--conversation') && spawnedArgs[1]?.includes('sj-conv-1'))
    assert.ok(step2.some((event) => event.type === 'text-delta' && event.text === 'SJ_STEER:流式模式插话'))
  } finally {
    await registry.dispose()
  }
})

test('Default AcpCliDriver does not expose CodingNsCliDriver.steer to avoid enabling steer on unsupported ACP adapters', () => {
  const genericAcp = new AcpCliDriver({
    id: 'generic-acp',
    name: 'Generic ACP',
    args: ['acp'],
    capabilities: ['stream', 'resume', 'interrupt'],
  })
  assert.equal('steer' in genericAcp, false)
})
