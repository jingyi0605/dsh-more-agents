import { spawn as nodeSpawn, type spawn } from 'node:child_process'
import { existsSync, type readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  WORKBUDDY_LOGIN_METHOD_IDS,
  isWorkBuddyLoginMethodId,
  sanitizeWorkBuddyAuthUrl,
  type WorkBuddyLoginMethodId,
} from '../../shared/contracts/workbuddy-login.js'
import { JsonRpcRequestError, type JsonRpcMessage } from './json-rpc-process.js'

/**
 * 传给 WorkBuddy CLI 子进程的抑制值。
 * CLI 的 UrlUtils.openUrl(url) 会优先执行 process.env.BROWSER；使用不可执行的
 * 占位名可阻止 CLI 失控自行弹窗，使其记录日志并直接继续轮询登录结果。
 */
export const WORKBUDDY_SUPPRESSED_BROWSER_VALUE = 'codingns-workbuddy-browser-disabled'

/** 与 WorkBuddy CLI 内置的 5 分钟 token 轮询上限对齐。 */
export const WORKBUDDY_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000

/** 登录成功后短保留状态，便于 Client 轮询感知 succeeded 后自动收起卡片。 */
export const WORKBUDDY_LOGIN_SUCCEEDED_RETENTION_MS = 10_000

/** 重启或切换登录方式时，RPC 等待新 authUrl 就绪的上限（不会阻塞 5 分钟）。 */
export const WORKBUDDY_LOGIN_RESTART_WAIT_MS = 15_000

const WORKBUDDY_AUTH_FILENAME = 'workbuddy-desktop.info'
const WORKBUDDY_AUTH_MARKERS = [
  WORKBUDDY_AUTH_FILENAME,
  `${WORKBUDDY_AUTH_FILENAME}.migrated`,
  `${WORKBUDDY_AUTH_FILENAME}.logged-out`,
] as const

const INTERNATIONAL_ENDPOINTS = ['workbuddy.ai', 'codebuddy.ai', 'staging-codebuddy.tencent.com'] as const
const INTERNAL_ENDPOINTS = ['workbuddy.cn', 'codebuddy.cn', 'copilot.tencent.com'] as const

/** 旧版 WorkBuddy 认证文件路径（5.13.2 之前未迁移时的默认位置）。 */
export function workBuddyLegacyAuthFileForHome(
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return join(home, 'AppData/Local/CodeBuddyExtension/Data/Public/auth', WORKBUDDY_AUTH_FILENAME)
  if (platform === 'darwin') return join(home, 'Library/Application Support/CodeBuddyExtension/Data/Public/auth', WORKBUDDY_AUTH_FILENAME)
  return join(home, '.local/share/CodeBuddyExtension/Data/Public/auth', WORKBUDDY_AUTH_FILENAME)
}

/**
 * WorkBuddy 5.13.2+ 认证路径对齐：
 * 当 `<configRoot>/auth/workbuddy-desktop.info`、`.migrated` 或 `.logged-out`
 * 任一存在时，返回新路径 `<configRoot>/auth/workbuddy-desktop.info`；否则返回
 * undefined，由调用方保留兼容旧路径。
 */
export function resolveWorkBuddyAuthFilePath(
  configRoot: string,
  checkExists: (path: string) => boolean = existsSync,
): string | undefined {
  const authDir = join(configRoot, 'auth')
  const hasMigratedOrPresent = WORKBUDDY_AUTH_MARKERS.some((name) => checkExists(join(authDir, name)))
  return hasMigratedOrPresent ? join(authDir, WORKBUDDY_AUTH_FILENAME) : undefined
}

/**
 * 解析订阅读取等只读场景使用的 WorkBuddy 认证候选文件列表。
 * 优先级：显式 `CODEBUDDY_AUTH_FILE_PATH` > 5.13.2+ 新路径（任一标记存在） > 旧路径。
 */
export function resolveWorkBuddyAuthCandidates(
  home: string,
  configRoot: string,
  platform: NodeJS.Platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  checkExists: (path: string) => boolean = existsSync,
): readonly string[] {
  const explicit = environment.CODEBUDDY_AUTH_FILE_PATH?.trim()
  if (explicit) return [explicit]
  const migrated = resolveWorkBuddyAuthFilePath(configRoot, checkExists)
  if (migrated !== undefined) return [migrated]
  return [workBuddyLegacyAuthFileForHome(home, platform)]
}

/** 识别 WorkBuddy ACP `session/new` / `session/load` 返回的未登录错误。 */
export function isWorkBuddyAuthRequiredError(error: unknown): boolean {
  if (error instanceof JsonRpcRequestError) {
    if (error.code !== -32000) return false
    const category = isPlainRecord(error.data) ? error.data.category : undefined
    return category === 'auth' || /authentication required/iu.test(error.message)
  }
  if (!isPlainRecord(error)) return false
  if (error.code !== -32000) return false
  const category = isPlainRecord(error.data) ? error.data.category : undefined
  const message = typeof error.message === 'string' ? error.message : ''
  return category === 'auth' || /authentication required/iu.test(message)
}

