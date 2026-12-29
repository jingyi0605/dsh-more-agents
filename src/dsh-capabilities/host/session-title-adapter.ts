import { AsyncLocalStorage } from 'node:async_hooks'
import { createDshCapabilityRegistry } from '../routes.js'
import { fromCliProviderId } from '../../shared/cli-provider-route.js'
import {
  condenseOversizedSessionTitleMessages,
  fallbackOptimizedSessionTitle,
  GENERATE_SESSION_TITLE_PREFIX,
  isCompleteSessionTitle,
  normalizeGeneratedSessionTitle,
  SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES,
  SESSION_TITLE_EXCERPT_HINT,
  SESSION_TITLE_SYSTEM_PROMPT,
  stripControlSequences,
  truncateGraphemes,
  UPDATE_SESSION_TITLE_PREFIX,
} from '../../shared/session-title.js'

interface TitleInput { readonly seq: number; readonly text: string }
interface TitleSnapshot {
  readonly eventSeq: number
  readonly title: string
  readonly messageSeqs: readonly number[]
  readonly source: { readonly kind: string }
}
interface NativeSession { append(type: string, data: unknown): unknown }
interface TitleProviderRequest {
  readonly session: NativeSession
  readonly messages: readonly TitleInput[]
  readonly route?: { readonly provider: string; readonly model: string }
  readonly currentTitle?: TitleSnapshot
  readonly signal?: AbortSignal
  readonly [key: string]: unknown
}
interface TitleProvider {
  readonly id: string
  readonly automatic?: string | undefined
  generate(request: TitleProviderRequest): Promise<unknown>
}
interface TitleProviderRegistration {
  provider: TitleProvider
  closing?: boolean
}
interface TitleServiceRuntime {
  get(session: NativeSession): TitleSnapshot | undefined
  register?(provider: TitleProvider): unknown
  registration?: TitleProviderRegistration
}
interface TitleRuntime {
  readonly titles: TitleServiceRuntime
  readonly sessions: { get(id: string): NativeSession | undefined }
}
interface TitleRequest {
  readonly purpose: 'session-title'
  readonly provider: string
  readonly model: string
  readonly sessionId: string
  readonly messages: readonly Record<string, any>[]
  readonly maxTokens?: number
  readonly signal?: AbortSignal
  /**
   * alpha.2 起原生生成器会带上「调用时捕获的最新已接受标题」；旧版本没有该字段。
   * 只用于让改写后的标题与上一版保持措辞连续，缺失时按首次生成处理。
   */
  readonly currentTitle?: unknown
  readonly [key: string]: unknown
}
interface TitleFrame {
  readonly inputs: readonly TitleInput[]
  readonly currentTitle?: string
}
interface OversizedExecutionMeta {
  readonly truncated: boolean
  readonly originalFirst?: TitleInput
}
export interface SessionTitleRouteLlmRuntime {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string }[] } }>
}
interface LlmRuntime extends SessionTitleRouteLlmRuntime {
  stream(options: Readonly<Record<string, unknown>>): AsyncIterable<Record<string, any>>
}
interface EventRuntime {
  on(name: 'llm/stream', listener: (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>, options: { global: true }): unknown
}

export interface SessionTitleOptimizationAdapter {
  setEnabled(enabled: boolean): void
  dispose(): void
}

const SESSION_TITLE_PROVIDER_ID = 'codingns-title-optimization'
const OVERSIZED_INPUT_ERROR_PATTERN = /session-title-llm:\s*input is \d+ bytes, exceeding maxInputBytes (\d+)/u

/**
 * 原生 API 路由保持不变，CLI 虚拟路由改用已配置的 DSH 原生默认模型。
 * 不替换全局标题生成器，也不影响普通对话/压缩请求。
 * 仅在原生标题的 llm/stream 边界增强提示词；开启优化时，在原生标题提供方的
 * `generate()` 边界捕获 `maxInputBytes` 拒绝，对超长消息摘要后重入原生提供方，
 * 完整保留宿主辅助模型槽位、cadence、权限与 V4 校验边界。
 */
export function createSessionTitleOptimizationAdapter(ctx: unknown, dshVersion: string): SessionTitleOptimizationAdapter | undefined {
  const profile = createDshCapabilityRegistry(dshVersion, 'host', ctx).getProfile(ctx)
  const titleCapability = profile.capabilities.get('session.title')
  const llmCapability = profile.capabilities.get('llm.text')
  if (titleCapability?.status !== 'ready' || llmCapability?.status !== 'ready') return undefined
  const native = titleCapability.value as TitleRuntime
  const llm = llmCapability.value as LlmRuntime
  const events = ctx as EventRuntime
  // 嵌套调用继续走原生 LLM 的认证、重试和其他中间件；异步作用域避免自身递归，且不串扰并发会话。
  const nested = new AsyncLocalStorage<boolean>()
  const oversizedContext = new AsyncLocalStorage<OversizedExecutionMeta>()
  const active = new Set<AbortController>()
  let enabled = false
  let disposed = false

  const wrapProvider = (original: TitleProvider): TitleProvider => {
    const generate = async (request: TitleProviderRequest): Promise<unknown> => {
      try {
        return await original.generate(request)
      } catch (error) {
        if (!enabled || disposed || request?.signal?.aborted) throw error
        if (!Array.isArray(request?.messages) || request.messages.length === 0) throw error
        const maxInputBytes = parseOversizedInputLimit(error)
        if (maxInputBytes === undefined) throw error
        const targetBytes = Math.min(SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES, maxInputBytes)
        const automatic = original.automatic
        const anchor = automatic === 'all-prompts' && request.currentTitle?.source.kind === 'provider'
          ? request.currentTitle.title
          : undefined
        const selectedSource = automatic === 'first-prompt'
          ? request.messages.slice(0, 1)
          : request.messages
        const condensed = condenseOversizedSessionTitleMessages(selectedSource, targetBytes, anchor)
        if (condensed === undefined) throw error

        const before = native.titles.get(request.session)
        const retryController = new AbortController()
        active.add(retryController)
        const signal = request.signal === undefined
          ? retryController.signal
          : AbortSignal.any([retryController.signal, request.signal])
        const first = selectedSource[0]
        const meta: OversizedExecutionMeta = {
          truncated: condensed.truncated,
          ...(first === undefined ? {} : { originalFirst: first }),
        }
        try {
          signal.throwIfAborted()
          return await oversizedContext.run(meta, () => original.generate({
            ...request,
            messages: condensed.messages,
            signal,
          }))
        } catch (retryError) {
          // 超长摘要重试的兜底归外层统一维护：使用重入前捕获的 before 修订，
          // 既覆盖槽位解析/prepareCall/llm 流失败，也不会误覆盖准备期间写入的更新兜底。
          if (!retryController.signal.aborted && !request.signal?.aborted && first !== undefined) {
            try {
              improveFallback(native, request.session, before, [first])
            } catch { /* 会话关闭或投影失效不能覆盖原始模型错误。 */ }
          }
          throw retryError
        } finally {
          active.delete(retryController)
        }
      }
    }
    // 使用轻量转发对象而非 Proxy/对象展开：同时兼容冻结对象（不可配置/只读 generate）与类实例私有字段 getter。
    return {
      get id() { return original.id },
      get automatic() { return original.automatic },
      generate,
    }
  }

  const disposeProviderBridge = attachTitleProviderCondenser(native.titles, wrapProvider)

  const disposeHook = events.on('llm/stream', async function* (raw, next) {
    const request = readTitleRequest(raw)
    const frame = request === undefined ? undefined : readTitleFrame(request.messages)
    if (!enabled || disposed || nested.getStore() || request === undefined || frame === undefined) {
      yield* next()
      return
    }
    const { inputs } = frame
    const session = native.sessions.get(request.sessionId)
    if (session === undefined) { yield* next(); return }
    const before = native.titles.get(session)
    const oversizedMeta = oversizedContext.getStore()
    const controller = new AbortController()
    active.add(controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(request.signal === undefined ? [] : [request.signal])])
    try {
      signal.throwIfAborted()
      const routed = await resolveNativeSessionTitleRequest(ctx, llm, request, signal)
      const title = await nested.run(true, () => generateTitle(
        llm,
        session,
        routed,
        inputs,
        frame.currentTitle,
        signal,
        oversizedMeta?.truncated === true,
      ))
      signal.throwIfAborted()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: title }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } catch (error) {
      // 保留真实失败与原生告警；超长摘要重试由外层按初始修订统一处理兜底，不在此处以新快照覆盖。
      if (oversizedMeta === undefined && !controller.signal.aborted && !request.signal?.aborted) {
        try { improveFallback(native, session, before, inputs) } catch { /* 会话关闭或投影失效不能覆盖原始模型错误。 */ }
      }
      throw error
    } finally { active.delete(controller) }
  }, { global: true })

  const cancel = (): void => {
    for (const controller of active) controller.abort(new Error('session title optimization disabled'))
  }
  return {
    setEnabled(value) {
      enabled = value && !disposed
      if (!enabled) cancel()
    },
    dispose() {
      if (disposed) return
      disposed = true
      enabled = false
      cancel()
      disposeProviderBridge()
      if (typeof disposeHook === 'function') disposeHook()
      nested.disable()
      oversizedContext.disable()
    },
  }
}

