import { readFileSync } from 'node:fs'
import { spawn as nodeSpawn, type spawn } from 'node:child_process'
import { resolveWorkBuddyElectronExecutable } from './codebuddy-driver.js'

export type WorkBuddyRegion = 'cn' | 'international'

export type WorkBuddyAuthInspection = 'none' | 'plaintext' | 'encrypted'

export interface WorkBuddyBillingRawResult {
  readonly origin: string
  readonly region: WorkBuddyRegion
  readonly accountName: string | null
  readonly enterprise: Record<string, unknown> | null
  readonly summary: Record<string, unknown> | null
  readonly paid: Record<string, unknown> | null
  readonly free: Record<string, unknown> | null
}

export interface WorkBuddyBillingElectronOptions {
  readonly authFiles: readonly string[]
  readonly origins: Record<WorkBuddyRegion, readonly string[]>
  readonly timeoutMs: number
  readonly homeDirectory?: string
  readonly electronPath?: string
  readonly platform?: NodeJS.Platform
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly spawn?: typeof spawn
  readonly signal?: AbortSignal
}

const MAX_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_STDERR_BYTES = 4 * 1024
const WBEF1_PREFIX = 'WBEF1\n'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function isSupportedSymV1Envelope(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  if (value.scheme !== undefined && value.scheme !== 'sym-v1') return false
  if (value.suite !== 1) return false
  return typeof value.keyId === 'string' && value.keyId !== ''
    && typeof value.nonce === 'string' && value.nonce !== ''
    && typeof value.authTag === 'string' && value.authTag !== ''
    && typeof value.ciphertext === 'string'
}

function isSupportedFieldWrapper(value: unknown): boolean {
  if (!isPlainRecord(value) || value.$wbEncrypted !== 1 || typeof value.envelope !== 'string') return false
  const raw = value.envelope
  try {
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.length === 0 || decoded.toString('base64') !== raw) return false
    const parsed = JSON.parse(decoded.toString('utf8')) as unknown
    return isSupportedSymV1Envelope(parsed)
  } catch {
    return false
  }
}

/**
 * `<1ms` 只读预检 WorkBuddy 认证文件格式：
 * - `'none'`：无有效认证元数据，调用方直接返回 `null`（绝不启动 Electron）；
 * - `'plaintext'`：存在明文 `accessToken`，可走原有 HTTP 请求路径；
 * - `'encrypted'`：命中 `WBEF1` 整文件加密或 `WBEV1` 字段加密（`sym-v1` / `suite = 1`），需走 Electron 子进程读取。
 */
export function inspectWorkBuddyAuthFiles(authFiles: readonly string[]): WorkBuddyAuthInspection {
  for (const path of authFiles) {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    if (raw.startsWith(WBEF1_PREFIX)) {
      try {
        const envelope = JSON.parse(raw.slice(WBEF1_PREFIX.length)) as unknown
        if (isSupportedSymV1Envelope(envelope)) return 'encrypted'
      } catch {
        // 损坏的整文件密文跳过并继续检查其他候选文件。
      }
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      continue
    }
    if (!isPlainRecord(parsed)) continue
    const auth = isPlainRecord(parsed.auth) ? parsed.auth : null
    const account = isPlainRecord(parsed.account) ? parsed.account : null
    const uidRaw = account?.uid ?? parsed.uid
    const domainRaw = auth?.domain ?? account?.domain
    const uidPlain = nonEmptyText(uidRaw) !== null
    const uidEncrypted = isSupportedFieldWrapper(uidRaw)
    const domainPlain = nonEmptyText(domainRaw) !== null
    const domainEncrypted = isSupportedFieldWrapper(domainRaw)
    if ((!uidPlain && !uidEncrypted) || (!domainPlain && !domainEncrypted)) continue
    const tokenValue = auth?.accessToken ?? auth?.access_token
    if (isSupportedFieldWrapper(tokenValue)) return 'encrypted'
    if (nonEmptyText(tokenValue) !== null) {
      return (uidEncrypted || domainEncrypted) ? 'encrypted' : 'plaintext'
    }
  }
  return 'none'
}

/** 为支持 Node 22 原生 fetch 代理注入 `NODE_USE_ENV_PROXY=1`，不覆盖显式 `0`。 */
export function buildWorkBuddyElectronEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' }
  const hasProxy = Object.entries(env).some(([key, value]) => /^https?_proxy$/iu.test(key) && Boolean(value?.trim()))
  const useEnvProxy = Object.entries(env).reverse().find(([key]) => key.toLowerCase() === 'node_use_env_proxy')?.[1]?.trim()
  if (hasProxy && useEnvProxy !== '0') {
    env.NODE_USE_ENV_PROXY = '1'
  }
  return env
}