/** 从 ACP `initialize` 响应解析并过滤可用的 WorkBuddy 登录方式。 */
export function extractWorkBuddyAuthMethods(initializeResult: unknown): readonly WorkBuddyLoginMethodId[] {
  if (!isPlainRecord(initializeResult) || !Array.isArray(initializeResult.authMethods)) return []
  const methods: WorkBuddyLoginMethodId[] = []
  for (const item of initializeResult.authMethods) {
    const rawId = typeof item === 'string'
      ? item
      : isPlainRecord(item) && typeof item.id === 'string' ? item.id : undefined
    if (rawId !== undefined && isWorkBuddyLoginMethodId(rawId) && !methods.includes(rawId)) {
      methods.push(rawId)
    }
  }
  return methods
}

/** 从 `_codebuddy.ai/authUrl` 扩展通知中提取并校验合法登录链接。 */
export function extractWorkBuddyAuthUrl(message: JsonRpcMessage): string | null {
  if (message.method !== '_codebuddy.ai/authUrl') return null
  if (!isPlainRecord(message.params)) return null
  return sanitizeWorkBuddyAuthUrl(message.params.authUrl)
}

/**
 * 从 WorkBuddy 产品配置 / 快照推断默认登录方式：
 * 国际站（workbuddy.ai / codebuddy.ai 等）默认 `external`，其余默认 `internal`。
 */
export function inferWorkBuddyDefaultLoginMethod(
  productPaths: readonly string[],
  readFile: typeof readFileSync,
  availableMethods: readonly WorkBuddyLoginMethodId[] = [],
): WorkBuddyLoginMethodId {
  let inferred: WorkBuddyLoginMethodId = 'internal'
  for (const path of productPaths) {
    let parsed: unknown
    try {
      parsed = JSON.parse(String(readFile(path, 'utf8')).replace(/^\uFEFF/u, ''))
    } catch {
      continue
    }
    const endpoint = extractProductEndpoint(parsed)
    if (endpoint === undefined) continue
    const lower = endpoint.toLowerCase()
    if (INTERNATIONAL_ENDPOINTS.some((domain) => lower.includes(domain))) {
      inferred = 'external'
      break
    }
    if (INTERNAL_ENDPOINTS.some((domain) => lower.includes(domain))) {
      inferred = 'internal'
      break
    }
  }
  if (availableMethods.length > 0 && !availableMethods.includes(inferred)) {
    return availableMethods[0]!
  }
  return inferred
}

/** 兜底的登录方式清单（initialize 未返回 authMethods 时使用）。 */
export function fallbackWorkBuddyAuthMethods(methods: readonly WorkBuddyLoginMethodId[]): readonly WorkBuddyLoginMethodId[] {
  return methods.length > 0 ? methods : WORKBUDDY_LOGIN_METHOD_IDS
}

/** 脱敏登录错误信息，避免令牌、Cookie、密钥或控制字符进入 Client 状态。 */
export function sanitizeWorkBuddyLoginError(error: unknown, fallback = 'WorkBuddy 登录失败'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
  const cleaned = stripVTControlCharacters(raw)
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[redacted]@')
    .replace(/([?&](?:access_token|refresh_token|id_token|token|code|state|secret|cookie|authorization|api_key|client_secret)=)[^&\s"'<>]+/giu, '$1[redacted]')
    .replace(/(\b(?:authorization|cookie|set-cookie|(?:x[_-])?api[_-]?key|(?:access[_-]?|refresh[_-]?|id[_-]?)?token|client[_-]?secret|passw[o]rd|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic)\s+)?[^\s,;&]+)/giu, '$1[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+|\bsk-[A-Za-z0-9_-]{12,}\b/giu, '[redacted]')
    .trim()
  return (cleaned || fallback).slice(0, 300)
}

/**
 * 安全无 shell 注入地在本机打开 http:/https: 登录链接。
 * 仅在明确允许本机弹窗时由 Host 调用；远程/PeerHost 会话必须跳过。
 */
export function openSystemBrowserUrl(
  url: string,
  options: { readonly platform?: NodeJS.Platform; readonly spawn?: typeof spawn } = {},
): Promise<boolean> {
  const validUrl = sanitizeWorkBuddyAuthUrl(url)
  if (validUrl === null) return Promise.resolve(false)
  const platform = options.platform ?? process.platform
  const runSpawn = options.spawn ?? nodeSpawn
  let command: string
  let args: string[]
  if (platform === 'win32') {
    command = 'rundll32.exe'
    args = ['url,OpenURL', validUrl]
  } else if (platform === 'darwin') {
    command = 'open'
    args = [validUrl]
  } else if (platform === 'linux') {
    command = 'xdg-open'
    args = [validUrl]
  } else {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (opened: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(opened)
    }
    const timer = setTimeout(() => finish(true), 500)
    timer.unref?.()
    try {
      const child = runSpawn(command, args, {
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      })
      if (typeof child?.once === 'function') {
        child.once('error', () => finish(false))
        child.once('spawn', () => finish(true))
      } else {
        finish(true)
      }
      child?.unref?.()
    } catch {
      finish(false)
    }
  })
}

function extractProductEndpoint(value: unknown): string | undefined {
  const records: Record<string, unknown>[] = []
  if (isPlainRecord(value)) records.push(value)
  else if (Array.isArray(value)) {
    for (const item of value) {
      if (!isPlainRecord(item)) continue
      records.push(isPlainRecord(item.data) ? item.data : item)
    }
  }
  for (const record of records) {
    if (typeof record.endpoint === 'string' && record.endpoint.trim() !== '') {
      return record.endpoint.trim()
    }
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