/**
 * 挂接宿主 `SessionTitleService` 当前与后续注册的标题提供方，仅包装 `generate()`，
 * 完整保留原生注册表、Cordis fiber 生命周期与卸载还原语义。
 */
function attachTitleProviderCondenser(
  titles: TitleServiceRuntime,
  wrapProvider: (original: TitleProvider) => TitleProvider,
): () => void {
  const wrappedRegistrations: Array<{
    readonly registration: TitleProviderRegistration
    readonly original: TitleProvider
    readonly wrapped: TitleProvider
  }> = []

  const wrapExistingRegistration = (registration: TitleProviderRegistration | undefined): void => {
    if (registration === undefined || registration.closing || typeof registration.provider?.generate !== 'function') return
    if (wrappedRegistrations.some((entry) => entry.registration === registration)) return
    const original = registration.provider
    const wrapped = wrapProvider(original)
    registration.provider = wrapped
    wrappedRegistrations.push({ registration, original, wrapped })
  }

  wrapExistingRegistration(titles.registration)

  const originalRegisterDescriptor = Object.getOwnPropertyDescriptor(titles, 'register')
  const prototypeRegister = Object.getPrototypeOf(titles)?.register
  const originalRegister = typeof originalRegisterDescriptor?.value === 'function'
    ? originalRegisterDescriptor.value as (this: TitleServiceRuntime, provider: TitleProvider) => unknown
    : typeof prototypeRegister === 'function'
      ? prototypeRegister as (this: TitleServiceRuntime, provider: TitleProvider) => unknown
      : typeof titles.register === 'function'
        ? titles.register
        : undefined
  let wrappedRegister: ((this: TitleServiceRuntime, provider: TitleProvider) => unknown) | undefined
  if (originalRegister !== undefined) {
    wrappedRegister = function (this: TitleServiceRuntime, provider: TitleProvider): unknown {
      if (provider === null || typeof provider !== 'object' || typeof provider.generate !== 'function') {
        return originalRegister.call(this, provider)
      }
      const wrapped = wrapProvider(provider)
      const disposer = originalRegister.call(this, wrapped)
      for (let i = wrappedRegistrations.length - 1; i >= 0; i -= 1) {
        if (wrappedRegistrations[i]!.registration.closing) wrappedRegistrations.splice(i, 1)
      }
      const activeRegistration = this.registration?.provider === wrapped ? this.registration : titles.registration
      if (activeRegistration !== undefined && activeRegistration.provider === wrapped) {
        wrappedRegistrations.push({ registration: activeRegistration, original: provider, wrapped })
      }
      return disposer
    }
    try {
      titles.register = wrappedRegister
    } catch {
      wrappedRegister = undefined
    }
  }

  return () => {
    // Cordis Service 读取方法时会返回新生成的 shadow method 代理，因此必须通过自有属性描述符比对。
    if (wrappedRegister !== undefined && Object.getOwnPropertyDescriptor(titles, 'register')?.value === wrappedRegister) {
      try {
        if (originalRegisterDescriptor !== undefined) Object.defineProperty(titles, 'register', originalRegisterDescriptor)
        else delete titles.register
      } catch { /* 只读宿主对象在释放时忽略还原失败。 */ }
    }
    for (const entry of wrappedRegistrations) {
      if (entry.registration.provider === entry.wrapped) {
        try { entry.registration.provider = entry.original } catch { /* 忽略已冻结注册项。 */ }
      }
    }
    wrappedRegistrations.length = 0
  }
}

