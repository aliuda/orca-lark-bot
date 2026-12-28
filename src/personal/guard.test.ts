import { assert, test } from 'orca/testing'
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = nodeFs as unknown as {
  chmodSync(path: string, mode: number): void
  mkdtempSync(prefix: string): string
  readFileSync(path: string, encoding: 'utf8'): string
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  statSync(path: string): { mode: number }
  writeFileSync(path: string, data: string, options?: { mode?: number }): void
}
import {
  evaluatePersonalIncoming,
  formatPersonalAiReply,
  hasPersonalAiMarker,
  PERSONAL_AI_MARKER,
  redactPersonalLog,
  type PersonalGuardConfig,
  type PersonalIncomingEvent
} from './guard'
import { JsonPersonalLedgerStore, PersonalDeliveryLedger } from './ledger'

const NOW = 1_760_000_000_000
const routes = [
  { name: 'HelperBot', isDefault: true, webhookUrl: '' },
  { name: 'ReviewBot', isDefault: false, webhookUrl: '' },
  { name: 'DemoBot', isDefault: false, webhookUrl: '' }
]

function event(patch: Partial<PersonalIncomingEvent> = {}): PersonalIncomingEvent {
  return {
    isBackfill: false,
    senderType: 'user',
    senderId: 'ou_self',
    createTimeMs: NOW,
    text: '/HelperBot hi',
    ...patch
  }
}

function config(patch: Partial<PersonalGuardConfig> = {}): PersonalGuardConfig {
  return {
    enabled: true,
    selfUserId: 'ou_self',
    defaultBot: 'HelperBot',
    routes,
    nowMs: NOW,
    ...patch
  }
}

function accepted(input: PersonalIncomingEvent, settings?: Partial<PersonalGuardConfig>) {
  const decision = evaluatePersonalIncoming(input, config(settings))
  if (!decision.accepted) throw new Error(`Expected acceptance, got ${decision.reason}`)
  return decision
}

function rejected(input: PersonalIncomingEvent, reason: string, settings?: Partial<PersonalGuardConfig>) {
  const decision = evaluatePersonalIncoming(input, config(settings))
  assert.deepEqual(decision, { accepted: false, reason })
}

test('personal guard accepts exact case-insensitive route prefixes and extracts clean prompts', () => {
  assert.deepEqual(accepted(event({ text: '/HelperBot hi' })), {
    accepted: true,
    targetBot: 'HelperBot',
    promptText: 'hi',
    triggerKind: 'prefix'
  })
  assert.deepEqual(accepted(event({ text: '/ReviewBot fix the parser' })), {
    accepted: true,
    targetBot: 'ReviewBot',
    promptText: 'fix the parser',
    triggerKind: 'prefix'
  })
  assert.equal(accepted(event({ text: '/DemoBot: inspect this' })).targetBot, 'DemoBot')
  assert.equal(accepted(event({ text: '/HELPERBOT：hello world' })).promptText, 'hello world')
  assert.equal(accepted(event({ text: '/HelperBot\nsecond line' })).promptText, 'second line')
})

test('personal guard accepts custom /ai and verified rich-text @self only', () => {
  assert.deepEqual(accepted(event({ text: '/ai summarize this' }), { triggerPrefix: '/ai' }), {
    accepted: true,
    targetBot: 'HelperBot',
    promptText: 'summarize this',
    triggerKind: 'prefix'
  })
  assert.deepEqual(
    accepted(event({ text: '@_user_1 please review', atSelf: true, selfTags: ['@_user_1'] }), { triggerPrefix: '/ai' }),
    { accepted: true, targetBot: 'HelperBot', promptText: 'please review', triggerKind: 'at_self' }
  )
  assert.equal(accepted(event({ text: '@Bot hello', atSelf: true, selfTags: ['@Bot'] })).promptText, 'hello')
  assert.equal(
    accepted(event({ text: 'first @_user_2 then @_user_1 done', atSelf: true, selfTags: ['@_user_1'] })).promptText,
    'first @_user_2 then done'
  )
})

test('personal guard fails closed for disabled, logged-out, other humans and bots', () => {
  rejected(event(), 'not_enabled', { enabled: false })
  rejected(event(), 'not_enabled', { enabled: undefined })
  rejected(event(), 'not_logged_in', { selfUserId: '' })
  rejected(event(), 'not_logged_in', { selfUserId: '   ' })
  rejected(event({ senderId: 'ou_other' }), 'not_self')
  rejected(event({ senderId: 'ou_bot', senderType: 'bot' }), 'not_self')
  rejected(event({ senderType: 'app' }), 'not_self')
})

