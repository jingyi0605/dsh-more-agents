import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { createSessionTitleOptimizationAdapter } from '../src/dsh-capabilities/host/session-title-adapter.js'
import { createSessionTitleOptimizationFeature } from '../src/host/features/session-title-optimization.js'
import { createDshVirtualProviderRegistration } from '../src/host/cli-adapters/dsh-virtual-providers.js'
import { WorkspaceSessionEnhancementPanel } from '../src/client/features/workspace-session-enhancement-panel.js'
import { CodingNsSettingsSchema } from '../src/host/settings.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../src/shared/contracts/config.js'
import {
  condenseOversizedSessionTitleInput,
  condenseOversizedSessionTitleMessages,
  DSH_SESSION_TITLE_MAX_INPUT_BYTES,
  fallbackOptimizedSessionTitle,
  formatSessionTitlePromptFrame,
  isCompleteSessionTitle,
  isOversizedSessionTitleInput,
  normalizeGeneratedSessionTitle,
  SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES,
  SESSION_TITLE_EXCERPT_HINT,
  SESSION_TITLE_SYSTEM_PROMPT,
} from '../src/shared/session-title.js'
import { buildDelegationInstruction } from '../src/shared/delegation-instruction.js'
import { FeatureResourceScopeImpl } from '../src/features/index.js'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import { createCodingNsSettingsBridge } from '../src/client/settings-bridge.js'
import { createCodingNsRpcHandler, createCodingNsSettingsRpcHandler } from '../src/host/rpc.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'
import { parseDelegationTimelineCard } from '../src/client/delegate-ui-dom.js'
import type { CodingNsSettingsOperation } from '../src/dsh-capabilities/settings-store.js'
import type { CodingNsCliSessionRecord } from '../src/shared/contracts/cli-adapter.js'

type Reply = string | Error | ((options: any) => AsyncIterable<any>)

