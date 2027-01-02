/**
 * WorkBuddy 会话级自动网页登录契约（脱敏，绝不包含 token、cookie 或密钥）。
 *
 * Host 在 `session/new` / `session/load` 命中未登录（-32000 Authentication required）时
 * 自动触发 ACP `authenticate` 并维护状态机；Client 通过 `cli/workbuddy/login/*` RPC
 * 读取状态、取消登录或切换登录方式重新发起链接。
 */

export const WORKBUDDY_LOGIN_METHOD_IDS = ['internal', 'external', 'iOA', 'selfhosted'] as const
export type WorkBuddyLoginMethodId = typeof WORKBUDDY_LOGIN_METHOD_IDS[number]

export type WorkBuddyLoginStatus =
  | 'idle'
  | 'starting'
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export interface WorkBuddyLoginState {
  readonly sessionId: string
  readonly status: WorkBuddyLoginStatus
  readonly methodId: WorkBuddyLoginMethodId
  /** 只允许合法的 http:/https: URL；缺失或校验失败时为 null。 */
  readonly authUrl: string | null
  /** Host 是否已尝试在本机自动打开系统浏览器。远程访问或打开失败时为 false。 */
  readonly browserAutoOpened: boolean
  /** 是否有活跃回合正在等待本次登录完成后自动续跑；standalone 重登时为 false。 */
  readonly willContinueSession?: boolean
  readonly startedAt: string | null
  readonly updatedAt: string
  /** 脱敏且简洁的错误说明；不包含令牌、Cookie 或密钥。 */
  readonly error?: string
  readonly availableMethods: readonly WorkBuddyLoginMethodId[]
}

export interface WorkBuddyLoginStatusRequest {
  readonly sessionId: string
}

export interface WorkBuddyLoginCancelRequest {
  readonly sessionId: string
}

export interface WorkBuddyLoginRestartRequest {
  readonly sessionId: string
  readonly methodId?: WorkBuddyLoginMethodId
}

export function isWorkBuddyLoginMethodId(value: unknown): value is WorkBuddyLoginMethodId {
  return typeof value === 'string' && (WORKBUDDY_LOGIN_METHOD_IDS as readonly string[]).includes(value)
}

/**
 * 严格校验 WorkBuddy 登录链接，仅接受无控制字符的合法 http:/https: URL，
 * 同时保留原始查询参数编码以免破坏带签名 OAuth 链接。
 */
export function sanitizeWorkBuddyAuthUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 4_096) return null
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    return null
  }
  return trimmed
}
