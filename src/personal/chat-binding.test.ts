import { spawn } from 'node:child_process'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { LarkCliUserReadBroker, SearchParametersRejected } from '../lark/user-read-broker'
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
  for (const candidates of [['oc_a', 'oc_b'], ['raw']]) {
    const observation = event()
    assert.equal(await registry.verifyAndBind(observation, proof(...candidates)), false)
    assert.equal(await registry.verifyAndBind(observation, proof('oc_valid')), false)
    assert.equal(registry.lookup('42', '23'), undefined)
  }
  assert.equal(calls, 2) // Ambiguous and invalid results are terminal.
  const both = event()
  assert.equal(await registry.verifyAndBind(both, proof('oc_valid', 'oc_valid')), true)
  assert.equal(registry.lookup('42', '23')?.chatId, 'oc_valid')
  assert.equal(await registry.verifyAndBind(both, proof('oc_other')), false)
  now += 86_400_000
  assert.equal(registry.lookup('42', '23')?.chatId, 'oc_valid')
  assert.equal(await registry.verifyAndBind(event(), proof('oc_valid')), true)
  registry.lookup('other-account', '23')
  assert.equal(registry.lookup('42', '23'), undefined)
  const inflight = registry.verifyAndBind(event(), proof('oc_valid'))
  registry.clear()
  assert.equal(await inflight, false)
  assert.equal(registry.lookup('42', '23'), undefined)
})

const time = 1_800_000_000_000
const row = { version: 1, personalAccountId: '42', numericChatId: '23', officialChatId: 'oc_valid',
  cliUserOpenId: 'ou_cli', boundAt: time }
function observation(registry: PersonalWebChatBindingRegistry, chat = '23') {
  return { self_user_id: '42', sender_id: '42', chat_id: chat, sender_type: 'user',
    chat_type: 'group', is_backfill: false, create_time_ms: time, text: registry.issueCode('42', chat) }
}
function found(chat: string) {
  return { async proofGroups() { return { ids: [chat], selfId: 'ou_cli' } } }
}

test('binding logs use fixed reasons even when a proof error contains private data', async () => {
  const logs: string[] = []
  const registry = new PersonalWebChatBindingRegistry(() => time, undefined, line => logs.push(line))
  for (const Failure of [SearchParametersRejected, Error]) {
    const event = observation(registry)
    assert.equal(await registry.verifyAndBind(event, {
      async proofGroups() { throw new Failure(event.text + ' private-canary token') }
    }), false)
    assert.equal(registry.lookup('42', '23'), undefined)
  }
  assert.ok(await registry.verifyAndBind(observation(registry), found('oc_valid')))
  assert.deepEqual(logs.map(line => JSON.parse(line)), [
    'issued', 'verifying', 'search_parameters_rejected',
    'issued', 'verifying', 'proof_read_failed',
    'issued', 'verifying', 'bound'
  ].map(reason => ({ event: 'personal_web_binding', reason })))
})