/** 模拟原生流中间件的递归调用、持久标题投影和模型终态，不访问运行中的宿主。 */
function fixture(replies: Reply[] = ['排查 PeerHost 远程会话访问问题'], extra: Record<string, unknown> = {}, defaultSelection?: unknown) {
  let listener: any
  let removals = 0
  const calls: any[] = [], logs: any[] = []
  let title: any = { eventSeq: 2, title: '通过 Peerhost访问远程工作区会', messageSeqs: [1], source: { kind: 'fallback' } }
  const session = { append(type: string, data: any) {
    logs.push({ type, data })
    if (type === 'session/title') title = { ...data, eventSeq: title.eventSeq + 1 }
  } }
  const llm = {
    listProviders: () => [], listModels: async () => [],
    resolveModelInfo: undefined as undefined | ((provider: string, model: string, signal?: AbortSignal) => Promise<{ reasoning?: { efforts: readonly { id: string }[] } }>),
    stream(options: any): AsyncIterable<any> {
      const next = async function* () {
        calls.push(options)
        const reply = replies.shift() ?? '修复工作区会话标题显示'
        if (reply instanceof Error) throw reply
        if (typeof reply === 'function') { yield* reply(options); return }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      return listener ? listener(options, next) : next()
    },
  }
  const ctx = {
    llm, sessions: { get: () => session }, sessionTitle: { get: () => title },
    get(name: string) { return name === 'agentDefaultModel' ? { currentSelection: () => defaultSelection } : undefined },
    on(_name: string, callback: any) { listener = callback; return () => { listener = undefined; removals++ } },
  }
  const adapter = createSessionTitleOptimizationAdapter(ctx, '0.3.0-rc.1')!
  const controller = new AbortController()
  const prompt = '通过 Peerhost访问远程工作区会话时，需要定位标题显示异常并验证修复结果。'
  const request = Object.freeze({
    provider: 'configured-provider', model: 'configured-model', purpose: 'session-title', sessionId: 'session-1',
    system: '原生标题提示词', maxTokens: 64, signal: controller.signal,
    messages: Object.freeze([{ role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: prompt }])}` }] }]),
    ...extra,
  })
  return { adapter, ctx, request, controller, calls, logs, prompt, removals: () => removals,
    read: () => title,
    revise: (title: string, kind: string, messageSeqs: number[]) => session.append('session/title', { title, messageSeqs, source: { kind } }),
    rename: () => { session.append('session/title', { title: '我的手动标题', messageSeqs: [], source: { kind: 'user' } }) } }
}

async function output(stream: AsyncIterable<any>): Promise<string> {
  let text = ''
  for await (const chunk of stream) if (chunk.type === 'text-delta') text += chunk.text
  return text
}

const englishTarget = ['Allowed external Agents:', '- codex (Codex, model: adapter default, capabilities: stream)']
const chineseNotice = '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。'

test('flattened delegation fallback titles show the task even when the targets were truncated', () => {
  const store = new CodingNsCliSessionStore()
  for (const [index, prefix] of ['[CodingNS delegation instructions] Task:', '[CodingNS 委派指令] 任务：'].entries()) {
    const title = `${prefix} 问codex这是什么图片...`
    const id = `truncated-${index}`
    store.upsert(id, { adapterId: 'codex', title })
    assert.equal(store.get(id)?.title, '问codex这是什么图片...')
    assert.equal(parseDelegationTimelineCard(title), undefined)
  }
})

test('truncated delegation titles suppress partial protocol lines and bare markers', () => {
  const store = new CodingNsCliSessionStore()
  const english = '[CodingNS delegation instructions]'
  const chinese = '[CodingNS 委派指令]'
  const cases = [
    [`${english} Task: Inspect image Allowed ext…`, 'Inspect image'],
    [`${english} Task: Inspect image Attachments fro…`, 'Inspect image'],
    [`${chinese} 任务：检查图片\n允许使用的外…`, '检查图片'],
    [`${english} Task: Inspect image Allowed external Ag...`, 'Inspect image'],
    [`${chinese} 任务：检查图片 允许使用的外部 Ag…`, '检查图片'],
    [`${english}\nTask: Inspect image\nAttachments from this...`, 'Inspect image'],
    [`${chinese} 任务：检查图片 这条消息的附件...`, '检查图片'],
    [english, ''],
    [chinese, ''],
    [`${english} Task: Review Allowed external file access`, 'Review Allowed external file access'],
    [`${english} Task: Review Attachments from disk`, 'Review Attachments from disk'],
  ] as const
  for (const [index, [input, expected]] of cases.entries()) {
    assert.equal(fallbackOptimizedSessionTitle(input), expected, input)
    assert.equal(store.upsert(`protocol-${index}`, { adapterId: 'codex', title: input }).title, expected || undefined, input)
    assert.equal(parseDelegationTimelineCard(input), undefined, input)
  }
})

for (const { locale, task, lines } of [
  { locale: 'English', task: 'Describe this image', lines: [
    '[CodingNS delegation instructions]', 'Task: Describe this image',
    'Attachments from this message are automatically forwarded with the first task message to each authorized child session.',
    ...englishTarget,
  ] },
  { locale: 'Chinese', task: '检查这张截图', lines: [
    '[CodingNS 委派指令]', '任务：检查这张截图', chineseNotice,
    '允许使用的外部 Agent：', '- codex（Codex，模型：适配器默认，能力：stream）',
  ] },
  { locale: 'mixed-language', task: '问codex这是什么图片', lines: [
    '[CodingNS delegation instructions]', 'Task: 问codex这是什么图片', chineseNotice, ...englishTarget,
  ] },
]) {
  test(`fallback and cliSessions titles use the task from persisted ${locale} instructions`, async () => {
    const instruction = lines.join('\n')
    assert.equal(fallbackOptimizedSessionTitle(instruction), task)

    const timestamp = '2026-12-01T00:00:00Z'
    let persisted: readonly CodingNsCliSessionRecord[] = []
    const sessionStore = new CodingNsCliSessionStore({ persistence: { async write(records) { persisted = records } } })
    sessionStore.sync([{
      dshSessionId: 'old-session', adapterId: 'codex', status: 'idle', createdAt: timestamp, updatedAt: timestamp, title: instruction,
    }])
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id: 'codex', name: 'Codex' },
      async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
      async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
      async *executeTurn(input) {
        assert.equal(input.prompt, instruction)
        yield { type: 'finish', reason: 'stop' }
      },
    }], undefined, { sessionStore })
    try {
      assert.equal((await registry.listSessions()).find(record => record.dshSessionId === 'old-session')?.title, task)
      const events = await Array.fromAsync(registry.execute({
        adapterId: 'codex', sessionId: 'new-session', prompt: instruction,
        messages: [{ role: 'user', content: [{ type: 'text', text: instruction }] }],
      }))
      assert.equal(events.at(-1)?.type, 'finish')
      await sessionStore.flush()
      assert.deepEqual(persisted.map(record => [record.dshSessionId, record.title]).sort(), [['new-session', task], ['old-session', task]])
    } finally {
      await registry.dispose()
    }
  })
}

test('首轮自动标题保留宿主的输出预算，转到原生模型后仍能生成标题', async () => {
  for (const provider of ['native-provider', 'codingns-cli-codex']) {
    const f = fixture([async function* (options) {
      if (options.maxTokens < 372) {
        yield { type: 'finish', reason: { kind: 'length' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: '排查首轮会话标题生成失败' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }], { provider, maxTokens: 4096 }, { provider: 'native-provider', model: 'native-model', reasoningEffort: 'low' })
    try {
      f.adapter.setEnabled(true)
      assert.equal(await output(f.ctx.llm.stream(f.request)), '排查首轮会话标题生成失败')
      assert.equal(f.calls[0].provider, 'native-provider')
      assert.equal(f.calls[0].maxTokens, 4096)
      assert.equal(f.logs[0].data.maxTokens, 4096)
    } finally {
      f.adapter.dispose()
    }
  }
})

test('旧设置缺省关闭，schema 支持开启并拒绝非布尔值', () => {
  assert.equal(DEFAULT_CODINGNS_SETTINGS.workspaceSessionEnhancement.optimizeSessionTitles, false)
  assert.equal(CodingNsSettingsSchema({ workspaceSessionEnhancement: {} } as never).workspaceSessionEnhancement.optimizeSessionTitles, false)
  assert.equal(CodingNsSettingsSchema({ workspaceSessionEnhancement: { optimizeSessionTitles: true } } as never).workspaceSessionEnhancement.optimizeSessionTitles, true)
  assert.throws(() => CodingNsSettingsSchema({ workspaceSessionEnhancement: { optimizeSessionTitles: 'true' } } as never))
})

test('客户端经真实设置 RPC 保存标题开关并驱动 Host，未知字段和只读写入仍拒绝', async (t) => {
  const f = fixture(['原生标题', '优化工作区会话标题', '恢复原生标题'])
  f.adapter.dispose()
  const resources = new FeatureResourceScopeImpl()
  t.after(() => resources.dispose())
  let settings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  settings.modules.workspaceSessionEnhancement = true
  let revision = 1
  const listeners = new Set<(value: typeof settings) => void>()
  const writes: { namespace: string; ops: readonly CodingNsSettingsOperation[] }[] = []
  const provider = {
    writable: true,
    describe: () => [{ ns: '@jingyi0605/codingns4dsh', revision, value: settings }],
    get: () => settings,
    mutate: async (namespace: string, ops: readonly CodingNsSettingsOperation[], expectedRevision?: number) => {
      if (expectedRevision !== undefined) assert.equal(expectedRevision, revision)
      const next = structuredClone(settings)
      for (const operation of ops) {
        const [group, field] = operation.path
        assert.equal(operation.path.length, 2)
        const target = (next as any)[group!]
        if (operation.op === 'unset') delete target[field!]
        else target[field!] = operation.value
      }
      // 使用真实 schema 模拟原生持久设置写入；不是绕过 RPC 白名单直接改内存。
      settings = CodingNsSettingsSchema(next)
      writes.push({ namespace, ops })
      revision++
      for (const listener of listeners) listener(settings)
    },
  }
  const settingsHandler = createCodingNsSettingsRpcHandler(provider as never)
  const table = new CodingNsRpcTable()
  table.register('settings', settingsHandler)
  const rpcHandler = createCodingNsRpcHandler(table)
  const bridge = createCodingNsSettingsBridge(undefined, {
    call: async (_channel, endpoint, payload) => rpcHandler(endpoint, payload, f.controller.signal),
  } as never)
  t.after(() => bridge.dispose())
  const feature = createSessionTitleOptimizationFeature()
  await feature.start({ descriptor: feature.descriptor, resources, services: {
    dshContext: f.ctx as never, dshVersion: '0.3.0-rc.1', rpc: table,
    settings: { get: () => settings, watch: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } } as never,
  } })
  await bridge.load()
  assert.equal(await output(f.ctx.llm.stream(f.request)), '原生标题')
  for (const [enabled, title] of [[true, '优化工作区会话标题'], [false, '恢复原生标题']] as const) {
    const ops = [{ op: 'set', path: ['workspaceSessionEnhancement', 'optimizeSessionTitles'], value: enabled }] as const
    assert.equal(await bridge.mutate(ops, revision), true)
    assert.deepEqual(writes.at(-1), { namespace: '@jingyi0605/codingns4dsh', ops })
    assert.equal(bridge.getSnapshot().value?.workspaceSessionEnhancement.optimizeSessionTitles, enabled)
    assert.equal(await output(f.ctx.llm.stream(f.request)), title)
    assert.equal(f.calls.at(-1).system.includes('12～24'), enabled)
  }
  for (const path of [['workspaceSessionEnhancement', 'unknownField'], ['workspaceSessionEnhancement', 'optimizeSessionTitles', 'nested']]) {
    await assert.rejects(settingsHandler('set', { ops: [{ op: 'set', path, value: true }] }), { code: 'CODINGNS_SETTINGS_FIELD_FORBIDDEN' })
  }
  provider.writable = false
  await assert.rejects(settingsHandler('set', { ops: [{ op: 'set', path: ['workspaceSessionEnhancement', 'optimizeSessionTitles'], value: true }] }), { code: 'CODINGNS_SETTINGS_READ_ONLY' })
  assert.equal(writes.length, 2, '被拒绝的字段和只读请求不得进入持久设置写入')
})

test('标题长度同时考虑中文、英文词数、中英混排、版本和 Unicode 字节', () => {
  assert.equal(isCompleteSessionTitle('发布 0.2.1-beta.7 并同步版本'), true)
  assert.equal(isCompleteSessionTitle('排查 PeerHost 远程会话访问问题'), true)
  assert.equal(isCompleteSessionTitle('中文'.repeat(13)), false)
  assert.equal(isCompleteSessionTitle('😀'.repeat(21)), false)
  assert.equal(isCompleteSessionTitle('a '.repeat(11).trim()), false)
  for (const title of ['只输出标题\n另外补充解释', '标题显示异常，', '半截标题…', '\u200B', '\u200B\uFEFF', '\u001b[31m\u001b[0m']) {
    assert.equal(isCompleteSessionTitle(title), false, JSON.stringify(title))
  }
  assert.equal(normalizeGeneratedSessionTitle('\u200B\uFEFF'), '')
  assert.equal(normalizeGeneratedSessionTitle('\u001b[31m修复标题\u001b[0m'), '修复标题')
})

test('模型失败的兜底优先保留完整短语，长文字显式省略并保持字节预算', () => {
  const title = fallbackOptimizedSessionTitle('排查局域网访问问题，随后请分析全部工作区会话及其复杂的模型路由和权限设置。')
  assert.equal(title, '排查局域网访问问题')
  const long = fallbackOptimizedSessionTitle('通过 Peerhost访问远程工作区会话时需要定位标题显示异常并验证修复结果')
  assert.match(long, /…$/u)
  assert.ok(Buffer.byteLength(long) <= 80)
  assert.ok(long.length > '通过 Peerhost访问远程工作区会'.length)
  assert.equal(fallbackOptimizedSessionTitle('发布 0.2.1-beta.7'), '发布 0.2.1-beta.7')
})

const pathPrompt = String.raw`"C:\课程资料\强化课程\强化\强化上\搜索\深搜进阶2（剪枝）\剪枝20261021.pptx"，这个ppt的p6是一个全排列题目的dfs搜索树，但是没有题目只有搜索树看不清楚，你把全排列题目简化后放上去`

test('路径开头的兜底优先保留任务描述，盘符和 URL 冒号不是断句', () => {
  assert.equal(fallbackOptimizedSessionTitle(pathPrompt), '这个ppt的p6是一个全排列题目的dfs搜索树')
  for (const path of [String.raw`C:\课程\搜索\剪枝20261021.pptx`, String.raw`"C:\My Courses\搜索\剪枝20261021.pptx"`]) {
    assert.equal(fallbackOptimizedSessionTitle(`${path}，补充全排列题目`), '补充全排列题目')
    assert.equal(fallbackOptimizedSessionTitle(path), '剪枝20261021.pptx')
  }
  const embedded = fallbackOptimizedSessionTitle(String.raw`检查 C:\项目\一个非常长的目录名称\另一个非常长的目录名称\配置文件.json 的内容`)
  assert.match(embedded, /…$/u)
  assert.notEqual(embedded, '检查 C')
  assert.ok(Buffer.byteLength(embedded) <= 80)
  const url = fallbackOptimizedSessionTitle(`https://example.com/${'long-path/'.repeat(12)} 检查访问问题`)
  assert.match(url, /^https:\/\/.+…$/u)
})

test('CLI 标题请求使用配置的 DSH 原生默认模型，重概括与日志沿用该路由', async (t) => {
  const f = fixture(['过长标题'.repeat(30), '为全排列搜索树补充题目'], {
    provider: 'codingns-cli-claude-code', model: 'claude-opus-5.5', reasoningEffort: 'max',
  }, { provider: 'native-provider', model: 'native-model', reasoningEffort: 'off' })
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '为全排列搜索树补充题目')
  assert.equal(f.calls.length, 2)
  for (const call of f.calls) {
    assert.equal(call.provider, 'native-provider')
    assert.equal(call.model, 'native-model')
    assert.equal(call.reasoningEffort, 'off')
    assert.equal(call.sessionId, f.request.sessionId)
    assert.equal(call.purpose, 'session-title')
  }
  assert.equal(f.calls[1].messages, f.request.messages, '重试必须保留单条 dsh-session-title-llm 用户消息以满足 V4 日志校验')
  assert.match(f.calls[1].system, /重新概括完整主题/u)
  assert.equal(f.logs.length, 2)
  assert.ok(f.logs.every((log) => log.data.route.provider === 'native-provider' && log.data.route.model === 'native-model'))
  assert.ok(f.logs.every((log) => Array.isArray(log.data.messages) && log.data.messages.length === 1))
  assert.equal(f.request.provider, 'codingns-cli-claude-code', '保留原生冻结请求')
})