function parseOversizedInputLimit(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const match = OVERSIZED_INPUT_ERROR_PATTERN.exec(message)
  if (match === null) return undefined
  const limit = Number(match[1])
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined
}

/** CLI virtual providers only carry external agent turns and have no native auxiliary text endpoint. */
export async function resolveNativeSessionTitleRequest<T extends Readonly<Record<string, unknown>> & {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: unknown
}>(
  ctx: unknown,
  llm: SessionTitleRouteLlmRuntime,
  request: T,
  signal?: AbortSignal,
): Promise<T> {
  if (fromCliProviderId(request.provider) === undefined) return request
  let selection: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined
  try {
    const service = (ctx as { get?(name: string): unknown } | undefined)?.get?.('agentDefaultModel') as {
      currentSelection?(): typeof selection
    } | undefined
    selection = service?.currentSelection?.()
  } catch { /* Minimal hosts may omit agentDefaultModel; treat as unconfigured. */ }
  const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection?.model === 'string' ? selection.model.trim() : ''
  if (!provider || !model || fromCliProviderId(provider) !== undefined) {
    throw Object.assign(new Error('Session title generation requires a configured native DSH default model or an explicit native title model.'), {
      code: 'CODINGNS_SESSION_TITLE_NATIVE_MODEL_REQUIRED',
    })
  }
  // Match DSH's native title providers by selecting the target model's lowest reasoning effort.
  const info = await llm.resolveModelInfo?.(provider, model, signal)
  signal?.throwIfAborted()
  const reasoningEffort = llm.resolveModelInfo === undefined
    ? typeof selection?.reasoningEffort === 'string' ? selection.reasoningEffort : undefined
    : info?.reasoning?.efforts[0]?.id
  const { reasoningEffort: _previousEffort, ...rest } = request
  return {
    ...rest,
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  } as unknown as T
}

