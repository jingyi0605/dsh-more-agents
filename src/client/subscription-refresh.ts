import type { CodingNsRpcClient } from './features/types.js'

export interface SubscriptionUsageRefreshEvent {
  readonly adapterId: string
  readonly sessionId?: string
  readonly force?: boolean
}

type SubscriptionUsageRefreshListener = (event: SubscriptionUsageRefreshEvent) => void

const listeners = new WeakMap<CodingNsRpcClient, Set<SubscriptionUsageRefreshListener>>()

/**
 * 通知当前页面上已挂载的用量视图（会话槽位与环境概览条）清理对应适配器的客户端缓存并立即刷新。
 * 按 rpc 实例隔离，避免跨宿主或测试间互相串扰。
 */
export function notifySubscriptionUsageRefresh(
  rpc: CodingNsRpcClient,
  event: SubscriptionUsageRefreshEvent,
): void {
  const entries = listeners.get(rpc)
  if (entries === undefined) return
  for (const listener of [...entries]) {
    try {
      listener(event)
    } catch {
      // 单个监听器异常不应阻断登录态更新或其他用量视图刷新。
    }
  }
}

export function subscribeSubscriptionUsageRefresh(
  rpc: CodingNsRpcClient,
  listener: SubscriptionUsageRefreshListener,
): () => void {
  let entries = listeners.get(rpc)
  if (entries === undefined) {
    entries = new Set()
    listeners.set(rpc, entries)
  }
  entries.add(listener)
  return () => {
    entries.delete(listener)
    if (entries.size === 0) listeners.delete(rpc)
  }
}