/**
 * 在 WorkBuddy 自带的 Electron 子进程内存中完成只读解密和官方计费请求。
 * 密钥与明文 accessToken 绝不离开子进程，绝不写入 stdout/stderr/磁盘，也不调用 token refresh。
 */
function runWorkBuddyBillingSubprocess(): void {
  const fs = require('node:fs') as typeof import('node:fs')
  const crypto = require('node:crypto') as typeof import('node:crypto')

  const MAX_STDIN_BYTES = 64 * 1024
  const INTERNAL_DOMAINS = new Set([
    'copilot.tencent.com', 'staging-copilot.tencent.com', 'www.codebuddy.cn', 'staging.codebuddy.cn',
    'www.workbuddy.cn', 'staging.workbuddy.cn',
  ])
  const EXTERNAL_DOMAINS = new Set([
    'www.codebuddy.ai', 'codebuddy.ai', 'staging-codebuddy.tencent.com',
    'www.workbuddy.ai', 'workbuddy.ai', 'staging.workbuddy.ai',
  ])
  const ACCOUNT_STATUS_VALID = 0
  const ACCOUNT_STATUS_USED_UP = 3
  const WBEF1_PREFIX_LOCAL = 'WBEF1\n'

  const asRecord = (value: unknown): Record<string, unknown> | null => (
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  )
  const asText = (value: unknown): string | null => (
    typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  )
  const decodeCanonicalBase64 = (value: unknown): Buffer | null => {
    if (typeof value !== 'string' || value.length === 0) return null
    const buf = Buffer.from(value, 'base64')
    return buf.length > 0 && buf.toString('base64') === value ? buf : null
  }
  const lp = (value: string): Buffer => {
    const bytes = Buffer.from(value, 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(bytes.length, 0)
    return Buffer.concat([len, bytes])
  }
  const buildAad = (magic: string, keyId: string, framingByte: number, suite: number): Buffer => {
    const suiteBuf = Buffer.alloc(4)
    suiteBuf.writeUInt32BE(suite, 0)
    return Buffer.concat([
      Buffer.from('WB-AAD\0', 'ascii'),
      Buffer.from([1]),
      lp(magic),
      lp('sym-v1'),
      suiteBuf,
      lp(keyId),
      Buffer.from([framingByte]),
      Buffer.from([0]),
      Buffer.from([0]),
    ])
  }
  const decryptSymV1 = (
    envelope: unknown,
    key: Buffer,
    keyId: string,
    magic: string,
    framingByte: number,
  ): string | null => {
    const rec = asRecord(envelope)
    if (rec === null) return null
    if (rec.scheme !== undefined && rec.scheme !== 'sym-v1') return null
    if (rec.suite !== 1) return null
    if (rec.keyId !== keyId) return null
    const nonce = decodeCanonicalBase64(rec.nonce)
    const authTag = decodeCanonicalBase64(rec.authTag)
    const ciphertext = typeof rec.ciphertext === 'string'
      ? (rec.ciphertext === '' ? Buffer.alloc(0) : decodeCanonicalBase64(rec.ciphertext))
      : null
    if (nonce === null || nonce.length !== 12 || authTag === null || authTag.length !== 16 || ciphertext === null) {
      return null
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
      decipher.setAAD(buildAad(magic, keyId, framingByte, 1))
      decipher.setAuthTag(authTag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }
  const decryptField = (value: unknown, key: Buffer, keyId: string): string | null => {
    const plain = asText(value)
    if (plain !== null) return plain
    const wrapper = asRecord(value)
    if (wrapper === null || wrapper.$wbEncrypted !== 1) return null
    const envBytes = decodeCanonicalBase64(wrapper.envelope)
    if (envBytes === null) return null
    let envelope: unknown
    try {
      envelope = JSON.parse(envBytes.toString('utf8')) as unknown
    } catch {
      return null
    }
    return asText(decryptSymV1(envelope, key, keyId, 'WBEV1', 2))
  }
  const normalizeOrigin = (value: unknown): string => {
    if (typeof value !== 'string') return ''
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      url.pathname = ''
      url.search = ''
      url.hash = ''
      return url.toString().replace(/\/$/u, '')
    } catch {
      return ''
    }
  }
  const regionForDomain = (domain: string): 'cn' | 'international' | null => {
    const hostname = domain.replace(/^https?:\/\//u, '').split('/')[0]?.toLowerCase() ?? ''
    if (INTERNAL_DOMAINS.has(hostname)) return 'cn'
    if (EXTERNAL_DOMAINS.has(hostname)) return 'international'
    return null
  }
  const unwrapData = (value: Record<string, unknown> | null): Record<string, unknown> | null => {
    let current = value
    for (let i = 0; i < 3 && current !== null; i += 1) {
      const nested = asRecord(current.data ?? current.Data)
      if (nested === null) break
      current = nested
    }
    return current
  }
  const hasEnterpriseData = (value: Record<string, unknown> | null): boolean => {
    const data = unwrapData(value)
    if (data === null) return false
    const total = data.limitNum ?? data.limit_num ?? data.total
    const used = data.credit ?? data.used ?? data.usedNum
    return (total !== undefined && total !== null && Number.isFinite(Number(total)))
      || (used !== undefined && used !== null && Number.isFinite(Number(used)))
  }
  const extractSummaryPackageCodes = (value: Record<string, unknown> | null): string[] | null => {
    const data = unwrapData(value)
    if (data === null) return null
    const packages = Array.isArray(data.Packages) ? data.Packages : Array.isArray(data.packages) ? data.packages : []
    const codes: string[] = []
    for (const entry of packages) {
      const rec = asRecord(entry)
      const code = asText(rec?.PackageCode ?? rec?.packageCode ?? rec?.Code ?? rec?.code)
      if (code !== null) codes.push(code)
    }
    const planCode = asText(data.SubscriptionPackageCode ?? data.subscriptionPackageCode) ?? ''
    const planName = asText(data.SubscriptionPackageName ?? data.subscriptionPackageName ?? data.PackageName ?? data.packageName) ?? ''
    if (codes.length === 0 && planCode === '' && planName === '') return null
    return codes
  }
  const slicePeriodRange = (): Record<string, string> => {
    const now = new Date()
    const year = now.getFullYear()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    return {
      SlicePeriodStartTime: `${year}-${month}-${day} 00:00:00`,
      SlicePeriodEndTime: `${year}-${month}-${day} 23:59:59`,
    }
  }
  const writeResult = (result: unknown): void => {
    process.stdout.write(`${JSON.stringify(result)}\n`, () => {
      process.exit(0)
    })
  }
  const readStdin = (): Promise<string> => new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    process.stdin.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > MAX_STDIN_BYTES) {
        process.stdin.destroy()
        resolve('')
        return
      }
      chunks.push(buf)
    })
    process.stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.once('error', () => resolve(''))
  })

  void (async () => {
    const stdinText = await readStdin()
    let config: { authFiles?: unknown; origins?: unknown; timeoutMs?: unknown }
    try {
      config = JSON.parse(stdinText) as typeof config
    } catch {
      writeResult(null)
      return
    }
    const authFiles = Array.isArray(config.authFiles)
      ? config.authFiles.filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    const originsMap = asRecord(config.origins) ?? {}
    const timeoutMs = typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.min(config.timeoutMs, 60_000)
      : 8_000

    let storage: { loggerGet(): string }
    try {
      storage = (process as unknown as { _linkedBinding(name: string): { loggerGet(): string } })
        ._linkedBinding('electron_browser_workbuddy_storage')
    } catch {
      writeResult(null)
      return
    }

    let keyPayload: { version?: unknown; atRestSecretKey?: unknown }
    try {
      keyPayload = JSON.parse(storage.loggerGet()) as typeof keyPayload
    } catch {
      writeResult(null)
      return
    }
    let secret = keyPayload?.atRestSecretKey
    const secretBytes = typeof secret === 'string' ? Buffer.from(secret, 'base64') : Buffer.alloc(0)
    const validKey = keyPayload?.version === 1
      && secretBytes.length === 32
      && secretBytes.toString('base64') === secret
      && !secretBytes.every((byte) => byte === 0)
    secretBytes.fill(0)
    if (!validKey || typeof secret !== 'string') {
      writeResult(null)
      return
    }
    const key = crypto.createHash('sha256').update(secret, 'utf8').digest()
    secret = undefined
    keyPayload = {}
    const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)

    let resolvedAuth: {
      accessToken: string
      uid: string
      domain: string
      region: 'cn' | 'international'
      enterpriseId: string | null
      tenantId: string | null
      accountName: string | null
    } | null = null

    try {
      for (const filePath of authFiles) {
        let raw: string
        try {
          raw = fs.readFileSync(filePath, 'utf8')
        } catch {
          continue
        }
        let doc: Record<string, unknown> | null = null
        if (raw.startsWith(WBEF1_PREFIX_LOCAL)) {
          let envelope: unknown
          try {
            envelope = JSON.parse(raw.slice(WBEF1_PREFIX_LOCAL.length)) as unknown
          } catch {
            continue
          }
          const decryptedDoc = decryptSymV1(envelope, key, keyId, 'WBEF1', 1)
          if (decryptedDoc === null) continue
          try {
            doc = asRecord(JSON.parse(decryptedDoc) as unknown)
          } catch {
            continue
          }
        } else {
          try {
            doc = asRecord(JSON.parse(raw) as unknown)
          } catch {
            continue
          }
        }
        if (doc === null) continue
        const auth = asRecord(doc.auth)
        const account = asRecord(doc.account)
        const uid = decryptField(account?.uid ?? doc.uid, key, keyId)
        const domainRaw = decryptField(auth?.domain ?? account?.domain, key, keyId)
        const domain = domainRaw === null ? '' : domainRaw.toLowerCase()
        const region = regionForDomain(domain)
        const accessToken = decryptField(auth?.accessToken ?? auth?.access_token, key, keyId)
        if (uid === null || region === null || accessToken === null) continue
        const enterpriseId = asText(account?.enterpriseId ?? account?.enterprise_id ?? doc.enterpriseId ?? doc.enterprise_id)
        const tenantId = asText(account?.tenantId ?? account?.tenant_id ?? doc.tenantId ?? doc.tenant_id)
        const accountName = decryptField(account?.nickname, key, keyId)
          ?? asText(account?.email ?? account?.userName ?? account?.name)
        resolvedAuth = { accessToken, uid, domain, region, enterpriseId, tenantId, accountName }
        break
      }
    } finally {
      key.fill(0)
    }

    if (resolvedAuth === null) {
      writeResult(null)
      return
    }

    const authSnapshot = resolvedAuth
    const rawOrigins = Array.isArray(originsMap[authSnapshot.region])
      ? originsMap[authSnapshot.region] as unknown[]
      : []
    const origins = [...new Set(rawOrigins.map(normalizeOrigin).filter((item) => item !== ''))]
    if (origins.length === 0) {
      writeResult(null)
      return
    }

    const post = async (origin: string, apiPath: string, body: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${authSnapshot.accessToken}`,
          'X-User-Id': authSnapshot.uid,
          'X-Trace-ID': crypto.randomUUID(),
          'X-Request-ID': crypto.randomUUID(),
          'Accept-Language': authSnapshot.region === 'cn' ? 'zh' : 'en',
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: origin,
          Referer: `${origin}/`,
          'User-Agent': 'CodingNS4DSH WorkBuddy subscription reader',
          'X-Domain': authSnapshot.domain,
          'X-Product': 'WorkBuddy',
          'X-IDE-Type': 'WorkBuddy',
          'X-IDE-Name': 'WorkBuddy',
        }
        if (authSnapshot.enterpriseId !== null) {
          headers['X-Enterprise-Id'] = authSnapshot.enterpriseId
          headers['X-Tenant-Id'] = authSnapshot.tenantId ?? authSnapshot.enterpriseId
        }
        const response = await fetch(`${origin}${apiPath}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        if (!response.ok) return null
        return asRecord(await response.json() as unknown)
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    for (const origin of origins) {
      if (authSnapshot.enterpriseId !== null) {
        const enterprise = await post(origin, '/billing/meter/get-enterprise-user-usage', {})
        if (hasEnterpriseData(enterprise)) {
          writeResult({
            origin,
            region: authSnapshot.region,
            accountName: authSnapshot.accountName,
            enterprise,
            summary: null,
            paid: null,
            free: null,
          })
          return
        }
      }
      const summary = await post(origin, '/billing/meter/get-user-resource-summary', {})
      const packageCodes = extractSummaryPackageCodes(summary)
      if (packageCodes === null) continue
      const [paid, free] = await Promise.all([
        post(origin, '/billing/meter/get-user-resource-paid-packages', {
          PageNumber: 1,
          PageSize: 200,
          PackageCodes: packageCodes,
          Status: [ACCOUNT_STATUS_VALID, ACCOUNT_STATUS_USED_UP],
          NeedRenewInfo: true,
        }),
        post(origin, '/billing/meter/get-user-resource-free-packages', {
          PageNumber: 1,
          PageSize: 200,
          PackageCodes: packageCodes,
          Status: [ACCOUNT_STATUS_VALID, ACCOUNT_STATUS_USED_UP],
          ...slicePeriodRange(),
        }),
      ])
      writeResult({
        origin,
        region: authSnapshot.region,
        accountName: authSnapshot.accountName,
        enterprise: null,
        summary,
        paid,
        free,
      })
      return
    }
    writeResult(null)
  })().catch(() => {
    process.stdout.write('null\n', () => {
      process.exit(0)
    })
  })
}