test('CLI 标题改道后采用原生模型最低思考档位，避免短输出预算被思考耗尽', async (t) => {
  const f = fixture([async function* (options) {
    if (options.reasoningEffort !== 'off') {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
      return
    }
    yield { type: 'text-delta', text: '为全排列搜索树补充题目' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }], { provider: 'codingns-cli-codex', model: 'cli-model', reasoningEffort: 'max' }, {
    provider: 'native', model: 'chat', reasoningEffort: 'high',
  })
  t.after(() => f.adapter.dispose())
  f.ctx.llm.resolveModelInfo = async (provider, model, signal) => {
    assert.equal(provider, 'native')
    assert.equal(model, 'chat')
    assert.ok(signal instanceof AbortSignal)
    return { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
  }
  f.adapter.setEnabled(true)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '为全排列搜索树补充题目')
  assert.equal(f.logs[0].data.reasoningEffort, 'off')
})

test('CLI 标题缺少原生默认模型时明确失败，路径兜底不伪造模型成功', async (t) => {
  for (const selection of [undefined, {}, { provider: 'native', model: '' }, { provider: 'codingns-cli-codex', model: 'gpt-6' }]) {
    const f = fixture([], {
      provider: 'codingns-cli-claude-code', model: 'claude-opus-5.5',
      messages: [{ role: 'user', content: [{ type: 'text', text: `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: pathPrompt }])}` }] }],
    }, selection)
    t.after(() => f.adapter.dispose())
    f.adapter.setEnabled(true)
    await assert.rejects(output(f.ctx.llm.stream(f.request)), { code: 'CODINGNS_SESSION_TITLE_NATIVE_MODEL_REQUIRED' })
    assert.equal(f.calls.length, 0, '不能调用虚拟 Provider 或随意选择目录中的模型')
    assert.equal(f.read().title, '这个ppt的p6是一个全排列题目的dfs搜索树')
    assert.equal(f.read().source.kind, 'fallback')
  }
})

test('CLI 改道查询模型能力时保留失败与取消，不启动后续生成', async (t) => {
  for (const cancel of [false, true]) {
    const f = fixture([], { provider: 'codingns-cli-codex', model: 'cli-model' }, { provider: 'native', model: 'chat' })
    t.after(() => f.adapter.dispose())
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    let resolveInfo!: (info: {}) => void
    f.ctx.llm.resolveModelInfo = async () => {
      started()
      if (!cancel) throw Object.assign(new Error('model lookup failed'), { code: 'MODEL_LOOKUP_FAILED' })
      return new Promise((resolve) => { resolveInfo = resolve })
    }
    f.adapter.setEnabled(true)
    const pending = output(f.ctx.llm.stream(f.request))
    const rejected = assert.rejects(pending, cancel ? /cancelled lookup/u : { code: 'MODEL_LOOKUP_FAILED' })
    await ready
    if (cancel) {
      f.controller.abort(new Error('cancelled lookup'))
      resolveInfo({})
    }
    await rejected
    assert.equal(f.calls.length, 0)
    assert.equal(f.logs.some((log) => log.type === 'session/title-llm-request'), false)
    if (cancel) assert.equal(f.logs.length, 0, '取消能力查询不能补写兜底')
  }
})

test('CLI 标题路由仍保留原生认证失败、人工命名保护与取消', async (t) => {
  for (const cancel of [false, true]) {
    let started!: () => void
    let fail!: (error: Error) => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const f = fixture([async function* (options) {
      started()
      await new Promise<void>((_resolve, reject) => {
        fail = reject
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    }], { provider: 'codingns-cli-claude-code', model: 'cli-model', reasoningEffort: 'max' }, { provider: 'native', model: 'chat' })
    t.after(() => f.adapter.dispose())
    f.adapter.setEnabled(true)
    const pending = output(f.ctx.llm.stream(f.request))
    await ready
    assert.equal(f.calls[0].reasoningEffort, undefined, '不能把 CLI 思考强度传给原生模型')
    if (cancel) f.controller.abort(new Error('native cancelled'))
    else {
      f.rename()
      fail(Object.assign(new Error('credential rejected'), { code: 'INVALID_CREDENTIAL' }))
    }
    await assert.rejects(pending, cancel ? /native cancelled/u : { code: 'INVALID_CREDENTIAL' })
    assert.equal(f.calls.length, 1)
    assert.equal(f.read().title, cancel ? '通过 Peerhost访问远程工作区会' : '我的手动标题')
  }
})

test('开关关闭时原请求及结果原样透传，开启后使用原模型并记录实际请求', async (t) => {
  const f = fixture(['原生标题', '“发布 0.2.1-beta.7 并同步版本”'])
  t.after(() => f.adapter.dispose())
  assert.equal(await output(f.ctx.llm.stream(f.request)), '原生标题')
  assert.equal(f.calls[0], f.request)
  assert.equal(f.logs.length, 0)
  f.adapter.setEnabled(true)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '发布 0.2.1-beta.7 并同步版本')
  assert.equal(f.calls.length, 2, '每个正常标题只请求一次，自身中间件不得递归')
  assert.equal(f.calls[1].provider, f.request.provider)
  assert.equal(f.calls[1].model, f.request.model)
  assert.equal(f.calls[1].messages, f.request.messages)
  assert.equal(f.request.system, '原生标题提示词', '不能修改原生冻结请求')
  assert.match(f.calls[1].system, /12～24/u)
  const recorded = f.logs[0].data
  assert.equal(recorded.system, f.calls[1].system)
  assert.deepEqual(recorded.route, { provider: f.request.provider, model: f.request.model })
  assert.deepEqual(recorded.messageSeqs, [1])
})

test('alpha.2 的当前标题并入系统提示，字段缺失时提示与今天逐字一致', async (t) => {
  // 旧版本 DSH 不带 currentTitle：系统提示必须保持原样，生成行为零变化。
  const legacy = fixture(['发布 0.2.1-beta.7 并同步版本'])
  t.after(() => legacy.adapter.dispose())
  legacy.adapter.setEnabled(true)
  assert.equal(await output(legacy.ctx.llm.stream(legacy.request)), '发布 0.2.1-beta.7 并同步版本')
  assert.equal(legacy.calls.length, 1)
  assert.equal(legacy.calls[0].system, SESSION_TITLE_SYSTEM_PROMPT)

  // alpha.2 带上当前标题：提示里追加沿用措辞的指引，不改动用户消息快照。
  const current = fixture(['发布 0.2.1-beta.7 并同步版本'], {
    currentTitle: { title: '同步插件版本号', messageSeqs: [1], source: { kind: 'provider' }, eventSeq: 3, updatedAt: 0 },
  })
  t.after(() => current.adapter.dispose())
  current.adapter.setEnabled(true)
  assert.equal(await output(current.ctx.llm.stream(current.request)), '发布 0.2.1-beta.7 并同步版本')
  assert.match(current.calls[0].system, /会话当前标题是「同步插件版本号」/u)
  assert.match(current.calls[0].system, /只有主题确实变化时才改写/u)
  assert.equal(current.calls[0].messages, current.request.messages, '只增强系统提示，不改动消息快照')

  // 空标题与非法形状都按缺失处理，不能把 undefined 写进提示。
  for (const currentTitle of [{ title: '   ' }, { title: 42 }, 'unexpected', null]) {
    const malformed = fixture(['发布 0.2.1-beta.7 并同步版本'], { currentTitle })
    t.after(() => malformed.adapter.dispose())
    malformed.adapter.setEnabled(true)
    await output(malformed.ctx.llm.stream(malformed.request))
    assert.equal(malformed.calls[0].system, SESSION_TITLE_SYSTEM_PROMPT, JSON.stringify(currentTitle))
  }
})

test('多轮 all-prompts 更新帧支持原生与外部 CLI 会话并保留当前标题上下文', async (t) => {
  const updateMessages = Object.freeze([{
    role: 'user',
    source: { kind: 'dsh-session-title-llm' },
    content: [{
      type: 'text',
      text: `Update the session title from this JSON object:\n${JSON.stringify({
        currentTitle: '排查外部 Agent 标题生成',
        messages: [
          { seq: 1, text: '外部 Agent 会话无法自动生成标题' },
          { seq: 5, text: '顺便修复多轮更新时的标题格式识别' },
        ],
      })}`,
    }],
  }])
  for (const provider of ['configured-provider', 'codingns-cli-codex']) {
    const f = fixture(['修复外部 Agent 会话标题自动生成'], {
      provider,
      model: provider.startsWith('codingns-cli-') ? 'gpt-6.1-sol' : 'configured-model',
      messages: updateMessages,
    }, { provider: 'native-provider', model: 'native-model', reasoningEffort: 'high' })
    t.after(() => f.adapter.dispose())
    f.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } })
    f.adapter.setEnabled(true)
    assert.equal(await output(f.ctx.llm.stream(f.request)), '修复外部 Agent 会话标题自动生成')
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].provider, provider.startsWith('codingns-cli-') ? 'native-provider' : 'configured-provider')
    if (provider.startsWith('codingns-cli-')) assert.equal(f.calls[0].reasoningEffort, 'off')
    assert.match(f.calls[0].system, /会话当前标题是「排查外部 Agent 标题生成」/u)
    assert.deepEqual(f.logs[0].data.messageSeqs, [1, 5])
  }
})

test('超长结果重新概括一次，完整版本名称不靠截取获得', async (t) => {  const f = fixture(['请帮我分析'.repeat(20), '发布 0.2.1-beta.7 并同步版本'])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '发布 0.2.1-beta.7 并同步版本')
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].messages, f.request.messages)
  assert.match(f.calls[1].system, /重新概括完整主题/u)
  assert.ok(f.logs.filter((event) => event.type === 'session/title-llm-request').every((event) => event.data.messages.length === 1))
  assert.equal(f.logs.filter((event) => event.type === 'session/title').length, 0, '成功结果仍交给 DSH 接纳和保存')
})

test('格式持续不合格时最多两次调用，改善 fallback 且不伪造模型生成成功', async (t) => {
  const f = fixture(['过长标题'.repeat(30), '仍然过长'.repeat(30)])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  await assert.rejects(output(f.ctx.llm.stream(f.request)), /did not produce/u)
  assert.equal(f.calls.length, 2)
  assert.equal(f.read().source.kind, 'fallback')
  assert.equal(f.read().source.model, undefined)
  assert.notEqual(f.read().title, '通过 Peerhost访问远程工作区会')
  assert.deepEqual(f.read().messageSeqs, [1])
})

