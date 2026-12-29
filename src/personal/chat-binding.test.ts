import { assert, test } from 'orca/testing'
import { PersonalWebChatBindingRegistry } from './chat-binding'

test('binding needs both live Owner proofs, exactly one group, and cannot be replayed', async () => {
  let now = 1_800_000_000_000
  const registry = new PersonalWebChatBindingRegistry(() => now)
  let calls = 0
  const proof = (...ids: string[]) => ({
    async proofGroups() { calls++; return { ids, selfId: 'ou_cli' } }
  })
  const event = () => ({ self_user_id: '42', sender_id: '42', chat_id: '23', sender_type: 'user',
    chat_type: 'group', is_backfill: false, create_time_ms: now, text: registry.issueCode('42', '23') })
  const first = event()
  for (const invalid of [{ text: 'oc_forged' }, { sender_id: 'guest' }, { self_user_id: 'other' },
    { chat_id: '22' }, { chat_type: 'p2p' }, { is_backfill: true }, { create_time_ms: now - 1 }]) {
    assert.equal(await registry.verifyAndBind({ ...first, ...invalid }, proof('oc_valid')), false)
  }
  assert.equal(calls, 0)
  now += 120_000
  assert.equal(await registry.verifyAndBind(first, proof('oc_valid')), false)
  for (const candidates of [[], ['oc_a', 'oc_b'], ['raw']]) {
    const observation = event()
    assert.equal(await registry.verifyAndBind(observation, proof(...candidates)), false)
    assert.equal(await registry.verifyAndBind(observation, proof('oc_valid')), false)
    assert.equal(registry.lookup('42', '23'), undefined)
  }
  const both = event()
  assert.equal(await registry.verifyAndBind(both, proof('oc_valid', 'oc_valid')), true)
  assert.equal(registry.lookup('42', '23')?.chatId, 'oc_valid')
  assert.equal(await registry.verifyAndBind(both, proof('oc_other')), false)
  now += 86_400_000
  assert.equal(registry.lookup('42', '23'), undefined)
  assert.equal(await registry.verifyAndBind(event(), proof('oc_valid')), true)
  registry.lookup('other-account', '23')
  assert.equal(registry.lookup('42', '23'), undefined)
  const inflight = registry.verifyAndBind(event(), proof('oc_valid'))
  registry.clear()
  assert.equal(await inflight, false)
  assert.equal(registry.lookup('42', '23'), undefined)
})
