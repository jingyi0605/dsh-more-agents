/**
 * PeerHost HTTP 数据面唯一白名单：发送端代理与目标 LAN 的 Bearer 鉴权共用。
 * 路由命中只表示允许使用 Host 票据；目标端仍必须验证签名、有效期与撤销状态。
 */
export const PEER_HOST_HTTP_PROXY_RULES = [
  { prefix: '/api/codingns/host/status', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/nativeLocal', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/native', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/nativeStream', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/nativeStreamOpen', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/nativeStreamNext', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/nativeStreamClose', methods: ['POST'] },
  // Spec024: 跨 Host 调用 Agent 所需的受控工作区执行、锚点、会话注册与反向工具中转端点。
  { prefix: '/api/codingns/peerHost/listCrossHostBindings', methods: ['POST'], exact: true },
  { prefix: '/api/codingns/peerHost/ensureWorkspaceAnchor', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/workspaceTool', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/registerCrossHostSession', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/unregisterCrossHostSession', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/toolRelayPull', methods: ['POST'] },
  { prefix: '/api/codingns/peerHost/toolRelayReply', methods: ['POST'] },
  // 工作区内的插件 RPC 和 Shell 状态都必须使用目标 Host 的登录态。
  { prefix: '/api/codingns/archiveTimestamps/list', methods: ['POST'], exact: true },
  { prefix: '/api/codingns/cli', methods: ['POST'] },
  { prefix: '/api/codingns/git', methods: ['POST'] },
  { prefix: '/api/codingns/debug', methods: ['POST'] },
  { prefix: '/api/codingns/fileManagement', methods: ['POST'] },
  { prefix: '/api/codingns/terminal/status', methods: ['POST'] },
  { prefix: '/api/workspaces', methods: ['GET'] },
  { prefix: '/api/sessions', methods: ['GET', 'POST'] },
  { prefix: '/api/file-tree', methods: ['GET'] },
  { prefix: '/api/files', methods: ['GET', 'PUT', 'POST'] },
  { prefix: '/api/session.export', methods: ['GET', 'HEAD'], exact: true },
  { prefix: '/api/git', methods: ['GET', 'POST'] },
  { prefix: '/api/terminal', methods: ['GET', 'POST'] },
  { prefix: '/api/right-tools', methods: ['GET', 'POST'] },
] as const

const FORBIDDEN_PERCENT_BYTES = new Set([0x23, 0x2e, 0x2f, 0x3f, 0x5c, 0x7f])

/**
 * 严格校验 HTTP 路径已处于规范形态，拒绝路径穿越、重复斜杠、反斜杠、
 * 控制字符与关键字符的百分号编码变体（`%2e`/`%2f`/`%5c` 等）。
 */
export function isCanonicalHttpPath(
  path: string,
  options: { readonly allowTrailingSlash?: boolean } = {},
): boolean {
  if (typeof path !== 'string' || !path.startsWith('/')) return false
  if (/[\u0000-\u001F\u007F\s]/u.test(path)) return false
  if (path.includes('\\') || path.includes('?') || path.includes('#') || path.includes('//')) return false
  if (path !== '/' && path.endsWith('/') && options.allowTrailingSlash !== true) return false
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] !== '%') continue
    const hex = path.slice(index + 1, index + 3)
    if (!/^[0-9A-Fa-f]{2}$/u.test(hex)) return false
    const code = Number.parseInt(hex, 16)
    if (code <= 0x1f || FORBIDDEN_PERCENT_BYTES.has(code)) return false
    index += 2
  }
  if (path === '/') return true
  const body = path.endsWith('/') ? path.slice(1, -1) : path.slice(1)
  for (const segment of body.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return false
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || /[\u0000-\u001F\u007F]/u.test(decoded)) {
      return false
    }
  }
  return true
}

/** 按完整路径段匹配，不能让 debug-admin 等相似前缀或路径穿越借用授权。 */
export function isPeerHostHttpRoute(method: string, path: string): boolean {
  if (!isCanonicalHttpPath(path)) return false
  // Installation changes are local settings operations, not delegated workspace RPCs.
  if (path === '/api/codingns/cli/management' || path.startsWith('/api/codingns/cli/management/')) return false
  const route = PEER_HOST_HTTP_PROXY_RULES.find(candidate => ('exact' in candidate && candidate.exact === true)
    ? path === candidate.prefix
    : path === candidate.prefix || path.startsWith(`${candidate.prefix}/`))
  return route !== undefined && (route.methods as readonly string[]).includes(method.toUpperCase())
}