test('认证错误和失败终态保留真实错误，不接受半截输出或增加重试', async (t) => {
  const f = fixture([async function* () {
    yield { type: 'text-delta', index: 0, text: '模型已输出半截文字' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_CREDENTIAL', message: 'credential rejected' } } }
  }])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  await assert.rejects(output(f.ctx.llm.stream(f.request)), (error: any) => error.message === 'credential rejected' && error.code === 'INVALID_CREDENTIAL')
  assert.equal(f.calls.length, 1)
  assert.equal(f.read().source.kind, 'fallback')
  assert.notEqual(f.read().title, '模型已输出半截文字')
})

test('完整块与增量流不会重复拼接标题', async (t) => {
  const title = '修复工作区会话标题显示'
  const f = fixture([
    async function* () { yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }; yield { type: 'finish', reason: { kind: 'stop' } } },
    async function* () { yield { type: 'text-delta', index: 0, text: title }; yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }; yield { type: 'finish', reason: { kind: 'stop' } } },
  ])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  assert.equal(await output(f.ctx.llm.stream(f.request)), title)
  assert.equal(await output(f.ctx.llm.stream(f.request)), title)
})

test('普通对话、压缩和未知标题输入不经过优化', async (t) => {
  const f = fixture(['对话内容', '压缩内容', '第三方标题'])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  for (const request of [{ ...f.request, purpose: undefined }, { ...f.request, purpose: 'compaction' }, { ...f.request, messages: [] }]) {
    await output(f.ctx.llm.stream(request))
    assert.equal(f.calls.at(-1), request)
  }
  assert.equal(f.logs.length, 0)
})

test('并发会话的递归隔离互不干扰', async (t) => {
  const f = fixture(['修复局域网访问问题', '优化工作区会话标题'])
  t.after(() => f.adapter.dispose())
  f.adapter.setEnabled(true)
  assert.deepEqual(await Promise.all([output(f.ctx.llm.stream(f.request)), output(f.ctx.llm.stream({ ...f.request, sessionId: 'session-2' }))]), ['修复局域网访问问题', '优化工作区会话标题'])
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls.every((request) => request.system.includes('12～24')))
})

test('人工改名及新标题修订不会被迟到的失败兜底覆盖', async (t) => {
  for (const kind of ['user', 'fallback', 'provider']) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const f = fixture([async function* () { await gate; throw new Error('late failure') }])
    t.after(() => f.adapter.dispose())
    f.adapter.setEnabled(true)
    const pending = output(f.ctx.llm.stream(f.request))
    f.revise('较新修订的标题', kind, kind === 'user' ? [] : [1])
    release()
    await assert.rejects(pending, /late failure/u)
    assert.equal(f.read().title, '较新修订的标题')
    assert.equal(f.read().source.kind, kind)
  }
})

test('原有人工和模型标题以及消息来源不匹配时不能补写 fallback', async (t) => {
  for (const [kind, seq] of [['user', 1], ['provider', 1], ['fallback', 2]] as const) {
    const f = fixture([new Error('model unavailable')])
    t.after(() => f.adapter.dispose())
    f.revise('已有标题', kind, [seq])
    f.adapter.setEnabled(true)
    await assert.rejects(output(f.ctx.llm.stream(f.request)), /model unavailable/u)
    assert.equal(f.read().title, '已有标题')
    assert.equal(f.logs.filter((event) => event.type === 'session/title').length, 1)
  }
})

