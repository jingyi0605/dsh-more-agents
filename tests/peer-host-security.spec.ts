import assert from 'node:assert/strict'
import test from 'node:test'
import {
  InMemoryPeerHostCredentialStore,
  InMemoryPeerHostRecordStore,
  PeerHostStore,
} from '../data/build/dist/host/modules/peer-host/peer-host-store.js'
import { PeerHostHttpProxyService, PEER_HOST_HTTP_PROXY_RULES } from '../data/build/dist/host/modules/peer-host/host-api-proxy-service.js'

test('HTTP 代理白名单不包含认证、管理、插件安装和递归代理路径', () => {
  const prefixes = PEER_HOST_HTTP_PROXY_RULES.map((rule) => rule.prefix)
  assert.equal(prefixes.some((prefix) => prefix.includes('/auth')), false)
  assert.equal(prefixes.some((prefix) => prefix.includes('/host-proxy')), false)
  assert.equal(prefixes.some((prefix) => prefix.includes('/plugins')), false)
  assert.equal(prefixes.some((prefix) => prefix.includes('/admin')), false)
})

test('代理错误不回显 token、密码或完整目标 URL', async () => {
  const credentials = new InMemoryPeerHostCredentialStore()
  const store = new PeerHostStore('user-1', new InMemoryPeerHostRecordStore(), credentials, () => 100, () => 'peer-1')
  await store.create({ displayName: '开发机', route: { kind: 'lan', baseUrl: 'http://127.0.0.1:13080', normalizedOrigin: '' } })
  await store.updateHandshake('peer-1', { status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.1.2', dshVersion: '0.1.6-alpha.2', apiCompatibility: 'peer-host-v1', fingerprint: 'sha256:first', lastCheckedAt: 100, lastErrorCode: null })
  const service = new PeerHostHttpProxyService(store, { getAccessToken: async () => 'access-secret' } as never, { fetchImpl: async () => { throw new Error('upstream access-secret password-secret') } })
  const result = await service.handle('peer-1', new Request('http://current.test/api/workspaces?workspaceId=workspace-1', {
    headers: {
      'x-codingns-host-id': 'host-local',
      'x-codingns-target-host-id': 'peer-1',
      'x-codingns-workspace-id': 'workspace-1',
      'x-codingns-scope-generation': '1',
      authorization: 'Bearer client-secret',
    },
  }))
  const body = JSON.stringify(await result.json())
  assert.doesNotMatch(body, /access-secret|client-secret|password-secret|127\.0\.0\.1/u)
})

test('PeerHost 代理拒绝路径穿越、双斜杠、反斜杠与编码变体，不向目标 Host 发出请求', async () => {
  let called = 0
  const credentials = new InMemoryPeerHostCredentialStore()
  const store = new PeerHostStore('user-1', new InMemoryPeerHostRecordStore(), credentials, () => 100, () => 'peer-1')
  await store.create({ displayName: '开发机', route: { kind: 'lan', baseUrl: 'http://127.0.0.1:13080', normalizedOrigin: '' } })
  await store.updateHandshake('peer-1', { status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.1.2', dshVersion: '0.1.6-alpha.2', apiCompatibility: 'peer-host-v1', fingerprint: 'sha256:first', lastCheckedAt: 100, lastErrorCode: null })
  const service = new PeerHostHttpProxyService(store, { getAccessToken: async () => 'access-secret' } as never, {
    fetchImpl: async () => { called += 1; return Response.json({}) },
  })
  const scope = { hostId: 'host-local', targetHostId: 'peer-1', workspaceId: 'workspace-1', sessionId: 'session-1', scopeGeneration: 1 }
  const scopeHeaders = {
    'x-codingns-host-id': scope.hostId,
    'x-codingns-target-host-id': scope.targetHostId,
    'x-codingns-workspace-id': scope.workspaceId,
    'x-codingns-scope-generation': String(scope.scopeGeneration),
  }
  const traversalPaths = [
    '/api/codingns/cli/../credentials/list',
    '/api/codingns/cli/./management/start',
    '/api/codingns/cli//management/start',
    '/api/codingns/cli/../../codingns/sessionDeletion/prepare',
    '/api/codingns/cli/%2e%2e/credentials/list',
    '/api/codingns/cli/%2fmanagement/start',
    '/api/codingns/cli/%5cmanagement/start',
    '/api/codingns/cli\\..\\credentials\\list',
    '/api/codingns/cli/models#frag',
  ]
  for (const path of traversalPaths) {
    await assert.rejects(
      () => service.request('peer-1', { scope, path, method: 'POST', body: '{}' }),
      (error: { code?: string }) => error.code === 'PEER_HOST_PROXY_PATH_NOT_ALLOWED',
      `expected service.request to reject ${path}`,
    )
    const response = await service.handle('peer-1', new Request(`http://current.test${path}`, { method: 'POST', headers: scopeHeaders, body: '{}' }))
    assert.equal(response.status, 400, `expected service.handle 400 for ${path}`)
    assert.equal((await response.json()).error.code, 'PEER_HOST_PROXY_PATH_NOT_ALLOWED')
  }
  assert.equal(called, 0)
})