/**
 * Merge the current title (and optional excerpt notice) into the system prompt so multi-turn updates
 * keep phrasing continuity unless the topic actually changes.
 */
function sessionTitleSystemPrompt(requestCurrentTitle: unknown, framedCurrentTitle?: string, excerpted = false): string {
  const parts = [SESSION_TITLE_SYSTEM_PROMPT]
  if (excerpted) parts.push(SESSION_TITLE_EXCERPT_HINT)
  const fromRequest = typeof requestCurrentTitle === 'object' && requestCurrentTitle !== null
    ? (requestCurrentTitle as { title?: unknown }).title
    : undefined
  const raw = typeof fromRequest === 'string' && fromRequest.trim() !== '' ? fromRequest : framedCurrentTitle
  const title = typeof raw === 'string' ? raw.trim() : ''
  if (title !== '') {
    parts.push(`会话当前标题是「${title}」。如果最新用户消息与它主题一致，请沿用这一措辞；只有主题确实变化时才改写。`)
  }
  return parts.join('\n')
}

/**
 * 一次生成，必要时再概括一次；不靠裁剪模型输出来满足长度。
 * 重试时保持单条 `dsh-session-title-llm` 用户消息不变、将纠偏说明并入 system，
 * 确保每条落盘的 `session/title-llm-request` 都符合 DSH V4 日志校验约束。
 */
async function generateTitle(
  llm: LlmRuntime,
  session: NativeSession,
  request: TitleRequest,
  inputs: readonly TitleInput[],
  framedCurrentTitle: string | undefined,
  signal: AbortSignal,
  excerpted = false,
): Promise<string> {
  // Support both request.currentTitle and the JSON update payload emitted by all-prompts providers.
  const baseSystem = sessionTitleSystemPrompt(request.currentTitle, framedCurrentTitle, excerpted)
  let system = baseSystem
  for (let attempt = 0; attempt < 2; attempt += 1) {
    signal.throwIfAborted()
    // The native budget also covers reasoning on the target model.
    const options = { ...request, system, messages: request.messages, signal }
    // 原生生成器在进入中间件前已记录原始请求；另记实际调用，避免日志继续显示旧提示词。
    session.append('session/title-llm-request', {
      titleProvider: SESSION_TITLE_PROVIDER_ID, messageSeqs: inputs.map((input) => input.seq),
      route: { provider: request.provider, model: request.model },
      system: options.system, messages: request.messages, maxTokens: options.maxTokens,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    })
    const text = await readStreamTitle(llm.stream(options), signal)
    const title = normalizeGeneratedSessionTitle(text)
    if (isCompleteSessionTitle(title)) return title
    const previousDraft = truncateGraphemes(stripControlSequences(text).replace(/\s+/gu, ' ').trim(), 200)
    system = [
      baseSystem,
      previousDraft
        ? `上一次生成的候选标题「${previousDraft}」过长或格式不正确。请重新概括完整主题，删除次要信息，严格遵守系统规定的长度，只返回一行纯文本标题。不要截断原标题或添加省略号。`
        : '上一次生成的候选标题为空、过长或格式不正确。请重新概括完整主题，删除次要信息，严格遵守系统规定的长度，只返回一行纯文本标题。不要截断原标题或添加省略号。',
    ].join('\n')
  }
  throw new Error('session title model did not produce a concise complete title')
}

