import { assert, test } from 'orca/testing'
import { evaluateIncomingMessage, parsePlanUsageCommand, type GuardContext } from './guard'
import type { LarkIncomingMessage } from './lark/types'

for (const chatType of ['p2p', 'group'] as const) {
  test('official guard drops personal AI replies in a paired Owner ' + chatType, () => {
    const defaultRoute = { name: 'DemoBot', webhookUrl: 'https://hooks.orca.test/default', isDefault: true }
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
      text: '/DemoBot hello', rawContent: '{"text":"/DemoBot hello"}', createTimeMs: ctx.now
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

test('/plan-usage is a plugin command only for the paired Owner in the paired DM', () => {
  assert.deepEqual(parsePlanUsageCommand(' /plan-usage '), { forceRefresh: false })
  assert.deepEqual(parsePlanUsageCommand('/Plan-Usage  REFRESH'), { forceRefresh: true })
  for (const text of ['/plan-usages', '/plan-usage now', 'plan-usage', 'see /plan-usage', '/plan-usagerefresh']) {
    assert.equal(parsePlanUsageCommand(text), null, text)
  }

  // A Bot of the same name must not take the command over.
  const defaultRoute = { name: 'MyBot', webhookUrl: 'https://hooks.orca.test/default', isDefault: true }
  const shadow = { name: 'plan-usage', webhookUrl: 'https://hooks.orca.test/shadow', isDefault: false }
  const ctx: GuardContext = {
    appId: 'cli_app',
    ownerState: { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_dm', pairingAppId: 'cli_app' },
    allowedChatIds: ['oc_group'],
    groupMemberChatIds: ['oc_group'],
    groupReplyMode: 'in-place',
    allowOwnerInUnlistedGroups: true,
    allowGroupPrefixWithoutMention: true,
    botOpenId: 'ou_bot',
    defaultRoute,
    routes: [defaultRoute, shadow],
    now: Date.now()
  }
  const dm: LarkIncomingMessage = {
    messageId: 'om_1', chatId: 'oc_dm', chatType: 'p2p', senderOpenId: 'ou_owner', senderType: 'user',
    rawSenderType: 'user', messageType: 'text', mentions: [], text: '/plan-usage', rawContent: '', createTimeMs: ctx.now
  }
  const command = { action: 'plugin_command', command: 'plan_usage', forceRefresh: false }
  assert.deepEqual(evaluateIncomingMessage(dm, ctx), command)
  assert.deepEqual(evaluateIncomingMessage({ ...dm, text: '/plan-usage refresh' }, ctx), { ...command, forceRefresh: true })

  // Owner DM whose pairing facts do not match: refused, and never handed to a Bot either.
  assert.equal(evaluateIncomingMessage({ ...dm, chatId: 'oc_other_dm' }, ctx).action, 'reply_only')
  assert.equal(evaluateIncomingMessage(dm, { ...ctx, appId: 'cli_new_app' }).action, 'reply_only')
  assert.equal(evaluateIncomingMessage({ ...dm, rawSenderType: 'app' }, ctx).action, 'ignore')
  // Non-Owner DM, unpaired bridge.
  assert.equal(evaluateIncomingMessage({ ...dm, senderOpenId: 'ou_peer' }, ctx).action, 'reply_only')
  assert.equal(evaluateIncomingMessage(dm, { ...ctx, ownerState: {} }).action, 'reply_only')
  // Groups: Owner and member, listed and unlisted, with and without @bot.
  for (const chatId of ['oc_group', 'oc_unlisted']) {
    for (const senderOpenId of ['ou_owner', 'ou_peer']) {
      for (const mentions of [[], [{ key: '@_user_1', openId: 'ou_bot', name: 'Bot' }]]) {
        const text = (mentions.length ? '@_user_1 ' : '') + '/plan-usage'
        const decision = evaluateIncomingMessage({ ...dm, chatType: 'group', chatId, senderOpenId, mentions, text }, ctx)
        assert.notEqual(decision.action, 'plugin_command', `${chatId} ${senderOpenId} ${text}`)
      }
    }
  }
})
