import { assert, test } from 'orca/testing'
import { evaluateIncomingMessage, type GuardContext } from './guard'
import type { LarkIncomingMessage } from './lark/types'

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