/** 支持增量与完整块两种原生流，失败终态不接受已经输出的半截标题。 */
async function readStreamTitle(stream: AsyncIterable<Record<string, any>>, signal: AbortSignal): Promise<string> {
  const blocks = new Map<number, { text: string; delta: boolean }>()
  let stopped = false
  for await (const chunk of stream) {
    signal.throwIfAborted()
    const index = typeof chunk.index === 'number' ? chunk.index : 0
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      const previous = blocks.get(index)?.text ?? ''
      if (previous.length + chunk.text.length > 8000) throw new Error('session title model output is too large')
      blocks.set(index, { text: previous + chunk.text, delta: true })
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !blocks.get(index)?.delta) {
      if (chunk.block.text.length > 8000) throw new Error('session title model output is too large')
      blocks.set(index, { text: chunk.block.text, delta: false })
    }
    if (chunk.type === 'tool-call-delta' || chunk.type === 'block-start' && chunk.blockType === 'tool-call' || chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      throw new Error('session title model unexpectedly requested a tool')
    }
    if (chunk.type === 'finish') {
      if (chunk.reason?.kind !== 'stop') {
        const failure = chunk.reason?.failure
        throw Object.assign(new Error(failure?.message ?? `session title model finished with ${String(chunk.reason?.kind)}`), { code: failure?.code })
      }
      stopped = true
    }
  }
  signal.throwIfAborted()
  if (!stopped) throw new Error('session title model returned an incomplete stream')
  return [...blocks.entries()].sort(([left], [right]) => left - right).map(([, block]) => block.text).join('\n')
}

/** 失败时也遵守原生的修订和人工命名所有权，不批量改历史会话。 */
function improveFallback(native: TitleRuntime, session: NativeSession, before: TitleSnapshot | undefined, inputs: readonly TitleInput[]): void {
  const current = native.titles.get(session)
  const first = inputs[0]
  if (first === undefined || before?.source.kind !== 'fallback' || current?.source.kind !== 'fallback'
    || current.eventSeq !== before.eventSeq || current.messageSeqs.length !== 1 || current.messageSeqs[0] !== first.seq) return
  const title = fallbackOptimizedSessionTitle(first.text)
  if (!title || title === current.title) return
  session.append('session/title', { title, messageSeqs: [...current.messageSeqs], source: { kind: 'fallback' } })
}

function readTitleRequest(value: unknown): TitleRequest | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const request = value as Record<string, unknown>
  if (request.purpose !== 'session-title' || typeof request.provider !== 'string' || typeof request.model !== 'string'
    || typeof request.sessionId !== 'string' || !Array.isArray(request.messages)) return undefined
  return request as unknown as TitleRequest
}

function isTitleInputList(value: unknown): value is readonly TitleInput[] {
  return Array.isArray(value) && value.length > 0
    && value.every((input) => Number.isSafeInteger(input?.seq) && input.seq >= 0 && typeof input.text === 'string')
}

/** Recognize verified native title frames (first-prompt array and all-prompts update object). */
function readTitleFrame(messages: readonly Record<string, any>[]): TitleFrame | undefined {
  const text = messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .find((block) => block?.type === 'text' && typeof block.text === 'string'
      && (block.text.startsWith(GENERATE_SESSION_TITLE_PREFIX) || block.text.startsWith(UPDATE_SESSION_TITLE_PREFIX)))?.text
  if (typeof text !== 'string') return undefined
  try {
    if (text.startsWith(GENERATE_SESSION_TITLE_PREFIX)) {
      const inputs: unknown = JSON.parse(text.slice(GENERATE_SESSION_TITLE_PREFIX.length))
      return isTitleInputList(inputs) ? { inputs } : undefined
    }
    const payload: unknown = JSON.parse(text.slice(UPDATE_SESSION_TITLE_PREFIX.length))
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
    const record = payload as { currentTitle?: unknown; messages?: unknown }
    if (!isTitleInputList(record.messages)) return undefined
    const currentTitle = typeof record.currentTitle === 'string' && record.currentTitle.trim() !== ''
      ? record.currentTitle.trim()
      : undefined
    return currentTitle === undefined ? { inputs: record.messages } : { inputs: record.messages, currentTitle }
  } catch { return undefined }
}
