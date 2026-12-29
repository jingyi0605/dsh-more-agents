import { extractDelegationTitle } from './delegation-instruction.js'

/** 与当前 DSH 默认接纳上限一致，避免模型生成后再次被宿主按字节切断。 */
export const SESSION_TITLE_MAX_BYTES = 80
export const SESSION_TITLE_MAX_CJK_CHARACTERS = 24
/** DSH 原生首消息标题插件的默认封装输入字节上限（超过会被直接拒绝而不截断）。 */
export const DSH_SESSION_TITLE_MAX_INPUT_BYTES = 4096
/** 超长首条消息摘要封装后的最大 UTF-8 字节预算，稳妥低于 4096 字节上限。 */
export const SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES = 3584
export const GENERATE_SESSION_TITLE_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
export const UPDATE_SESSION_TITLE_PREFIX = 'Update the session title from this JSON object:\n'
export const SESSION_TITLE_EXCERPT_HINT = '用户消息较长，以上仅保留开头与结尾的关键摘要，请据此概括整体主题，不要把省略标记写进标题。'
const OVERSIZED_EXCERPT_SEPARATOR = '\n...[omitted]...\n'
const CONTROL_OR_INVISIBLE_PATTERN = /[\r\n\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/u
const encoder = new TextEncoder()
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export interface SessionTitlePromptMessage {
  readonly seq: number
  readonly text: string
}

export interface CondensedSessionTitleInput {
  readonly text: string
  readonly framed: string
  readonly truncated: boolean
}

export interface CondensedSessionTitleMessagesResult {
  readonly messages: readonly SessionTitlePromptMessage[]
  readonly truncated: boolean
}

/** 长度是上限而不是凑字数要求；完整动作、对象和关键版本优先。 */
export const SESSION_TITLE_SYSTEM_PROMPT = [
  '根据提供的用户消息，为编程助理会话概括一个完整、简短、自然的主题标题。',
  '使用用户消息的语言，只返回一行纯文本标题，不返回解释、引号、Markdown 或代码。',
  '保留核心动作、对象和必要的技术名称、版本号；不要添加消息里没有的事实。',
  '去掉“请帮我”“目前”“为什么”等开场语，不复制原文开头，不在半句话或术语中间截断。',
  '中文通常为 12～24 字，简单主题可以更短；英文通常为 5～10 个词，最多 64 个字符。',
  '标题的 UTF-8 编码最多 80 字节，中英混排也遵守此上限；较长时重新概括，不用省略号代替概括。',
].join('\n')

/** 构造与 DSH 原生首消息标题请求一致的 JSON 封装文本。 */
export function formatGenerateSessionTitleInput(messages: readonly SessionTitlePromptMessage[]): string {
  return `${GENERATE_SESSION_TITLE_PREFIX}${JSON.stringify(messages)}`
}

/** 构造与 DSH 原生标题提供方一致的 JSON 封装文本（含可选 currentTitle）。 */
export function formatSessionTitlePromptFrame(
  messages: readonly SessionTitlePromptMessage[],
  currentTitle?: string,
): string {
  if (currentTitle !== undefined) {
    return `${UPDATE_SESSION_TITLE_PREFIX}${JSON.stringify({ currentTitle, messages })}`
  }
  return formatGenerateSessionTitleInput(messages)
}

/** 判断单条首消息按 DSH 原生 JSON 封装后是否超过字节上限（大文本走 O(1) 长度下界短路）。 */
export function isOversizedSessionTitleInput(
  seq: number,
  text: string,
  maxInputBytes = DSH_SESSION_TITLE_MAX_INPUT_BYTES,
): boolean {
  const shellBytes = utf8ByteLength(formatGenerateSessionTitleInput([{ seq, text: '' }]))
  if (text.length > maxInputBytes - shellBytes) return true
  return utf8ByteLength(formatGenerateSessionTitleInput([{ seq, text }])) > maxInputBytes
}

/**
 * 为超过 DSH 字节上限的单条首消息生成紧凑摘要输入：
 * 1. 先剥离 CodingNS 委派协议外壳，还原真实任务文本；
 * 2. 清理终端控制字符并规整空白；
 * 3. 若仍在预算内则保留全文，否则按头 70% + 尾 30% 在安全字素（含国旗、ZWJ 组合与合成音标）
 *    与换行/词边界截断，并严格按 JSON 转义后的最终 UTF-8 字节数控制上限。
 */
export function condenseOversizedSessionTitleInput(
  input: string,
  seq: number,
  maxFramedBytes = SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES,
): CondensedSessionTitleInput | undefined {
  const shellBytes = utf8ByteLength(formatGenerateSessionTitleInput([{ seq, text: '' }]))
  const contentBudget = maxFramedBytes - shellBytes
  if (contentBudget <= 0) return undefined
  const condensed = condenseTextToJsonByteBudget(input, contentBudget)
  if (condensed === undefined) return undefined
  const framed = formatGenerateSessionTitleInput([{ seq, text: condensed.text }])
  if (utf8ByteLength(framed) > maxFramedBytes) return undefined
  return { text: condensed.text, framed, truncated: condensed.truncated }
}

/**
 * 为被 DSH 拒绝的超长标题请求（`first-prompt` 单条或 `all-prompts` 多条）构造满足
 * `maxFramedBytes` 预算的消息列表，保留原始 seq 顺序与首/末消息语义。
 */
export function condenseOversizedSessionTitleMessages(
  messages: readonly SessionTitlePromptMessage[],
  maxFramedBytes = SESSION_TITLE_CONDENSED_FRAME_MAX_BYTES,
  currentTitle?: string,
): CondensedSessionTitleMessagesResult | undefined {
  if (messages.length === 0) return undefined
  if (messages.length === 1) {
    const first = messages[0]!
    const shellBytes = utf8ByteLength(formatSessionTitlePromptFrame([{ seq: first.seq, text: '' }], currentTitle))
    const contentBudget = maxFramedBytes - shellBytes
    if (contentBudget <= 0) return undefined
    const condensed = condenseTextToJsonByteBudget(first.text, contentBudget)
    if (condensed === undefined) return undefined
    const result = [{ seq: first.seq, text: condensed.text }]
    if (utf8ByteLength(formatSessionTitlePromptFrame(result, currentTitle)) > maxFramedBytes) return undefined
    return { messages: result, truncated: condensed.truncated }
  }

  const first = messages[0]!
  const last = messages.at(-1)!
  const pairShellBytes = utf8ByteLength(formatSessionTitlePromptFrame([
    { seq: first.seq, text: '' },
    { seq: last.seq, text: '' },
  ], currentTitle))
  const pairBudget = maxFramedBytes - pairShellBytes
  if (pairBudget < 48) {
    // 预算极紧时至少保留最新一条（或首条）有效消息，保证仍低于上限。
    for (const candidate of [last, first]) {
      const single = condenseOversizedSessionTitleMessages([candidate], maxFramedBytes, currentTitle)
      if (single !== undefined) return { messages: single.messages, truncated: true }
    }
    return undefined
  }

  // 先为首条与最新一条分配预算（若其中一条较短，把富余预算让给另一条），再用剩余预算按从新到旧填充中间消息。
  const baseFirstBudget = Math.floor(pairBudget * 0.45)
  const baseLastBudget = pairBudget - baseFirstBudget
  const firstShortBytes = first.text.length <= baseFirstBudget ? jsonInnerUtf8Bytes(first.text) : baseFirstBudget + 1
  const lastShortBytes = last.text.length <= baseLastBudget ? jsonInnerUtf8Bytes(last.text) : baseLastBudget + 1
  const firstBudget = lastShortBytes < baseLastBudget ? pairBudget - lastShortBytes : baseFirstBudget
  const lastBudget = firstShortBytes < baseFirstBudget ? pairBudget - firstShortBytes : baseLastBudget
  const condensedFirst = condenseTextToJsonByteBudget(first.text, firstBudget)
  const condensedLast = condenseTextToJsonByteBudget(last.text, lastBudget)
  if (condensedFirst === undefined && condensedLast === undefined) return undefined

  const selected: SessionTitlePromptMessage[] = []
  let truncated = false
  if (condensedFirst !== undefined) {
    selected.push({ seq: first.seq, text: condensedFirst.text })
    truncated ||= condensedFirst.truncated
  } else {
    truncated = true
  }
  if (condensedLast !== undefined) {
    selected.push({ seq: last.seq, text: condensedLast.text })
    truncated ||= condensedLast.truncated
  } else {
    truncated = true
  }

  if (messages.length > 2) {
    const middle: SessionTitlePromptMessage[] = []
    for (let i = messages.length - 2; i >= 1; i -= 1) {
      const item = messages[i]!
      const remaining = maxFramedBytes - utf8ByteLength(formatSessionTitlePromptFrame([
        ...(condensedFirst ? [selected[0]!] : []),
        ...middle,
        { seq: item.seq, text: '' },
        ...(condensedLast ? [selected.at(-1)!] : []),
      ], currentTitle))
      if (remaining < 32) {
        truncated = true
        break
      }
      const next = condenseTextToJsonByteBudget(item.text, remaining)
      if (next === undefined) {
        truncated = true
        continue
      }
      middle.unshift({ seq: item.seq, text: next.text })
      truncated ||= next.truncated
    }
    const merged = [
      ...(condensedFirst ? [selected[0]!] : []),
      ...middle,
      ...(condensedLast ? [selected.at(-1)!] : []),
    ]
    if (utf8ByteLength(formatSessionTitlePromptFrame(merged, currentTitle)) <= maxFramedBytes) {
      return { messages: merged, truncated: truncated || merged.length < messages.length }
    }
  }

  if (utf8ByteLength(formatSessionTitlePromptFrame(selected, currentTitle)) > maxFramedBytes) return undefined
  return { messages: selected, truncated: truncated || selected.length < messages.length }
}

/** 清理模型输出的外层包装与不可见/控制字符；多行解释留给校验拒绝，不拼接成标题。 */
export function normalizeGeneratedSessionTitle(value: string): string {
  return stripControlSequences(value)
    .trim()
    .replace(/^(?:标题|Title)\s*[:：]\s*/iu, '')
    .replace(/^(?:"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|`([^`\n]+)`)$/u, '$1$2$3$4')
    .trim()
}

/** 同时检查可读长度、可见字符与宿主字节预算，防止版本号、中文、不可见字符和 emoji 异常入库。 */
export function isCompleteSessionTitle(value: string): boolean {
  if (!value || CONTROL_OR_INVISIBLE_PATTERN.test(value) || /(?:[，,:：;；、]|…|\.{3})$/u.test(value)) return false
  const characters = [...value]
  const cjk = value.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0
  return characters.length <= 64 && cjk <= SESSION_TITLE_MAX_CJK_CHARACTERS
    && (cjk > 0 || value.split(/\s+/u).length <= 10) && encoder.encode(value).length <= SESSION_TITLE_MAX_BYTES
}

/** 失败时优先保留完整的首句/短语；无断句边界时明确标注省略，而不是伪装成完整标题。 */
export function fallbackOptimizedSessionTitle(input: string): string {
  const clean = stripControlSequences(extractDelegationTitle(input) ?? input)
    .replace(/\s+/gu, ' ').trim()
  // 文件路径是任务对象；有后续说明时优先展示说明，只有路径时保留文件名。
  const leadingPath = /^@?(?:(["'`])([A-Za-z]:[\\/].+?)\1|([A-Za-z]:[\\/][^\s，,；;。！？!?]+))(?=$|[\s，,；;：:])/u.exec(clean)
  const path = leadingPath?.[2] ?? leadingPath?.[3]
  const description = leadingPath === null ? '' : clean.slice(leadingPath[0].length).replace(/^[\s，,；;：:]+/u, '')
  const text = path === undefined ? clean : description || path.split(/[\\/]/u).filter(Boolean).at(-1) || clean
  if (!text) return ''
  if (isCompleteSessionTitle(text)) return text
  // ASCII 冒号可能属于盘符、URL 或时间，不能据此把前缀当成完整短语。
  const clauses = text.match(/[^。！？!?，,；;：]+[。！？!?，,；;：]?/gu) ?? []
  let complete = ''
  let prefix = ''
  for (const clause of clauses) {
    prefix += clause
    const candidate = prefix.replace(/[。！？!?，,；;：]$/u, '').trim()
    if (!isCompleteSessionTitle(candidate)) break
    // 最后一个片段没有标点时不是可信的断句边界。
    if (/[。！？!?，,；;：]$/u.test(prefix)) complete = candidate
  }
  if (complete) return complete
  let bounded = ''
  for (const { segment: character } of graphemes.segment(text)) {
    if (!isCompleteSessionTitle(`${bounded}${character}x`) || encoder.encode(`${bounded}${character}…`).length > SESSION_TITLE_MAX_BYTES) break
    bounded += character
  }
  // 英文或技术名称优先退回词边界；中文没有可靠分词时保留尽可能多的信息并显示省略。
  const wordBoundary = bounded.lastIndexOf(' ')
  if (wordBoundary > bounded.length / 2) bounded = bounded.slice(0, wordBoundary)
  return `${bounded.replace(/[\s，,；;：:、]+$/u, '')}…`
}

export function stripControlSequences(input: string): string {
  return input
    .replace(/(?:\u001b\]|\u009d)(?:(?!\u0007|\u001b\\)[\s\S])*(?:\u0007|\u001b\\|$)/gu, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\u001b[@-_]/gu, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/gu, '')
}

function condenseTextToJsonByteBudget(
  input: string,
  contentBudget: number,
): { readonly text: string; readonly truncated: boolean } | undefined {
  if (contentBudget <= 0) return undefined
  const source = extractDelegationTitle(input) ?? input
  const cleaned = sanitizeTitleSourceText(source)
  if (!cleaned) return undefined

  // 每个 UTF-16 码元在 JSON 字符串内至少占 1 字节；超出时跳过整段 JSON.stringify 分配。
  if (cleaned.length <= contentBudget && jsonInnerUtf8Bytes(cleaned) <= contentBudget) {
    return { text: cleaned, truncated: false }
  }

  const separatorBytes = jsonInnerUtf8Bytes(OVERSIZED_EXCERPT_SEPARATOR)
  if (contentBudget <= separatorBytes + 16) {
    const headOnly = trimTrailingWhitespaceGraphemes(sliceHeadByJsonBytes(cleaned, contentBudget).text)
    return headOnly ? { text: headOnly, truncated: true } : undefined
  }

  const available = contentBudget - separatorBytes
  const headBudget = Math.floor(available * 0.7)
  const tailBudget = available - headBudget

  const headSlice = sliceHeadByJsonBytes(cleaned, headBudget)
  const remaining = cleaned.slice(headSlice.endOffset)
  const head = trimTrailingWhitespaceGraphemes(trimToCleanHeadBoundary(headSlice.text))
  const tailRaw = remaining ? sliceTailByJsonBytes(remaining, tailBudget) : ''
  const tail = tailRaw ? trimLeadingWhitespaceGraphemes(trimToCleanTailBoundary(tailRaw)) : ''

  const text = head && tail
    ? `${head}${OVERSIZED_EXCERPT_SEPARATOR}${tail}`
    : (head || tail)
  if (!text || jsonInnerUtf8Bytes(text) > contentBudget) return undefined
  return { text, truncated: true }
}

function sanitizeTitleSourceText(input: string): string {
  return stripControlSequences(input)
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t\f\v]+(\p{M})?/gu, (_match, mark: string | undefined) => (mark === undefined ? ' ' : ` ${mark}`))
    .replace(/ \n/gu, '\n')
    .replace(/\n (?!\p{M})/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .replace(/^(?:\n| (?!\p{M}))+/u, '')
    .replace(/[\n ]+$/u, '')
}

function utf8ByteLength(value: string): number {
  return encoder.encode(value).length
}

function jsonInnerUtf8Bytes(value: string): number {
  return utf8ByteLength(JSON.stringify(value)) - 2
}

function isRegionalIndicator(codePoint: number): boolean {
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff
}

/** 截取不超过 maxCodeUnits 的前缀，避免把 UTF-16 代理对切开，同时让超大文本保持 O(budget) 复杂度。 */
function safePrefixWindow(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text
  let end = maxCodeUnits
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function sliceHeadByJsonBytes(text: string, maxBytes: number): { readonly text: string; readonly endOffset: number } {
  const window = safePrefixWindow(text, maxBytes + 64)
  let used = 0
  let endOffset = 0
  for (const { segment, index } of graphemes.segment(window)) {
    const cost = jsonInnerUtf8Bytes(segment)
    if (used + cost > maxBytes) break
    used += cost
    endOffset = index + segment.length
  }
  return { text: window.slice(0, endOffset), endOffset }
}

/**
 * 在 O(budget) 窗口内从尾部按 JSON 转义字节截取，同时通过代理对、区域指示符奇偶配对（如国旗 🇨🇦）
 * 与 ZWJ/组合字符边界对齐，确保不会在尾部截出错配的字素簇。
 */
function sliceTailByJsonBytes(text: string, maxBytes: number): string {
  let windowStart = Math.max(0, text.length - (maxBytes + 64))
  if (windowStart > 0) {
    // 1. 不切开 UTF-16 代理对
    const code = text.charCodeAt(windowStart)
    if (code >= 0xdc00 && code <= 0xdfff) windowStart += 1
    // 2. 落在连续区域指示符（国旗）内部时，按前面连续个数奇偶对齐到配对起点
    const cp = text.codePointAt(windowStart)
    if (cp !== undefined && isRegionalIndicator(cp)) {
      let preceding = 0
      let cursor = windowStart
      while (cursor >= 2) {
        const prev = text.codePointAt(cursor - 2)
        if (prev !== undefined && isRegionalIndicator(prev)) {
          preceding += 1
          cursor -= 2
        } else {
          break
        }
      }
      if (preceding % 2 === 1) windowStart += 2
    }
    // 3. 跳过紧贴起点的 ZWJ，避免 Intl.Segmenter 把它单独切作第一段而残留半截组合序列
    while (windowStart < text.length && text.charCodeAt(windowStart) === 0x200d) {
      windowStart += 1
    }
  }

  const window = text.slice(windowStart)
  const segments = [...graphemes.segment(window)]
  // 窗口起点不在原文头部时丢弃首个可能被半截切中的字素簇，保证剩余每一段都位于原文真实字素边界。
  const firstSafeIndex = windowStart > 0 && segments.length > 1 ? 1 : 0
  let used = 0
  let startIndex = segments.length
  for (let i = segments.length - 1; i >= firstSafeIndex; i -= 1) {
    const cost = jsonInnerUtf8Bytes(segments[i]!.segment)
    if (used + cost > maxBytes) break
    used += cost
    startIndex = i
  }
  const first = segments[startIndex]
  return first === undefined ? '' : window.slice(first.index)
}

/** 按字素边界截断文本，确保不会产生孤立 UTF-16 代理项或半截字素簇。 */
export function truncateGraphemes(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text
  let end = 0
  for (const { segment, index } of graphemes.segment(text)) {
    if (index + segment.length > maxCodeUnits) break
    end = index + segment.length
  }
  return text.slice(0, end)
}

function isPureWhitespaceGrapheme(segment: string): boolean {
  return /^\s+$/u.test(segment)
}

function trimTrailingWhitespaceGraphemes(text: string): string {
  const segments = [...graphemes.segment(text)]
  let end = segments.length
  while (end > 0 && isPureWhitespaceGrapheme(segments[end - 1]!.segment)) end -= 1
  if (end === segments.length) return text
  const last = segments[end - 1]
  return last === undefined ? '' : text.slice(0, last.index + last.segment.length)
}

function trimLeadingWhitespaceGraphemes(text: string): string {
  const segments = [...graphemes.segment(text)]
  let start = 0
  while (start < segments.length && isPureWhitespaceGrapheme(segments[start]!.segment)) start += 1
  if (start === 0) return text
  const first = segments[start]
  return first === undefined ? '' : text.slice(first.index)
}

function trimToCleanHeadBoundary(text: string): string {
  const minKeep = Math.floor(text.length * 0.85)
  const segments = [...graphemes.segment(text)]
  let lastSpace = -1
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const item = segments[i]!
    if (item.index < minKeep) break
    if (item.segment === '\n') return text.slice(0, item.index)
    if (lastSpace < 0 && isPureWhitespaceGrapheme(item.segment)) lastSpace = item.index
  }
  return lastSpace >= minKeep ? text.slice(0, lastSpace) : text
}

function trimToCleanTailBoundary(text: string): string {
  const maxDrop = Math.floor(text.length * 0.15)
  const segments = [...graphemes.segment(text)]
  let firstSpaceEnd = -1
  for (const item of segments) {
    if (item.index > maxDrop) break
    const after = item.index + item.segment.length
    if (item.segment === '\n') return text.slice(after)
    if (firstSpaceEnd < 0 && isPureWhitespaceGrapheme(item.segment)) firstSpaceEnd = after
  }
  return firstSpaceEnd >= 0 ? text.slice(firstSpaceEnd) : text
}