export const WORKBUDDY_BILLING_SCRIPT = `(${runWorkBuddyBillingSubprocess.toString()})();`

function parseBillingRawResult(raw: string): WorkBuddyBillingRawResult | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim()) as unknown
  } catch {
    return null
  }
  if (!isPlainRecord(parsed)) return null
  const origin = nonEmptyText(parsed.origin)
  const region = parsed.region === 'cn' || parsed.region === 'international' ? parsed.region : null
  if (origin === null || region === null) return null
  const accountName = nonEmptyText(parsed.accountName)
  const enterprise = isPlainRecord(parsed.enterprise) ? parsed.enterprise : null
  const summary = isPlainRecord(parsed.summary) ? parsed.summary : null
  const paid = isPlainRecord(parsed.paid) ? parsed.paid : null
  const free = isPlainRecord(parsed.free) ? parsed.free : null
  if (enterprise === null && summary === null) return null
  return { origin, region, accountName, enterprise, summary, paid, free }
}

/**
 * 通过 WorkBuddy Electron 子进程只读解密认证文件并请求官方计费 API。
 * 任何超时、取消、缓冲溢出或启动失败都会清理子进程并安全返回 `null`。
 */
export async function readWorkBuddyBillingViaElectron(
  options: WorkBuddyBillingElectronOptions,
): Promise<WorkBuddyBillingRawResult | null> {
  if (options.signal?.aborted) return null
  const platform = options.platform ?? process.platform
  const environment = options.environment ?? process.env
  const electron = resolveWorkBuddyElectronExecutable({
    ...(options.electronPath === undefined ? {} : { electronPath: options.electronPath }),
    platform,
    environment,
    ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
  })
  if (electron === null) return null

  const runSpawn = options.spawn ?? nodeSpawn
  const env = buildWorkBuddyElectronEnv(environment)
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8_000
  // 外层超时留出小余量，让子进程内 fetch 超时后先正常写出 JSON 并退出。
  const graceMs = Math.min(2_000, Math.max(200, Math.round(timeoutMs * 0.25)))
  const killDeadlineMs = timeoutMs + graceMs

  return new Promise<WorkBuddyBillingRawResult | null>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = runSpawn(electron, ['--eval', WORKBUDDY_BILLING_SCRIPT], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch {
      resolve(null)
      return
    }

    let settled = false
    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const killChild = (): void => {
      try { child.kill() } catch { /* 子进程可能已退出 */ }
    }
    const finish = (value: WorkBuddyBillingRawResult | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
      child.stdout?.removeListener('data', onStdout)
      child.stderr?.removeListener('data', onStderr)
      child.removeListener('error', onError)
      child.removeListener('close', onClose)
      resolve(value)
    }
    const abortAndKill = (): void => {
      killChild()
      finish(null)
    }
    const onAbort = (): void => abortAndKill()
    const onStdout = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      stdoutBytes += buf.length
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        abortAndKill()
        return
      }
      stdoutChunks.push(buf)
    }
    const onStderr = (chunk: Buffer | string): void => {
      if (settled) return
      stderrBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length
      if (stderrBytes > MAX_STDERR_BYTES) {
        abortAndKill()
      }
    }
    const onError = (): void => finish(null)
    const onClose = (code: number | null): void => {
      if (settled) return
      if (code !== 0) {
        finish(null)
        return
      }
      const raw = Buffer.concat(stdoutChunks).toString('utf8')
      finish(parseBillingRawResult(raw))
    }

    if (options.signal?.aborted) {
      abortAndKill()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(abortAndKill, killDeadlineMs)
    timer.unref?.()

    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('error', onError)
    child.once('close', onClose)

    child.stdin?.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ })
    try {
      child.stdin?.end(JSON.stringify({
        authFiles: options.authFiles,
        origins: options.origins,
        timeoutMs,
      }))
    } catch {
      abortAndKill()
    }
  })
}