test('personal guard rejects backfill, stale and future-skew traffic at the age boundary', () => {
  rejected(event({ isBackfill: true }), 'backfill_ignored')
  rejected(event({ createTimeMs: NOW - 10 * 60 * 1000 - 1 }), 'too_old')
  accepted(event({ createTimeMs: NOW - 10 * 60 * 1000 }))
  rejected(event({ createTimeMs: NOW + 6 * 60 * 1000 }), 'too_old')
  rejected(event({ createTimeMs: Number.NaN }), 'too_old')
})

test('personal guard blocks AI echoes, plain @name text and ordinary self chat', () => {
  rejected(event({ text: `answer\n\n${PERSONAL_AI_MARKER}` }), 'ai_echo')
  rejected(event({ text: 'answer [ AI  回复 ]' }), 'ai_echo')
  rejected(event({ text: 'answer [AI]' }), 'ai_echo')
  rejected(event({ text: '@self please do this', atSelf: false }), 'no_trigger')
  rejected(event({ text: '@self please do this', atSelf: true }), 'no_trigger')
  rejected(event({ text: '@self please do this', atSelf: true, selfTags: ['@other'] }), 'no_trigger')
  rejected(event({ text: '@HelperBot /HelperBot hi' }), 'no_trigger')
  rejected(event({ text: 'ordinary self chat' }), 'no_trigger')
  rejected(event({ text: '/unknown hi' }), 'no_trigger')
  rejected(event({ text: '/HelperBotany hi' }), 'no_trigger')
  rejected(event({ text: '/ai hi' }), 'no_trigger')
})

test('personal guard rejects empty prefix and mention prompts and missing default route', () => {
  rejected(event({ text: '/HelperBot' }), 'empty_prompt')
  rejected(event({ text: '/ReviewBot:   ' }), 'empty_prompt')
  rejected(event({ text: '@_user_1', atSelf: true, selfTags: ['@_user_1'] }), 'empty_prompt')
  rejected(event({ text: '/ai   ' }), 'empty_prompt', { triggerPrefix: '/ai' })
  rejected(event({ text: '/ai hello' }), 'route_missing', {
    triggerPrefix: '/ai',
    routes: [],
    defaultBot: undefined
  })
})

test('AI tagging is idempotent and detection survives whitespace normalization', () => {
  const tagged = formatPersonalAiReply('done')
  assert.ok(tagged.includes(PERSONAL_AI_MARKER))
  assert.equal(formatPersonalAiReply(tagged), tagged)
  assert.equal(formatPersonalAiReply(`${tagged}\n`), tagged)
  assert.ok(formatPersonalAiReply('quote [AI]').endsWith(PERSONAL_AI_MARKER))
  assert.equal(hasPersonalAiMarker('done\n[ A I 回 复 ]\n'), true)
  assert.equal(hasPersonalAiMarker('done [AI]'), true)
  assert.equal(hasPersonalAiMarker('ordinary answer'), false)
})

test('personal log redaction masks cookies, bearer/session values and webhook capability URLs', () => {
  const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/aaaaaaaa-bbbbbb'
  const session = 'session=session-secret-value'
  const authorization = 'Authorization: Bearer bearer-secret-value'
  const text = `cookie=cookie-secret; ${session} ${authorization} ${webhook}?token=query-secret`
  const redacted = redactPersonalLog(text)
  for (const secret of [
    'cookie-secret',
    'session-secret-value',
    'bearer-secret-value',
    'aaaaaaaa-bbbbbb',
    'query-secret'
  ]) {
    assert.equal(redacted.includes(secret), false, redacted)
  }
  assert.equal(redacted.includes('[redacted]'), true)
})

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'personal-ledger-'))
}