test('真实 Cordis 服务探测和 waterfall 保留其他中间件，嵌套调用不递归', async (t) => {
  const f = fixture()
  f.adapter.dispose()
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const calls: any[] = [], observed: any[] = []
  let virtualAdapter: any
  let selection = { provider: 'native-api', model: 'title-model' }
  const llm = {
    listProviders: () => [], listModels: async () => [],
    registerAdapter(_providers: string[], value: unknown) { virtualAdapter = value; return () => { virtualAdapter = undefined } },
    stream(options: any): AsyncIterable<any> {
      return (app as any).waterfall(llm, 'llm/stream', options, async function* () {
        const request = options
        if (request.provider === 'codingns-cli-claude-code') { yield* virtualAdapter.stream(request); return }
        calls.push(request)
        yield { type: 'text-delta', index: 0, text: '优化工作区会话标题生成' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
    },
  }
  await app.plugin((ctx) => {
    ctx.provide('llm', llm)
    ctx.provide('sessionTitle', f.ctx.sessionTitle)
    ctx.provide('sessions', f.ctx.sessions)
    ctx.provide('agentDefaultModel', { currentSelection: () => selection })
    // 模拟先于标题优化安装的 CLI 中间件：标题请求继续走原生链。
    ;(ctx as any).on('llm/stream', async function* (options: any, next: () => AsyncIterable<any>) {
      observed.push(options)
      yield* next()
    }, { global: true })
  })
  let adapter: ReturnType<typeof createSessionTitleOptimizationAdapter>
  await app.plugin((ctx) => {
    assert.throws(() => Reflect.get(ctx, 'sessionTitle'), /without inject/u)
    adapter = createSessionTitleOptimizationAdapter(ctx, '0.3.0-rc.1')
  })
  assert.ok(adapter)
  adapter.setEnabled(true)
  assert.equal(await output(llm.stream(f.request)), '优化工作区会话标题生成')
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /12～24/u)
  assert.equal(observed.length, 2, '外层与嵌套请求都保留先前的中间件')
  const virtual = createDshVirtualProviderRegistration(app)!
  t.after(() => virtual.dispose())
  virtual.setProviders(['claude-code'])
  const cliRequest = { ...f.request, provider: 'codingns-cli-claude-code', model: 'cli-model' }
  assert.equal(await output(llm.stream(cliRequest)), '优化工作区会话标题生成')
  assert.equal(calls.at(-1).provider, 'native-api', '真实 Cordis 中从 Context 读取默认模型，不能落到虚拟 Provider')
  selection = { provider: 'other-native-api', model: 'other-title-model' }
  await output(llm.stream(cliRequest))
  assert.equal(calls.at(-1).model, 'other-title-model', '每次调用读取当前配置')
  assert.equal(observed.length, 6)
  adapter.dispose()
  adapter.dispose()
  // Even after title optimization is disabled/disposed, virtual CLI providers must
  // still reroute native session-title requests to the configured native DSH model
  // while keeping DSH's original native prompt untouched.
  assert.equal(await output(llm.stream(cliRequest)), '优化工作区会话标题生成')
  assert.equal(calls.at(-1).provider, 'other-native-api')
  assert.equal(calls.at(-1).model, 'other-title-model')
  assert.equal(calls.at(-1).system, f.request.system, '停用优化后保留 DSH 原生标题提示词')
  await assert.rejects(
    output(llm.stream({ ...cliRequest, purpose: undefined })),
    /CODINGNS_EXTERNAL_PROVIDER_STREAM_NOT_INTERCEPTED/u,
    '非标题请求未拦截时仍明确报错',
  )
  await output(llm.stream(f.request))
  assert.equal(calls.at(-1), f.request, '释放后不残留标题中间件')
})

test('默认关闭标题优化时，外部 Agent 虚拟 Provider 仍自动改道到原生默认模型生成标题', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  const calls: any[] = []
  let virtualAdapter: any
  let selection: any = { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' }
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    async resolveModelInfo(provider: string, model: string, signal?: AbortSignal) {
      assert.equal(provider, 'deepseek-official')
      assert.equal(model, 'deepseek-chat')
      assert.ok(signal instanceof AbortSignal)
      return { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
    },
    registerAdapter(_providers: string[], value: unknown) {
      virtualAdapter = value
      return () => { virtualAdapter = undefined }
    },
    stream(options: any): AsyncIterable<any> {
      return (app as any).waterfall(llm, 'llm/stream', options, async function* () {
        if (typeof options.provider === 'string' && options.provider.startsWith('codingns-cli-')) {
          yield* virtualAdapter.stream(options)
          return
        }
        calls.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '排查外部 Agent 会话标题' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '排查外部 Agent 会话标题' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
    },
  }
  await app.plugin((ctx) => {
    ctx.provide('llm', llm)
    ctx.provide('agentDefaultModel', { currentSelection: () => selection })
  })
  const virtual = createDshVirtualProviderRegistration(app)!
  t.after(() => virtual.dispose())
  virtual.setProviders(['claude-code', 'codex', 'antigravity'])

  const controller = new AbortController()
  for (const [provider, text] of [
    ['codingns-cli-claude-code', `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: '排查标题问题' }])}`],
    ['codingns-cli-codex', `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle: '旧标题', messages: [{ seq: 1, text: '排查标题问题' }, { seq: 4, text: '补充多轮消息' }] })}`],
    ['codingns-cli-antigravity', `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: '验证自动标题' }])}`],
  ] as const) {
    const prepared = await virtualAdapter.prepareCall(provider, 'external-model', controller.signal)
    const request = Object.freeze({
      provider,
      model: 'external-model',
      purpose: 'session-title',
      sessionId: 'session-ext-1',
      system: 'DSH native title prompt',
      maxTokens: 64,
      signal: controller.signal,
      messages: Object.freeze([{ role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text }] }]),
    })
    assert.equal(await output(prepared.stream(request)), '排查外部 Agent 会话标题')
    const dispatched = calls.at(-1)
    assert.equal(dispatched.provider, 'deepseek-official')
    assert.equal(dispatched.model, 'deepseek-chat')
    assert.equal(dispatched.reasoningEffort, 'off')
    assert.equal(dispatched.maxTokens, 64)
    assert.equal(dispatched.system, 'DSH native title prompt')
    assert.equal(dispatched.purpose, 'session-title')
    assert.equal(request.provider, provider, '不修改原生冻结请求')
  }

  for (const invalid of [undefined, {}, { provider: 'codingns-cli-codex', model: 'gpt-6' }]) {
    selection = invalid
    await assert.rejects(
      output(llm.stream({
        provider: 'codingns-cli-codex',
        model: 'external-model',
        purpose: 'session-title',
        sessionId: 'session-ext-1',
        messages: [],
        signal: controller.signal,
      })),
      { code: 'CODINGNS_SESSION_TITLE_NATIVE_MODEL_REQUIRED' },
    )
  }

  for (const purpose of [undefined, 'compaction']) {
    await assert.rejects(
      output(llm.stream({
        provider: 'codingns-cli-codex',
        model: 'external-model',
        purpose,
        sessionId: 'session-ext-1',
        messages: [],
        signal: controller.signal,
      })),
      /CODINGNS_EXTERNAL_PROVIDER_STREAM_NOT_INTERCEPTED/u,
    )
  }
})

test('真实 DSH LlmRuntime 的 prepareCall + call.stream 路径在默认关闭标题优化时可自动生成外部 Agent 标题', async (t) => {
  const app = new Context()
  t.after(() => app.fiber.dispose())
  await app.plugin(LlmRuntime)
  let selection: any = { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high' }
  await app.plugin((ctx) => {
    ctx.provide('agentDefaultModel', { currentSelection: () => selection })
  })

  const nativeCalls: any[] = []
  const nativeModelInfo = {
    provider: 'deepseek-official',
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    inputModalities: ['text'] as const,
    context: { contextWindow: 128_000 },
    reasoning: {
      efforts: [
        { id: 'off' as any, name: 'Off' },
        { id: 'high' as any, name: 'High' },
      ],
      defaultEffort: 'high' as any,
    },
  }
  const llm = (app as any).get('llm') as LlmRuntime
  const disposeNative = llm.registerAdapter(['deepseek-official'], {
    providerInfo: () => ({ id: 'deepseek-official', name: 'DeepSeek' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    resolveModel: async () => nativeModelInfo,
    prepareCall: async () => ({
      model: nativeModelInfo,
      async *stream(options: any) {
        nativeCalls.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '外部 Agent 自动生成标题' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '外部 Agent 自动生成标题' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
    async *stream(options: any) {
      nativeCalls.push(options)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  } as any)
  t.after(() => disposeNative())

  const virtual = createDshVirtualProviderRegistration(app)!
  t.after(() => virtual.dispose())
  virtual.setProviders(['codex'])

  // Mirror DSH 0.2.3-alpha.4 executeSessionTitleLlm: prepareCall on the session's
  // virtual CLI route, then call.stream(deepFreeze({ ...call.config, purpose: 'session-title', ... })).
  const controller = new AbortController()
  const prepared = await llm.prepareCall(
    { provider: 'codingns-cli-codex', model: 'gpt-6.1-sol', maxTokens: 64 },
    controller.signal,
    (controls, model) => {
      const effort = model.reasoning?.efforts[0]?.id
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    },
  )
  const options = Object.freeze({
    ...prepared.config,
    messages: Object.freeze([{
      role: 'user',
      source: { kind: 'dsh-session-title-llm' },
      content: Object.freeze([{
        type: 'text',
        text: `Generate the session title from this JSON array of human messages:\n${JSON.stringify([{ seq: 1, text: '帮我排查外部 Agent 标题生成' }])}`,
      }]),
    }]),
    system: 'DSH native title prompt',
    sessionId: 'session-real-llm-1',
    purpose: 'session-title',
    signal: controller.signal,
  })
  const chunks: any[] = []
  for await (const chunk of prepared.stream(options as any)) chunks.push(chunk)
  assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), '外部 Agent 自动生成标题')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(nativeCalls.length, 1)
  assert.equal(nativeCalls[0].provider, 'deepseek-official')
  assert.equal(nativeCalls[0].model, 'deepseek-chat')
  assert.equal(nativeCalls[0].reasoningEffort, 'off')
  assert.equal(nativeCalls[0].maxTokens, 64)

  // When no native default model is configured, LlmRuntime turns the adapter error
  // into a terminal error finish chunk preserving the actionable error message.
  selection = undefined
  const preparedMissing = await llm.prepareCall({ provider: 'codingns-cli-codex', model: 'gpt-6.1-sol', maxTokens: 64 }, controller.signal)
  const errorChunks: any[] = []
  for await (const chunk of preparedMissing.stream({ ...options, ...preparedMissing.config } as any)) errorChunks.push(chunk)
  assert.equal(errorChunks.at(-1)?.type, 'finish')
  assert.equal(errorChunks.at(-1)?.reason?.kind, 'error')
  assert.match(errorChunks.at(-1)?.reason?.failure?.message ?? '', /configured native DSH default model/u)
})

test('停用与原生取消会中止当前请求，不回写新兜底', async (t) => {
  for (const cancel of ['setting', 'native', 'dispose']) {
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const f = fixture([async function* (options) {
      started()
      await new Promise<void>((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
    }])
    t.after(() => f.adapter.dispose())
    f.adapter.setEnabled(true)
    const pending = output(f.ctx.llm.stream(f.request))
    await ready
    if (cancel === 'setting') f.adapter.setEnabled(false)
    if (cancel === 'native') f.controller.abort(new Error('native cancelled'))
    if (cancel === 'dispose') f.adapter.dispose()
    await assert.rejects(pending)
    assert.equal(f.logs.filter((event) => event.type === 'session/title').length, 0)
  }
})

test('主模块和子开关共同控制 Host，后台设置更新即时生效，释放时注销资源', async () => {
  const f = fixture(['原生标题', '优化会话标题', '恢复原生标题'])
  f.adapter.dispose()
  const module = createSessionTitleOptimizationFeature()
  const resources = new FeatureResourceScopeImpl()
  let settings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  let watch: any
  await module.start({ descriptor: module.descriptor, resources, services: {
    dshContext: f.ctx as never, dshVersion: '0.3.0-rc.1', rpc: {} as never,
    settings: { get: () => settings, watch: (listener) => { watch = listener; return () => { watch = undefined } } } as never,
  } })
  settings.workspaceSessionEnhancement.optimizeSessionTitles = true
  watch(settings)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '原生标题', '主模块关闭时子开关不生效')
  settings.modules.workspaceSessionEnhancement = true
  watch(settings)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '优化会话标题')
  assert.match(f.calls.at(-1).system, /12～24/u)
  settings.workspaceSessionEnhancement.optimizeSessionTitles = false
  watch(settings)
  assert.equal(await output(f.ctx.llm.stream(f.request)), '恢复原生标题')
  assert.equal(f.calls.at(-1), f.request)
  await resources.dispose()
  assert.equal(watch, undefined)
  assert.equal(f.removals(), 2)
})

test('支持版本按结构接入，旧版和缺失标题服务明确降级', () => {
  const f = fixture()
  f.adapter.dispose()
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2']) {
    const profile = createDshCapabilityRegistry(version, 'host', f.ctx).getProfile(f.ctx)
    assert.equal(profile.capabilities.get('session.title')?.status, 'unavailable')
    assert.equal(createSessionTitleOptimizationAdapter(f.ctx, version), undefined)
    assert.ok(profile.diagnostics.some((entry) => entry.capability === 'session.title'))
  }
  for (const version of ['0.3.0-rc.1', '0.4.0-alpha.1']) {
    const adapter = createSessionTitleOptimizationAdapter(f.ctx, version)
    assert.ok(adapter)
    adapter.dispose()
  }
  assert.equal(createSessionTitleOptimizationAdapter({ ...f.ctx, sessionTitle: undefined }, '0.3.0-rc.1'), undefined)
})

test('设置面板显示优化开关，主模块关闭和只读状态禁用输入', () => {
  const services = { locale: { bind: () => resolveCodingNsTranslator(), subscribe: () => () => {}, getSnapshot: () => ({ revision: 1 }) }, settings: { mutate: async () => true } } as any
  for (const [enabled, writable] of [[true, true], [false, true], [true, false]]) {
    const value = structuredClone(DEFAULT_CODINGNS_SETTINGS)
    value.workspaceSessionEnhancement.optimizeSessionTitles = true
    const markup = renderToStaticMarkup(createElement(WorkspaceSessionEnhancementPanel, {
      services, enabled: enabled!, snapshot: { value, status: 'ready', writable: writable!, revision: 1 }, notify: () => {},
    }))
    const input = markup.match(/<input[^>]+aria-label="优化DSH会话标题生成逻辑"[^>]*>/u)?.[0]
    assert.ok(input)
    assert.match(input, /checked/u)
    assert.equal(input.includes('disabled'), !enabled || !writable)
  }
})

/** 按 DSH V4 `dsh-session-format-v3-to-v4` `titleSources()` 契约严格校验落盘事件。 */
function assertV4TitleLogValid(events: readonly { readonly seq: number; readonly type: string; readonly data: any }[]): void {
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  for (let i = 1; i < events.length; i += 1) {
    assert.ok(events[i]!.seq > events[i - 1]!.seq, 'V4 事件序号必须严格递增')
  }
  for (const event of events) {
    if (event.type !== 'session/title' && event.type !== 'session/title-llm-request') continue
    const refs = event.data?.messageSeqs
    assert.ok(Array.isArray(refs), `${event.type} 必须携带 messageSeqs 数组`)
    if (event.type === 'session/title') {
      assert.equal(refs.length === 0, event.data?.source?.kind === 'user', '仅 user 标题允许空 messageSeqs')
    }
    const seen = new Set<number>()
    for (const seq of refs) {
      assert.ok(Number.isSafeInteger(seq) && seq >= 0 && seq < event.seq, `引用 seq=${seq} 必须早于事件 seq=${event.seq}`)
      assert.equal(seen.has(seq), false, 'messageSeqs 不得重复')
      seen.add(seq)
      const source = bySeq.get(seq)
      assert.equal(source?.type, 'user/message', `seq=${seq} 必须指向 user/message`)
      assert.equal(source?.data?.source?.kind, 'user', `seq=${seq} 必须指向人工消息`)
    }
    if (event.type === 'session/title-llm-request') {
      const messages = event.data?.messages
      assert.ok(refs.length > 0, 'session/title-llm-request 必须引用至少一条人类消息')
      assert.ok(Array.isArray(messages) && messages.length === 1, 'V4 要求 session/title-llm-request 仅含 1 条消息')
      const [message] = messages
      assert.equal(message?.role, 'user')
      assert.equal(message?.source?.kind, 'dsh-session-title-llm')
      assert.ok(Array.isArray(message?.content) && message.content.length === 1)
      assert.equal(message.content[0]?.type, 'text')
      assert.equal(typeof message.content[0]?.text, 'string')
    }
  }
}

test('超长首条消息摘要严格满足 UTF-8、JSON 转义、国旗/ZWJ/组合音标字素边界与大文本预算', () => {
  const prefixBytes = Buffer.byteLength('Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":""}]', 'utf8')
  const exactAscii = 'a'.repeat(DSH_SESSION_TITLE_MAX_INPUT_BYTES - prefixBytes)
  assert.equal(isOversizedSessionTitleInput(10, exactAscii), false, '恰好 4096 字节不越界')
  assert.equal(isOversizedSessionTitleInput(10, `${exactAscii}b`), true, '4097 字节视为超限')

  // 委派消息总长度超 4096，但剥离委派协议壳后真实任务在预算内时应完整保留且不标 truncated。
  const taskFits = `从 main 分支修复三个 Host 稳定性隐患：\n${'排查未捕获 Promise 异常与 Socket 错误处理细节。'.repeat(50)}`
  const wrappedFits = buildDelegationInstruction(taskFits, [{
    adapterId: 'codex', label: 'Codex', modelId: 'wz/gpt-6.3-astra', effortId: 'medium', capabilities: ['stream', 'resume'],
  }])
  assert.equal(isOversizedSessionTitleInput(10, wrappedFits), true)
  const condensedFits = condenseOversizedSessionTitleInput(wrappedFits, 10)
  assert.ok(condensedFits)
  assert.equal(condensedFits.truncated, false)
  assert.equal(condensedFits.text.includes('[CodingNS delegation instructions]'), false)
  assert.equal(condensedFits.text.includes('Allowed external Agents:'), false)
  assert.ok(Buffer.byteLength(condensedFits.framed, 'utf8') <= SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES)

  // 正文极长且包含中文、emoji、大量 Windows 路径反斜杠与双引号转义时，仍严格遵守预算且保留头尾语义。
  const longText = [
    '开头需求：修复工作区远程会话的标题生成异常。',
    String.raw`路径 "C:\开发\超长日志\错误堆栈\test.log" `.repeat(120),
    '😀🚀'.repeat(400),
    '结尾补充：完成后需要交由 Codex 做回归审查。',
  ].join('\n')
  assert.equal(isOversizedSessionTitleInput(10, longText), true)
  const condensedLong = condenseOversizedSessionTitleInput(longText, 10)
  assert.ok(condensedLong)
  assert.equal(condensedLong.truncated, true)
  assert.ok(Buffer.byteLength(condensedLong.framed, 'utf8') <= SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES)
  assert.match(condensedLong.text, /^开头需求：修复工作区远程会话的标题生成异常。/u)
  assert.match(condensedLong.text, /\.\.\.\[omitted\]\.\.\./u)
  assert.match(condensedLong.text, /完成后需要交由 Codex 做回归审查。$/u)
  const parsed = JSON.parse(condensedLong.framed.slice(condensedLong.framed.indexOf('[')))
  assert.deepEqual(parsed.map((item: any) => item.seq), [10])
  assert.equal(/\p{Surrogate}/u.test(condensedLong.text), false)

  // 尾部连续国旗（区域指示符）、ZWJ 家庭表情与合成音标不得错配或切碎。
  const flags = condenseOversizedSessionTitleInput('a'.repeat(5000) + '🇨🇦'.repeat(600), 10)
  assert.ok(flags)
  const flagTail = flags.text.split('\n...[omitted]...\n')[1] ?? ''
  assert.ok(flagTail.length > 0 && flagTail === '🇨🇦'.repeat(flagTail.length / '🇨🇦'.length), `国旗配对不能错位: ${flagTail.slice(0, 16)}`)

  const zwj = condenseOversizedSessionTitleInput('a'.repeat(5000) + '👨‍👩‍👧‍👦'.repeat(400), 10)
  assert.ok(zwj)
  const zwjTail = zwj.text.split('\n...[omitted]...\n')[1] ?? ''
  assert.ok(zwjTail.length > 0 && zwjTail === '👨‍👩‍👧‍👦'.repeat(zwjTail.length / '👨‍👩‍👧‍👦'.length), `ZWJ 家庭表情不能截断: ${zwjTail.slice(0, 16)}`)

  const combining = condenseOversizedSessionTitleInput('a'.repeat(5000) + 'e\u0301'.repeat(2000), 10)
  assert.ok(combining)
  const combiningTail = combining.text.split('\n...[omitted]...\n')[1] ?? ''
  assert.ok(combiningTail.length > 0 && combiningTail === 'e\u0301'.repeat(combiningTail.length / 'e\u0301'.length), '合成音标不能以孤立附标开头')

  // 空格后紧跟合成音标时，初始规整、词边界与去空白逻辑都不得把空格剥离从而留下孤立的 U+0301。
  const spaceCombining = condenseOversizedSessionTitleInput('a'.repeat(5000) + ' \u0301' + 'z'.repeat(950), 10)
  assert.ok(spaceCombining)
  const spaceCombiningTail = spaceCombining.text.split('\n...[omitted]...\n')[1] ?? ''
  assert.equal(/^\p{M}/u.test(spaceCombiningTail), false, `尾部不得以孤立组合音标开头: codePoint=${spaceCombiningTail.codePointAt(0)}`)

  const leadingSpaceCombining = condenseOversizedSessionTitleInput(' \u0301' + 'a'.repeat(5000), 10)
  assert.ok(leadingSpaceCombining)
  assert.equal(/^\p{M}/u.test(leadingSpaceCombining.text), false, '开头不得把空格剥离留下孤立组合音标')
  assert.ok(leadingSpaceCombining.text.startsWith(' \u0301'))

  const newlineSpaceCombining = condenseOversizedSessionTitleInput('x\n \u0301' + 'a'.repeat(5000), 10)
  assert.ok(newlineSpaceCombining)
  assert.ok(newlineSpaceCombining.text.startsWith('x\n \u0301'), '换行后的空格+组合音标不得被拆开')

  // 多消息 all-prompts 场景在带 currentTitle 封装时同样严格受限于目标字节预算且保留 seq 顺序。
  const multi = condenseOversizedSessionTitleMessages([
    { seq: 10, text: '首轮超长背景说明：' + '排查日志与架构细节。'.repeat(220) },
    { seq: 20, text: '中间补充一条验证步骤。' },
    { seq: 30, text: '最新目标：改为只修复工作区标题生成。' },
  ], 2048, '排查日志与架构细节')
  assert.ok(multi)
  assert.equal(multi.truncated, true)
  assert.ok(Buffer.byteLength(formatSessionTitlePromptFrame(multi.messages, '排查日志与架构细节'), 'utf8') <= 2048)
  assert.equal(multi.messages[0]?.seq, 10)
  assert.equal(multi.messages.at(-1)?.seq, 30)

  // 空内容或仅有裸委派标记返回 undefined。
  assert.equal(condenseOversizedSessionTitleInput('[CodingNS delegation instructions]', 10), undefined)
  assert.equal(condenseOversizedSessionTitleInput('   \u001b[31m\u001b[0m  ', 10), undefined)
})

/** 构造贴近 DSH 0.4.0-rc.1 的 SessionTitleService + executeSessionTitleLlm + auxiliary slot 集成环境。 */
async function createNativeTitleHarness(options: {
  readonly automatic?: 'first-prompt' | 'all-prompts'
  readonly maxInputBytes?: number
  readonly replies: Reply[]
  readonly slotResolve?: (primary: { provider: string; model: string }, signal?: AbortSignal) => Promise<{
    readonly route: { readonly provider: string; readonly model: string }
    readonly reasoningEffort?: string
  }>
  readonly agentDefaultModel?: unknown
  readonly registerBeforeAdapter?: boolean
}) {
  const automatic = options.automatic ?? 'first-prompt'
  const maxInputBytes = options.maxInputBytes ?? 4096
  const calls: any[] = []
  const sessionEvents: { seq: number; type: string; data: any }[] = []
  let seq = 0
  let titleSnapshot: any
  const app = new Context()

  const session: any = {
    id: 'session-native-1',
    header: { id: 'session-native-1', isSeeded: false },
    snapshotEvents: () => [...sessionEvents],
    append(type: string, data: any) {
      seq += 1
      const event = { seq, type, data }
      sessionEvents.push(event)
      if (type === 'session/title') titleSnapshot = { ...data, eventSeq: seq }
      return event
    },
  }

  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
    stream(req: any): AsyncIterable<any> {
      return (app as any).waterfall(llm, 'llm/stream', req, async function* () {
        calls.push(req)
        const reply = options.replies.shift() ?? '默认标题'
        if (reply instanceof Error) throw reply
        if (typeof reply === 'function') { yield* reply(req); return }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
    },
  }

  class MockSessionTitleService extends Service {
    registration: any = undefined
    constructor(ctx: Context) { super(ctx, 'sessionTitle') }
    get() { return titleSnapshot }
    register(provider: any) {
      const reg = { provider, active: new Set(), closing: false }
      this.registration = reg
      return () => {
        reg.closing = true
        if (this.registration === reg) this.registration = undefined
      }
    }
  }

  await app.plugin(MockSessionTitleService)
  await app.plugin((ctx) => {
    ctx.provide('llm', llm)
    ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined })
    ctx.provide('agentDefaultModel', { currentSelection: () => options.agentDefaultModel })
  })

  const makeProvider = (mode: 'first-prompt' | 'all-prompts') => ({
    id: mode === 'first-prompt' ? 'session-title-first-prompt-llm' : 'session-title-all-prompts-llm',
    automatic: mode,
    async generate(req: any) {
      req.signal?.throwIfAborted()
      const selected = mode === 'first-prompt' ? req.messages.slice(0, 1) : req.messages
      const anchor = mode === 'all-prompts' && req.currentTitle?.source.kind === 'provider'
        ? req.currentTitle.title : undefined
      const framed = formatSessionTitlePromptFrame(selected, anchor)
      const bytes = Buffer.byteLength(framed, 'utf8')
      if (bytes > maxInputBytes) {
        throw new Error(`session-title-llm: input is ${bytes} bytes, exceeding maxInputBytes ${maxInputBytes}`)
      }
      const resolved = options.slotResolve
        ? await options.slotResolve(req.route, req.signal)
        : { route: req.route, reasoningEffort: 'off' }
      req.signal?.throwIfAborted()
      const messages = Object.freeze([{
        role: 'user',
        id: `msg-${seq + 1}`,
        source: { kind: 'dsh-session-title-llm' },
        content: [{ type: 'text', text: framed }],
      }])
      const streamReq = Object.freeze({
        provider: resolved.route.provider,
        model: resolved.route.model,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
        maxTokens: 4096,
        messages,
        system: 'DSH native title prompt',
        sessionId: req.session.id,
        purpose: 'session-title',
        signal: req.signal,
      })
      req.session.append('session/title-llm-request', {
        titleProvider: mode === 'first-prompt' ? 'session-title-first-prompt-llm' : 'session-title-all-prompts-llm',
        messageSeqs: selected.map((m: any) => m.seq),
        route: resolved.route,
        system: streamReq.system,
        messages,
        maxTokens: 4096,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
      })
      let text = ''
      for await (const chunk of llm.stream(streamReq)) {
        if (chunk.type === 'text-delta') text += chunk.text
      }
      const normalized = normalizeGeneratedSessionTitle(text)
      if (!normalized) throw new Error('session-title-llm: title model produced no text')
      return {
        title: normalized,
        messageSeqs: selected.map((m: any) => m.seq),
        model: resolved.route,
      }
    },
  })

  const registerProvider = async (mode = automatic) => {
    let disposeProvider: (() => void) | undefined
    await app.plugin((ctx) => {
      ctx.inject(['sessionTitle'], (child) => {
        disposeProvider = (child as any).sessionTitle.register(makeProvider(mode))
      })
    })
    return () => disposeProvider?.()
  }

  let disposeInitialProvider: (() => void) | undefined
  if (options.registerBeforeAdapter !== false) {
    disposeInitialProvider = await registerProvider(automatic)
  }

  let adapter!: ReturnType<typeof createSessionTitleOptimizationAdapter>
  await app.plugin((ctx) => {
    adapter = createSessionTitleOptimizationAdapter(ctx, '0.4.0-rc.1')
  })
  assert.ok(adapter)

  if (options.registerBeforeAdapter === false) {
    disposeInitialProvider = await registerProvider(automatic)
  }

  const runProvider = async (
    messages: readonly { seq: number; text: string }[],
    route: { provider: string; model: string },
    signal?: AbortSignal,
  ) => {
    const svc = (app as any).get('sessionTitle')
    const result = await svc.registration.provider.generate({
      session,
      messages,
      route,
      ...(titleSnapshot === undefined ? {} : { currentTitle: titleSnapshot }),
      signal,
    })
    session.append('session/title', {
      title: result.title,
      messageSeqs: [...result.messageSeqs],
      source: { kind: 'provider', provider: svc.registration.provider.id, model: result.model },
    })
    return result
  }

  return {
    app,
    session,
    sessionEvents,
    calls,
    adapter: adapter!,
    read: () => titleSnapshot,
    registerProvider,
    runProvider,
    dispose: async () => {
      adapter!.dispose()
      disposeInitialProvider?.()
      await app.fiber.dispose()
    },
  }
}

test('超长首条消息在原生提供方边界摘要重入：保留专用辅助标题槽位、支持重试且满足 V4 校验', async (t) => {
  // 场景 1：DSH 配置了独立的 session-title 辅助模型槽位，且首轮返回不可见零宽字符后重试成功。
  const h = await createNativeTitleHarness({
    replies: ['\u200B\uFEFF', '排查局域网代理鉴权异常'],
    slotResolve: async () => ({
      route: { provider: 'dedicated-title-provider', model: 'fast-title-v2' },
      reasoningEffort: 'low',
    }),
  })
  t.after(() => h.dispose())
  h.adapter.setEnabled(true)

  const hugePrompt = [
    '排查局域网代理鉴权绕过问题。',
    '详细堆栈与复现记录：'.repeat(300),
    '最后补充回归测试。',
  ].join('\n')
  const userEv = h.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: hugePrompt }] })
  h.session.append('session/title', { title: '排查局域网代理鉴权绕过', messageSeqs: [userEv.seq], source: { kind: 'fallback' } })

  await h.runProvider([{ seq: userEv.seq, text: hugePrompt }], { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' })

  // 必须使用 DSH 专用 session-title 辅助槽位及其 reasoningEffort，而不是强行改道或覆盖档位。
  assert.equal(h.calls.length, 2)
  for (const call of h.calls) {
    assert.equal(call.provider, 'dedicated-title-provider')
    assert.equal(call.model, 'fast-title-v2')
    assert.equal(call.reasoningEffort, 'low')
    assert.ok(call.system.includes(SESSION_TITLE_EXCERPT_HINT))
    assert.equal(call.messages.length, 1)
  }
  assert.match(h.calls[1].system, /重新概括完整主题/u)
  assert.equal(h.read().title, '排查局域网代理鉴权异常')
  assert.deepEqual(h.read().source, {
    kind: 'provider',
    provider: 'session-title-first-prompt-llm',
    model: { provider: 'dedicated-title-provider', model: 'fast-title-v2' },
  })
  assertV4TitleLogValid(h.sessionEvents)
})

test('超长委派首消息在槽位回落外部 CLI 时改道原生默认模型，剥离协议壳，失败时清洗委派兜底', async (t) => {
  const delegatedTask = `从 main 新开分支修复 Host 进程未捕获异常并交由 \`@agent:codex\` 审查：\n${'检查所有 Socket 与 Promise 异常路径。'.repeat(160)}`
  const delegatedMessage = buildDelegationInstruction(delegatedTask, [{
    adapterId: 'codex', label: 'Codex', modelId: 'wz/gpt-6.3-astra', effortId: 'medium', capabilities: ['stream'],
  }])

  // 1. 成功路径（后注册提供方场景，验证 register() 拦截动态注册）
  const hOk = await createNativeTitleHarness({
    registerBeforeAdapter: false,
    replies: ['修复 Host 异常并交由 Codex 审查'],
    slotResolve: async (primary) => ({ route: primary }),
    agentDefaultModel: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
  t.after(() => hOk.dispose())
  hOk.adapter.setEnabled(true)

  const u1 = hOk.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: delegatedMessage }] })
  hOk.session.append('session/title', { title: '[CodingNS delegation instructions] Task:', messageSeqs: [u1.seq], source: { kind: 'fallback' } })
  await hOk.runProvider([{ seq: u1.seq, text: delegatedMessage }], { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' })

  assert.equal(hOk.calls.length, 1)
  assert.equal(hOk.calls[0].provider, 'deepseek-official')
  assert.equal(hOk.calls[0].model, 'deepseek-flash')
  assert.equal(hOk.calls[0].reasoningEffort, 'off')
  const sentPrompt = hOk.calls[0].messages[0].content[0].text as string
  assert.equal(sentPrompt.includes('[CodingNS delegation instructions]'), false)
  assert.ok(sentPrompt.includes('@Codex'))
  assert.equal(hOk.read().title, '修复 Host 异常并交由 Codex 审查')
  assertV4TitleLogValid(hOk.sessionEvents)

  // 2. 失败路径（slot.resolve 在进入 llm/stream 前抛错，以及 llm/stream 内模型报错，均清洗委派兜底且不伪造 provider）
  for (const mode of ['slot-error', 'llm-error'] as const) {
    const hFail = await createNativeTitleHarness({
      replies: [new Error('upstream unavailable')],
      slotResolve: mode === 'slot-error'
        ? async () => { throw new Error('auxiliary slot unavailable') }
        : async (primary) => ({ route: primary }),
      agentDefaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    t.after(() => hFail.dispose())
    hFail.adapter.setEnabled(true)

    const u2 = hFail.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: delegatedMessage }] })
    hFail.session.append('session/title', { title: '[CodingNS delegation instructions] Task:', messageSeqs: [u2.seq], source: { kind: 'fallback' } })
    await assert.rejects(
      hFail.runProvider([{ seq: u2.seq, text: delegatedMessage }], { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' }),
      mode === 'slot-error' ? /auxiliary slot unavailable/u : /upstream unavailable/u,
    )
    assert.equal(hFail.read().source.kind, 'fallback')
    assert.equal(hFail.read().title.includes('[CodingNS delegation instructions]'), false)
    assert.match(hFail.read().title, /^从 main 新开分支修复 Host 进程未捕获异常并交由 @Codex 审查/u)
    assertV4TitleLogValid(hFail.sessionEvents)
  }
})

test('关闭开关、高上限延迟原生槽位、all-prompts 超长多轮与停用/释放取消均保持精确边界', async (t) => {
  const hugePrompt = '超长首条消息内容。'.repeat(300)

  // 1. 开关关闭时直接透传原生 maxInputBytes 拒绝，不摘要也不调用模型。
  const hOff = await createNativeTitleHarness({ replies: ['不该生成'] })
  t.after(() => hOff.dispose())
  const uOff = hOff.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: hugePrompt }] })
  await assert.rejects(
    hOff.runProvider([{ seq: uOff.seq, text: hugePrompt }], { provider: 'deepseek-official', model: 'deepseek-chat' }),
    /exceeding maxInputBytes 4096/u,
  )
  assert.equal(hOff.calls.length, 0)

  // 2. 自定义宿主提高 maxInputBytes 且 slot.resolve 耗时多轮事件循环时，原生调用一次完成，绝不重复调用。
  const hLarge = await createNativeTitleHarness({
    maxInputBytes: 32768,
    replies: ['大上限原生单次生成标题'],
    slotResolve: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { route: { provider: 'deepseek-official', model: 'deepseek-chat' }, reasoningEffort: 'off' }
    },
  })
  t.after(() => hLarge.dispose())
  hLarge.adapter.setEnabled(true)
  const uLarge = hLarge.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: hugePrompt }] })
  await hLarge.runProvider([{ seq: uLarge.seq, text: hugePrompt }], { provider: 'deepseek-official', model: 'deepseek-chat' })
  assert.equal(hLarge.calls.length, 1)
  assert.equal(hLarge.calls[0].system.includes(SESSION_TITLE_EXCERPT_HINT), false)
  assert.equal(hLarge.read().title, '大上限原生单次生成标题')
  assertV4TitleLogValid(hLarge.sessionEvents)

  // 3. all-prompts 模式在多轮累计超 4096 字节时保留 currentTitle 上下文并生成合法 V4 记录。
  const hAll = await createNativeTitleHarness({
    automatic: 'all-prompts',
    replies: ['改为修复标题摘要逻辑'],
  })
  t.after(() => hAll.dispose())
  hAll.adapter.setEnabled(true)
  const m1 = hAll.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '旧话题：' + '排查网络问题。'.repeat(250) }] })
  hAll.session.append('session/title', { title: '排查网络问题', messageSeqs: [m1.seq], source: { kind: 'provider', provider: 'session-title-all-prompts-llm' } })
  const m2 = hAll.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '新话题：改为修复超长消息标题摘要逻辑' }] })
  await hAll.runProvider([{ seq: m1.seq, text: m1.data.content[0].text }, { seq: m2.seq, text: m2.data.content[0].text }], {
    provider: 'deepseek-official', model: 'deepseek-chat',
  })
  assert.equal(hAll.calls.length, 1)
  assert.match(hAll.calls[0].system, /会话当前标题是「排查网络问题」/u)
  assert.equal(hAll.read().title, '改为修复标题摘要逻辑')
  assert.deepEqual(hAll.read().messageSeqs, [m1.seq, m2.seq])
  assertV4TitleLogValid(hAll.sessionEvents)

  // 4. 在摘要重入的 slot.resolve 阶段停用开关或释放适配器，应立即中止且还原原生 registration.provider。
  let slotStarted!: () => void
  const slotReady = new Promise<void>((resolve) => { slotStarted = resolve })
  const hAbort = await createNativeTitleHarness({
    replies: ['不该完成'],
    slotResolve: async (_primary, signal) => {
      slotStarted()
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return { route: { provider: 'deepseek-official', model: 'deepseek-chat' } }
    },
  })
  t.after(() => hAbort.dispose())
  hAbort.adapter.setEnabled(true)
  const uAbort = hAbort.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: hugePrompt }] })
  hAbort.session.append('session/title', { title: '原始兜底标题', messageSeqs: [uAbort.seq], source: { kind: 'fallback' } })
  const pending = hAbort.runProvider([{ seq: uAbort.seq, text: hugePrompt }], { provider: 'deepseek-official', model: 'deepseek-chat' })
  await slotReady
  hAbort.adapter.dispose()
  await assert.rejects(pending, /disabled/u)
  assert.equal(hAbort.read().title, '原始兜底标题')
  assert.equal(hAbort.calls.length, 0)
  // 释放后原生提供方被完整还原：再次执行超长输入直接抛原生 maxInputBytes 错。
  await assert.rejects(
    hAbort.runProvider([{ seq: uAbort.seq, text: hugePrompt }], { provider: 'deepseek-official', model: 'deepseek-chat' }),
    /exceeding maxInputBytes 4096/u,
  )
})

