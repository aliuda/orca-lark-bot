import { assert, test } from 'orca/testing'
import { evaluateIncomingMessage, type GuardContext } from './guard'
import type { LarkIncomingMessage } from './lark/types'

for (const chatType of ['p2p', 'group'] as const) {
  test('official guard drops personal AI replies in a paired Owner ' + chatType, () => {
    const defaultRoute = { name: 'anna', webhookUrl: 'https://hooks.orca.test/default', isDefault: true }
    const ctx: GuardContext = {
      ownerState: { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_dm' },
      allowedChatIds: ['oc_group'],
      allowGroupPrefixWithoutMention: true,
      defaultRoute,
      routes: [defaultRoute],
      now: Date.now()
    }
    const message: LarkIncomingMessage = {
      messageId: 'om_message', chatId: chatType === 'p2p' ? 'oc_dm' : 'oc_group', chatType,
      senderOpenId: 'ou_owner', senderType: 'user', messageType: 'text', mentions: [],
      text: '/anna hello', rawContent: '{"text":"/anna hello"}', createTimeMs: ctx.now
    }
    assert.equal(evaluateIncomingMessage(message, ctx).action, 'dispatch')
    for (const tag of ['[AI回复]', '[ A I 回 复 ]']) {
      const text = message.text + '\n\n' + tag
      assert.deepEqual(evaluateIncomingMessage({ ...message, text, rawContent: JSON.stringify({ text }) }, ctx),
        { action: 'ignore', reason: 'personal_ai_echo' })
    }
  })
}

test('the creator DM pairs only and tells the Owner how to verify the next DM', () => {
  const defaultRoute = { name: 'MyBot', webhookUrl: 'https://hooks.orca.test/default', isDefault: true }
  const ctx: GuardContext = {
    appId: 'cli_created',
    ownerState: { expectedOwnerOpenId: 'ou_creator', expectedOwnerAppId: 'cli_created' },
    allowedChatIds: [],
    defaultRoute,
    routes: [defaultRoute],
    now: Date.now()
  }
  const message: LarkIncomingMessage = {
    messageId: 'om_pair',
    chatId: 'oc_owner_dm',
    chatType: 'p2p',
    senderOpenId: 'ou_creator',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{"text":"测试"}',
    text: '测试',
    mentions: [],
    createTimeMs: ctx.now
  }
  const pairing = evaluateIncomingMessage(message, ctx)
  assert.equal(pairing.action, 'pair_success')
  if (pairing.action !== 'pair_success') throw new Error('Expected creator pairing')
  assert.equal(pairing.via, 'prebound')
  assert.equal(pairing.replyText, '配对成功（本条仅用于认主）。现在请再发一条「测试」，验证端到端私聊闭环。')
  const testDm = evaluateIncomingMessage({ ...message, messageId: 'om_test' }, { ...ctx, ownerState: pairing.nextOwnerState })
  assert.deepEqual(testDm, {
    action: 'dispatch',
    targetBot: defaultRoute.name,
    webhookUrl: defaultRoute.webhookUrl,
    promptText: '测试',
    replyInThreadPreferred: false,
    senderRole: 'owner'
  })
})