test('ledger acquire-before-send is at-most-once and sent locks survive reload', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    const ledger = new PersonalDeliveryLedger({ filePath, now: () => NOW })
    assert.equal(ledger.acquireSendLock('om_1'), true)
    assert.equal(ledger.acquireSendLock('om_1'), false)
    ledger.markSent('om_1', 'om_reply')
    assert.equal(ledger.acquireSendLock('om_1'), false)
    assert.equal(ledger.get('om_1')?.replyMessageId, 'om_reply')

    const reloaded = new PersonalDeliveryLedger({ filePath })
    assert.equal(reloaded.status('om_1'), 'sent')
    assert.equal(reloaded.acquireSendLock('om_1'), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('uncertain outcome is permanently locked across restart and cannot be released', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    const first = new PersonalDeliveryLedger(filePath)
    assert.equal(first.acquireSendLock('om_uncertain'), true)
    first.markUncertain('om_uncertain', 'transport timed out after POST')
    assert.equal(first.releaseOnlyIfNeverAttempted('om_uncertain'), false)

    const second = new PersonalDeliveryLedger({ store: new JsonPersonalLedgerStore(filePath) })
    assert.equal(second.status('om_uncertain'), 'uncertain')
    assert.equal(second.acquireSendLock('om_uncertain'), false)
    assert.equal(second.releaseOnlyIfNeverAttempted('om_uncertain'), false)
    second.markSent('om_uncertain', 'late-reply')
    assert.equal(second.status('om_uncertain'), 'uncertain')
    assert.equal(second.acquireSendLock('om_uncertain'), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('only a never-attempted pending claim can be released and retried', () => {
  const ledger = new PersonalDeliveryLedger()
  assert.equal(ledger.acquireSendLock('om_retry'), true)
  assert.equal(ledger.releaseOnlyIfNeverAttempted('om_retry', 'PRE_SEND_FAILED: token=secret-1'), true)
  assert.equal(ledger.status('om_retry'), 'failed_before_send')
  assert.equal(ledger.get('om_retry')?.reason, 'PRE_SEND_FAILED: token=[redacted]')
  assert.equal(ledger.acquireSendLock('om_retry'), true)
  assert.equal(ledger.get('om_retry')?.reason, undefined)
  ledger.markSent('om_retry')
  assert.equal(ledger.releaseOnlyIfNeverAttempted('om_retry'), false)
  assert.equal(ledger.acquireSendLock('om_retry'), false)
})

test('capacity evicts oldest sent/failed entries but preserves every recent lock', () => {
  let now = NOW
  const ledger = new PersonalDeliveryLedger({ maxEntries: 3, now: () => now })
  for (const id of ['om_0', 'om_1', 'om_2']) {
    assert.equal(ledger.acquireSendLock(id), true)
    ledger.markSent(id)
  }
  assert.equal(ledger.acquireSendLock('om_3'), false, 'all three are still replayable')
  now += 11 * 60_000
  assert.equal(ledger.acquireSendLock('om_3'), true)
  assert.equal(ledger.size, 3)
  assert.equal(ledger.status('om_0'), undefined)
  for (const id of ['om_1', 'om_2', 'om_3']) {
    assert.equal(ledger.acquireSendLock(id), false, `${id} must remain locked`)
  }

  assert.equal(ledger.acquireSendLock('om_4'), true)
  assert.equal(ledger.status('om_1'), undefined)
  assert.equal(ledger.acquireSendLock('om_2'), false)
  assert.equal(ledger.acquireSendLock('om_3'), false)
  assert.equal(ledger.acquireSendLock('om_4'), false)
})

test('capacity never evicts uncertain locks and refuses new work instead of losing them', () => {
  const ledger = new PersonalDeliveryLedger({ maxEntries: 2 })
  assert.equal(ledger.acquireSendLock('om_uncertain'), true)
  ledger.markUncertain('om_uncertain', 'unknown')
  assert.equal(ledger.acquireSendLock('om_pending'), true)
  assert.equal(ledger.acquireSendLock('om_new'), false)
  assert.equal(ledger.acquireSendLock('om_uncertain'), false)
  assert.equal(ledger.acquireSendLock('om_pending'), false)
  assert.equal(ledger.size, 2)
})

test('file persistence is owner-only and corrupt state fails closed', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    const ledger = new PersonalDeliveryLedger({ filePath })
    ledger.acquireSendLock('om_mode')
    const mode = statSync(filePath).mode & 0o777
    assert.equal(mode, 0o600)
    chmodSync(filePath, 0o644)
    new PersonalDeliveryLedger({ filePath })
    assert.equal(statSync(filePath).mode & 0o777, 0o600)
    const saved = JSON.parse(readFileSync(filePath, 'utf8')) as { entries: unknown[] }
    assert.equal(saved.entries.length, 1)

    const corruptPath = join(directory, 'corrupt.json')
    writeFileSync(corruptPath, '{not-json', { mode: 0o600 })
    assert.throws(() => new PersonalDeliveryLedger({ filePath: corruptPath }), /refusing to reset/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})


test('a failed durable write refuses the new message and preserves all pending locks', () => {
  let writable = true
  const ledger = new PersonalDeliveryLedger({
    store: {
      load() { return undefined },
      exclusive: run => run(),
      save() { if (!writable) throw new Error('disk full') }
    }
  })
  assert.equal(ledger.acquireSendLock('first'), true)
  writable = false
  assert.equal(ledger.acquireSendLock('second'), false)
  writable = true
  assert.equal(ledger.acquireSendLock('first'), false)
  assert.equal(ledger.acquireSendLock('second'), true)
})

test('a stale worker changes only its own claim and never undoes a newer writer', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    const open = () => new PersonalDeliveryLedger({ filePath, now: () => NOW })
    const stale = open()
    for (const id of ['om_uncertain', 'om_release']) assert.equal(stale.acquireSendLock(id), true)
    const newer = open()
    assert.equal(newer.acquireSendLock('om_new'), true)
    newer.markSent('om_new', 'reply')

    stale.markUncertain('om_uncertain', 'SIDECAR_STOPPED')
    assert.equal(stale.releaseOnlyIfNeverAttempted('om_release'), true)
    const third = open()
    assert.deepEqual(['om_new', 'om_uncertain', 'om_release'].map(id => third.status(id)),
      ['sent', 'uncertain', 'failed_before_send'])
    assert.equal(stale.acquireSendLock('om_new'), false, 'a newer sent lock is seen without a reload')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a fresh instance never owns a pending claim it loaded, with or without a claim ID', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    writeFileSync(filePath, JSON.stringify({ version: 1, entries: [
      { messageId: 'om_old_version', status: 'pending', createdAt: NOW, updatedAt: NOW }
    ] }))
    const owner = new PersonalDeliveryLedger(filePath)
    assert.equal(owner.acquireSendLock('om_live'), true)
    const fresh = new PersonalDeliveryLedger(filePath)
    for (const id of ['om_old_version', 'om_live']) {
      assert.equal(fresh.releaseOnlyIfNeverAttempted(id), false)
      fresh.markSent(id)
      fresh.markUncertain(id, 'not mine')
      assert.equal(fresh.acquireSendLock(id), false)
      assert.equal(new PersonalDeliveryLedger(filePath).status(id), 'pending')
    }
    owner.markSent('om_live')
    assert.equal(new PersonalDeliveryLedger(filePath).status('om_live'), 'sent')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a stale owner cannot release a claim re-acquired in the same millisecond', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    let broken = false
    class Store extends JsonPersonalLedgerStore {
      load() {
        if (broken) throw new Error('read failed')
        return super.load()
      }
      save(snapshot: Parameters<JsonPersonalLedgerStore['save']>[0]): void {
        super.save(snapshot)
        if (snapshot.entries.some(entry => entry.status === 'failed_before_send')) {
          broken = true
          throw new Error('fsync failed')
        }
      }
    }
    const now = () => NOW
    const owner = new PersonalDeliveryLedger({ store: new Store(filePath), now })
    assert.equal(owner.acquireSendLock('om_again'), true)
    // The release reaches the file, but the owner cannot tell and still believes the claim is pending.
    assert.throws(() => owner.releaseOnlyIfNeverAttempted('om_again'))
    broken = false
    assert.equal(owner.status('om_again'), 'pending')
    const other = new PersonalDeliveryLedger({ filePath, now })
    assert.equal(other.acquireSendLock('om_again'), true)
    const claimed = readFileSync(filePath, 'utf8')
    for (let i = 0; i < 2; i++) assert.equal(owner.releaseOnlyIfNeverAttempted('om_again'), false)
    owner.markUncertain('om_again', 'late')
    assert.equal(readFileSync(filePath, 'utf8'), claimed)
    other.markSent('om_again')
    assert.equal(new PersonalDeliveryLedger(filePath).status('om_again'), 'sent')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const kernelLock of [true, false]) {
  test('a writer holding the ledger refuses others at once with ' + (kernelLock ? 'flock' : 'a lockfile'), () => {
    const directory = temporaryDirectory()
    try {
      const filePath = join(directory, 'delivery.json')
      const open = () => new PersonalDeliveryLedger({ store: new JsonPersonalLedgerStore(filePath, kernelLock) })
      const ledger = open()
      const holder = new JsonPersonalLedgerStore(filePath, kernelLock)
      assert.equal(ledger.acquireSendLock('om_mine'), true)
      holder.exclusive(() => {
        const before = readFileSync(filePath, 'utf8')
        assert.equal(ledger.acquireSendLock('om_other'), false)
        assert.throws(() => ledger.releaseOnlyIfNeverAttempted('om_mine'))
        assert.throws(() => ledger.markSent('om_mine'))
        assert.throws(() => holder.exclusive(() => assert.fail('ran unlocked')), /EEXIST|EAGAIN/)
        assert.equal(readFileSync(filePath, 'utf8'), before)
        assert.equal(ledger.isLocked('om_mine'), true)
      })
      assert.throws(() => holder.exclusive(() => { throw new Error('unlocks on failure') }), /unlocks on failure/)
      ledger.markSent('om_mine')
      assert.equal(ledger.acquireSendLock('om_other'), true)
      assert.deepEqual(['om_mine', 'om_other'].map(id => open().status(id)), ['sent', 'pending'])

      // Left by a crash: harmless with flock, and without it nothing may guess that it is stale.
      writeFileSync(filePath + '.lock', '')
      assert.equal(ledger.acquireSendLock('om_after_crash'), kernelLock)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

test('a reload never forgets a lock that the file lost, and the next write restores it', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    const ledger = new PersonalDeliveryLedger({ filePath, now: () => NOW })
    for (const id of ['om_sent', 'om_pending', 'om_reverted']) assert.equal(ledger.acquireSendLock(id), true)
    const older = readFileSync(filePath, 'utf8')
    ledger.markSent('om_sent')
    ledger.markUncertain('om_reverted', 'HTTP_TIMEOUT')
    // An older version, which takes no lock, writes back its stale snapshot.
    const entries = JSON.parse(older).entries.filter((e: { messageId: string }) => e.messageId === 'om_reverted')
    writeFileSync(filePath, JSON.stringify({ version: 1, entries }))
    assert.equal(ledger.acquireSendLock('om_next'), true)
    const reloaded = new PersonalDeliveryLedger(filePath)
    for (const [id, status] of [['om_sent', 'sent'], ['om_pending', 'pending'], ['om_reverted', 'uncertain'], ['om_next', 'pending']]) {
      assert.equal(ledger.status(id), status)
      assert.equal(reloaded.status(id), status)
      assert.equal(ledger.acquireSendLock(id), false)
    }
    writeFileSync(filePath, JSON.stringify({ version: 1, entries: [] }))
    ledger.markSent('om_pending')
    assert.equal(ledger.status('om_pending'), 'sent')
    assert.equal(ledger.status('om_sent'), 'sent')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an fsync failure after the rename never sends, throws or splits memory from disk', () => {
  const directory = temporaryDirectory()
  try {
    const filePath = join(directory, 'delivery.json')
    let broken = false
    class Store extends JsonPersonalLedgerStore {
      save(snapshot: Parameters<JsonPersonalLedgerStore['save']>[0]): void {
        super.save(snapshot)
        if (broken) throw new Error('fsync failed')
      }
    }
    const ledger = new PersonalDeliveryLedger({ store: new Store(filePath) })
    for (const id of ['om_a', 'om_b']) assert.equal(ledger.acquireSendLock(id), true)
    broken = true
    assert.equal(ledger.acquireSendLock('om_c'), false, 'not durable, so no send')
    assert.equal(ledger.status('om_c'), 'pending')
    assert.equal(ledger.releaseOnlyIfNeverAttempted('om_a', 'PRE_SEND_FAILED'), true)
    ledger.markUncertain('om_b', 'HTTP_TIMEOUT')
    const saved = new PersonalDeliveryLedger(filePath)
    for (const [id, status] of [['om_a', 'failed_before_send'], ['om_b', 'uncertain'], ['om_c', 'pending']]) {
      assert.equal(ledger.status(id), status)
      assert.equal(saved.status(id), status)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