test('Cordis 释放后彻底还原 register 拦截、保留类实例 getter 提供方、不覆盖准备期间的新兜底、重试草稿不切碎代理对', async (t) => {
  // 1. 释放适配器后注销旧提供方再注册新提供方，新提供方必须保持原始引用身份（不被已释放的适配器再次包装）。
  const hDispose = await createNativeTitleHarness({ replies: ['ok'] })
  t.after(() => hDispose.dispose())
  const svc = (hDispose.app as any).get('sessionTitle')
  hDispose.adapter.dispose()
  const freshProvider = {
    id: 'session-title-fresh',
    automatic: 'first-prompt',
    async generate() { return { title: 'x', messageSeqs: [1] } },
  }
  await hDispose.app.plugin((ctx) => {
    ctx.inject(['sessionTitle'], (child) => {
      ;(child as any).sessionTitle.register(freshProvider)
    })
  })
  assert.equal(svc.registration.provider, freshProvider, '适配器释放后新注册的提供方不得继续被旧闭包包装')

  // 2. 带私有字段原型 getter 的类实例提供方与冻结提供方在包装与校验下均保持完整可用（含关闭优化开关）。
  const hClass = await createNativeTitleHarness({ registerBeforeAdapter: false, replies: ['类提供方摘要标题'] })
  t.after(() => hClass.dispose())
  class ClassTitleProvider {
    #id = 'class-title-provider'
    #automatic = 'first-prompt'
    #limit = 4096
    get id() { return this.#id }
    get automatic() { return this.#automatic }
    async generate(req: any) {
      const first = req.messages[0]
      const framed = formatSessionTitlePromptFrame([first])
      const bytes = Buffer.byteLength(framed, 'utf8')
      if (bytes > this.#limit) throw new Error(`session-title-llm: input is ${bytes} bytes, exceeding maxInputBytes ${this.#limit}`)
      return { title: '类提供方摘要标题', messageSeqs: [first.seq] }
    }
  }
  const classProvider = new ClassTitleProvider()
  const classSvc = (hClass.app as any).get('sessionTitle')
  let disposeClassProvider!: () => void
  await hClass.app.plugin((ctx) => {
    ctx.inject(['sessionTitle'], (child) => {
      disposeClassProvider = (child as any).sessionTitle.register(classProvider)
    })
  })
  assert.equal(classSvc.registration.provider.id, 'class-title-provider')
  assert.equal(classSvc.registration.provider.automatic, 'first-prompt')
  hClass.adapter.setEnabled(true)
  const classRes = await classSvc.registration.provider.generate({
    session: hClass.session,
    messages: [{ seq: 1, text: '超长类提供方测试。'.repeat(300) }],
  })
  assert.equal(classRes.title, '类提供方摘要标题')
  disposeClassProvider()

  const frozenProvider = Object.freeze({
    id: 'frozen-title-provider',
    automatic: 'first-prompt',
    async generate(req: any) {
      const first = req.messages[0]
      const framed = formatSessionTitlePromptFrame([first])
      const bytes = Buffer.byteLength(framed, 'utf8')
      if (bytes > 4096) throw new Error(`session-title-llm: input is ${bytes} bytes, exceeding maxInputBytes 4096`)
      return { title: '冻结提供方摘要标题', messageSeqs: [first.seq] }
    },
  })
  await hClass.app.plugin((ctx) => {
    ctx.inject(['sessionTitle'], (child) => {
      ;(child as any).sessionTitle.register(frozenProvider)
    })
  })
  assert.equal(classSvc.registration.provider.id, 'frozen-title-provider')
  assert.equal(classSvc.registration.provider.automatic, 'first-prompt')
  const frozenRes = await classSvc.registration.provider.generate({
    session: hClass.session,
    messages: [{ seq: 1, text: '超长冻结提供方测试。'.repeat(300) }],
  })
  assert.equal(frozenRes.title, '冻结提供方摘要标题')

  // 3. slot.resolve 期间写入了更新的 fallback 修订（rev 2），随后模型流失败时不得覆盖 rev 2。
  let writeNewerFallback!: () => void
  const hRev = await createNativeTitleHarness({
    replies: [new Error('stream failed after preparation')],
    slotResolve: async () => {
      writeNewerFallback()
      return { route: { provider: 'deepseek-official', model: 'deepseek-chat' }, reasoningEffort: 'off' }
    },
  })
  t.after(() => hRev.dispose())
  hRev.adapter.setEnabled(true)
  const delegatedMessage = buildDelegationInstruction(
    `准备阶段有更新兜底的任务，${'附加说明内容。'.repeat(200)}`,
    [{ adapterId: 'codex', label: 'Codex', capabilities: ['stream'] }],
  )
  const uRev = hRev.session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: delegatedMessage }] })
  hRev.session.append('session/title', { title: '[CodingNS delegation instructions] Task:', messageSeqs: [uRev.seq], source: { kind: 'fallback' } })
  writeNewerFallback = () => {
    hRev.session.append('session/title', { title: '准备阶段已更新的较新兜底', messageSeqs: [uRev.seq], source: { kind: 'fallback' } })
  }
  await assert.rejects(
    hRev.runProvider([{ seq: uRev.seq, text: delegatedMessage }], { provider: 'deepseek-official', model: 'deepseek-chat' }),
    /stream failed after preparation/u,
  )
  assert.equal(hRev.read().title, '准备阶段已更新的较新兜底')
  assert.equal(hRev.read().source.kind, 'fallback')
  assertV4TitleLogValid(hRev.sessionEvents)

  // 4. 重试草稿预览在 199 个 ASCII 字符 + emoji 处截断时不得产生孤立代理项。
  const fSurrogate = fixture(['x'.repeat(199) + '🚀' + 'tail', '修复代理项截断问题'])
  t.after(() => fSurrogate.adapter.dispose())
  fSurrogate.adapter.setEnabled(true)
  assert.equal(await output(fSurrogate.ctx.llm.stream(fSurrogate.request)), '修复代理项截断问题')
  assert.equal(fSurrogate.calls.length, 2)
  assert.equal(/\p{Surrogate}/u.test(fSurrogate.calls[1].system), false, '重试提示不得包含孤立 UTF-16 代理项')
})
