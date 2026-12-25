import { assert, test } from 'orca/testing'
import { OfficialYield } from './official-yield'

const now = 1_790_000_000_123
const trigger = { chatType: 'group' as const, targetBot: 'DemoBot', promptText: '请 测试', createTimeMs: now }

test('official match is synchronous, survives personal replay, and covers only one distinct message', () => {
  const coordinator = new OfficialYield(() => true, () => now, 0)
  coordinator.record({ ...trigger, createTimeMs: Math.floor(now / 1000), promptText: ' 请\n  测试 ' })
  assert.equal(coordinator.shouldYield('dm', { ...trigger, chatType: 'p2p' }), 'none')
  assert.equal(coordinator.shouldYield('route', { ...trigger, targetBot: 'other' }), 'none')
  assert.equal(coordinator.shouldYield('prompt', { ...trigger, promptText: '请 测试2' }), 'none')
  assert.equal(coordinator.shouldYield('time', { ...trigger, createTimeMs: now + 10_001 }), 'none')
  assert.equal(coordinator.shouldYield('first', trigger), 'matched')
  assert.equal(coordinator.shouldYield('first', trigger), 'matched')
  assert.equal(coordinator.shouldYield('another', trigger), 'none')
})

test('closest waiting event wins immediately, replay coalesces and shutdown settles remaining waits', async () => {
  const coordinator = new OfficialYield(() => true, () => now, 60_000)
  const other = coordinator.shouldYield('other', { ...trigger, createTimeMs: now - 2000 })
  const first = coordinator.shouldYield('first', trigger)
  assert.ok(first instanceof Promise && other instanceof Promise)
  assert.equal(coordinator.shouldYield('first', trigger), 'coalesced')
  coordinator.record({ ...trigger, createTimeMs: 0 })
  const pending = Promise.resolve('still waiting')
  assert.equal(await Promise.race([first, pending]), 'matched')
  assert.equal(await Promise.race([other, pending]), 'still waiting')
  coordinator.cancelWaits()
  assert.equal(await Promise.race([other, pending]), 'cancelled')
  assert.equal(coordinator.shouldYield('first', trigger), 'matched')
})

test('official cache expires by arrival time, has a hard cap and is bypassed offline', () => {
  let clock = now
  let connected = true
  const coordinator = new OfficialYield(() => connected, () => clock, 0)
  coordinator.record(trigger)
  // Retained for as long as the personal guard accepts the message, consumed by its first match.
  clock += 629_999
  coordinator.record({ ...trigger, promptText: 'late' })
  assert.equal(coordinator.shouldYield('delayed', trigger), 'matched')
  coordinator.record({ ...trigger, promptText: 'expires' })
  clock += 630_000
  assert.equal(coordinator.shouldYield('expired', { ...trigger, promptText: 'expires' }), 'none')
  for (let i = 0; i <= 256; i++) coordinator.record({ ...trigger, promptText: String(i) })
  assert.equal(coordinator.shouldYield('evicted', { ...trigger, promptText: '0' }), 'none')
  assert.equal(coordinator.shouldYield('oldest', { ...trigger, promptText: '1' }), 'matched')
  connected = false
  assert.equal(coordinator.shouldYield('offline', { ...trigger, promptText: '256' }), 'none')
  coordinator.record(trigger)
  connected = true
  assert.equal(coordinator.shouldYield('ignored', trigger), 'none')
})

test('Personal Web 64-bit numeric keys stay exact strings and never alias across IDs or protocols', () => {
  const coordinator = new OfficialYield(() => true, () => now, 0)
  // Official Open Platform side: om_/oc_ wire IDs never reach the fingerprint, only the trigger does.
  coordinator.record(trigger)
  const personal = '7412345678901234567'
  const sibling = '7412345678901234568'
  assert.equal(Number(personal), Number(sibling))
  assert.equal(coordinator.shouldYield(personal, trigger), 'matched')
  assert.equal(coordinator.shouldYield(personal, trigger), 'matched')
  assert.equal(coordinator.shouldYield(sibling, trigger), 'none')
  assert.equal(coordinator.shouldYield('om_7412345678901234567', trigger), 'none')
})
