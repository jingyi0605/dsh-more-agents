import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { startSerialPolling } from '../src/client/serial-polling.js'

test('断线按短周期恢复检查，重连恢复正常周期，隐藏和停用期间不轮询', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  let calls = 0
  let disconnected = true
  const polling = startSerialPolling(async () => { calls += 1; if (calls === 2) disconnected = false }, 30_000, {
    document: document as unknown as Document, getIntervalMs: () => disconnected ? 5_000 : 30_000,
  })
  t.after(() => polling.dispose())
  await setImmediate()
  t.mock.timers.tick(4_999); await setImmediate(); assert.equal(calls, 1)
  t.mock.timers.tick(1); await setImmediate(); assert.equal(calls, 2)
  t.mock.timers.tick(29_999); await setImmediate(); assert.equal(calls, 2)
  t.mock.timers.tick(1); await setImmediate(); assert.equal(calls, 3)
  document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(60_000); await setImmediate(); assert.equal(calls, 3)
  document.visibilityState = 'visible'; document.dispatchEvent(new Event('visibilitychange'))
  await setImmediate(); assert.equal(calls, 4)
  polling.dispose(); t.mock.timers.tick(60_000); await setImmediate(); assert.equal(calls, 4)
})

test('cancelScheduled drops the next round without blocking manual refresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  let calls = 0
  let interval = 5_000
  const polling = startSerialPolling(async () => { calls += 1 }, 5_000, { document: document as unknown as Document, getIntervalMs: () => interval })
  t.after(() => polling.dispose())
  await setImmediate(); assert.equal(calls, 1)
  interval = 0
  polling.cancelScheduled()
  t.mock.timers.tick(60_000); await setImmediate(); assert.equal(calls, 1)
  await polling.refresh(); assert.equal(calls, 2)
  t.mock.timers.tick(60_000); await setImmediate(); assert.equal(calls, 2, 'a zero interval keeps the poller paused after a manual refresh')
  interval = 5_000
  await polling.refresh(); assert.equal(calls, 3)
  t.mock.timers.tick(5_000); await setImmediate(); assert.equal(calls, 4, 'refresh resumes the schedule once the interval is restored')
})