test('only verified IDs and time persist privately across restart, overwrite and selective revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bindings-'))
  const dir = join(root, 'data')
  const file = join(dir, 'chat-bindings.json')
  try {
    const registry = new PersonalWebChatBindingRegistry(() => time, dir)
    const event = observation(registry)
    await assert.rejects(access(file))
    assert.ok(await registry.verifyAndBind(event, found('oc_valid')))
    assert.equal((await lstat(dir)).mode & 0o777, 0o700)
    assert.equal((await lstat(file)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [row])
    const first = registry.lookup('42', '23')!
    const pending = observation(registry, '22')
    registry.disconnect()
    const restart = new PersonalWebChatBindingRegistry(() => time + 2 * 86_400_000, dir)
    assert.equal(restart.lookup('42', '23')?.chatId, 'oc_valid')
    assert.notEqual(restart.lookup('42', '23')?.id, first.id)
    assert.equal(await restart.verifyAndBind(pending, found('oc_other')), false)
    assert.ok(await registry.verifyAndBind(observation(registry), found('oc_updated')))
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [{ ...row, officialChatId: 'oc_updated' }])
    assert.ok(await registry.verifyAndBind(observation(registry, '22'), found('oc_other')))
    registry.invalidate('42', '23')
    assert.deepEqual(await readdir(dir), ['chat-bindings.json'])
    const remaining = new PersonalWebChatBindingRegistry(Date.now, dir)
    assert.equal(remaining.lookup('42', '23'), undefined)
    assert.equal(remaining.lookup('42', '22')?.chatId, 'oc_other')
    remaining.checkAccount('43')
    assert.equal(remaining.lookup('42', '22'), undefined)
    await assert.rejects(access(file))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('unsafe binding files are rejected before reading and warnings contain no private data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bindings-'))
  const dir = join(root, 'data')
  const file = join(dir, 'chat-bindings.json')
  const valid = JSON.stringify([row])
  const warnings: string[] = []
  const reject = (directory = dir) => {
    const count = warnings.length
    const registry = new PersonalWebChatBindingRegistry(() => time, directory, line => warnings.push(line))
    assert.equal(registry.lookup('42', '23'), undefined)
    assert.equal(warnings.length, count + 1)
    return registry
  }
  try {
    await mkdir(dir, { mode: 0o700 })
    const victim = join(root, 'victim')
    await writeFile(victim, valid, { mode: 0o600 })
    await symlink(victim, file)
    const unsafe = reject()
    assert.equal(await unsafe.verifyAndBind(observation(unsafe), found('oc_valid')), false)
    assert.ok((await lstat(file)).isSymbolicLink())
    unsafe.clear()
    assert.equal(await readFile(victim, 'utf8'), valid)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('mkfifo', [file])
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve() : reject(new Error('mkfifo failed')))
    })
    reject()
    await rm(file)
    await mkdir(file)
    reject()
    await rm(file, { recursive: true })
    await writeFile(file, valid)
    for (const mode of [0o644, 0o660]) {
      await chmod(file, mode)
      reject()
    }
    await chmod(file, 0o600)
    await symlink(dir, join(root, 'link'))
    reject(join(root, 'link')).clear()
    assert.equal(await readFile(file, 'utf8'), valid)
    for (const invalid of ['private-canary{', JSON.stringify([row, row]),
      ...[{ version: 2 }, { token: 'private-canary' }, { numericChatId: 22 }, { officialChatId: 'foreign' },
        { personalAccountId: '43' }, { cliUserOpenId: 'ou_other' }, { boundAt: 'bad' }]
        .map(patch => JSON.stringify([row, { ...row, numericChatId: '22', ...patch }]))]) {
      await writeFile(file, invalid)
      reject()
    }
    assert.ok(!/private-canary|oc_valid|ou_cli|42|23|victim/.test(warnings.join('')))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a group proof indexed after three empty searches still binds within the original window', async () => {
  let now = time
  const registry = new PersonalWebChatBindingRegistry(() => now, undefined, () => {}, async ms => { now += ms })
  const event = observation(registry)
  now += 37_471
  event.create_time_ms = now
  const stamp = String(now)
  const message = { message_id: 'om_proof', chat_id: 'oc_group', create_time: stamp, update_time: stamp }
  const searches: number[] = []
  const broker = new LarkCliUserReadBroker(args => {
    let data
    if (args[2].endsWith('user_info')) data = { open_id: 'ou_owner' }
    else if (args[2].endsWith('messages/search')) {
      searches.push(now - event.create_time_ms)
      data = { has_more: false, items: searches.length <= 3 ? [] : [{
        id: 'opaque', display_info: 'snippet', meta_data: {
          ...message, from_id: 'ou_owner', is_p2p_chat: false, position: 3, type: 'text'
        }
      }] }
    } else {
      assert.ok(args[2].endsWith('messages/mget'))
      data = { items: [{
        ...message, msg_type: 'text', message_position: '3', deleted: false, updated: false,
        sender: { id: 'ou_owner', id_type: 'open_id', sender_type: 'user', tenant_key: 'sample' },
        body: { content: JSON.stringify({ text: event.text }) }
      }] }
    }
    // Feed the response through the pipe so the generated proof stays out of argv.
    const child = spawn('node', ['-e', `
      const input = require('node:fs').readFileSync(0, 'utf8')
      process.stdout.write(input.split('\\n')[0])
    `])
    child.stdin.write(JSON.stringify({ ok: true, identity: 'user', data }) + '\n')
    return child
  })
  assert.ok(await registry.verifyAndBind(event, broker))
  assert.deepEqual(searches, [0, 1500, 4500, 10500])
  assert.equal(registry.lookup('42', '23')?.chatId, 'oc_group')
})

test('empty searches back off and stop before expiry without allowing replay', async () => {
  let now = time
  const logs: string[] = []
  const registry = new PersonalWebChatBindingRegistry(() => now, undefined, line => logs.push(line),
    async ms => { now += ms })
  const event = observation(registry)
  now += 97_000
  event.create_time_ms = now
  const searches: number[] = []
  assert.equal(await registry.verifyAndBind(event, {
    async proofGroups() {
      searches.push(now - event.create_time_ms)
      return { selfId: 'ou_cli', ids: [] }
    }
  }), false)
  assert.deepEqual(searches, [0, 1500, 4500, 10500, 20500])
  assert.equal(JSON.parse(logs.at(-1)!).reason, 'no_match')
  assert.equal(await registry.verifyAndBind(event, found('oc_valid')), false)
  assert.equal(registry.lookup('42', '23'), undefined)
})

test('only empty proof results retry, within the original deadline and cancellation signal', async () => {
  let now = time
  const registry = new PersonalWebChatBindingRegistry(() => now)
  let calls = 0
  assert.ok(await registry.verifyAndBind(observation(registry), {
    async proofGroups() { return { selfId: 'ou_cli', ids: ++calls === 1 ? [] : ['oc_valid'] } }
  }))
  assert.equal(calls, 2)
  const controller = new AbortController()
  const pending = registry.verifyAndBind(observation(registry, '24'), {
    async proofGroups() { calls++; return { selfId: 'ou_cli', ids: [] } }
  }, controller.signal)
  await Promise.resolve()
  controller.abort()
  assert.equal(await pending, false)
  assert.equal(await registry.verifyAndBind(observation(registry, '25'), {
    async proofGroups() { calls++; now += 120_000; return { selfId: 'ou_cli', ids: [] } }
  }), false)
  assert.equal(calls, 4)
})
