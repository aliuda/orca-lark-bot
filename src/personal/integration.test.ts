import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchPayload } from '../bot/webhook-dispatcher'
import { MockLarkTransport } from '../mock-transport'
import * as main from '../worker'
import { PERSONAL_AI_MARKER } from './guard'
import { SidecarProcess } from './sidecar-process'

const temp: string[] = []
afterEach(async () => {
  await main.deactivate()
  main.setWorkerTestOverrides(null)
  for (const path of temp.splice(0)) await rm(path, { force: true, recursive: true })
})

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'personal-web-test-'))
  temp.push(path)
  return path
}

async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 6000
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('Condition not reached')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// A real pipe boundary with deterministic, offline events, including malformed and private data.
const fixture = `
  const fs = require('node:fs')
  const mode = process.argv[1]
  const frame = (data) => console.log(JSON.stringify(data))
  console.error('private-fixture-data')
  console.log('{broken private-fixture-data')
  console.log('null')
  require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
    const {cmd, id, params} = JSON.parse(line)
    const ok = (result) => frame({id, ok:true, result})
    if (cmd === 'install') {
      if (mode === 'crash') process.exit(1)
      if (mode === 'hang') return
      ok({installed:true})
    } else if (cmd === 'status') ok({logged_in:mode !== 'login', cookie:'private-fixture-data'})
    else if (cmd === 'login_start') ok({ascii_qr:'██ ▀', qr_url:'private-fixture-data'})
    else if (cmd === 'login_poll') ok({poll_state:'done'})
    else if (cmd === 'connect') {
      ok({connected:true, user_id:'personal-owner'})
      const message = (data) => frame({event:'message',
        self_user_id:'personal-owner',sender_type:'user',sender_id:'personal-owner',
        is_backfill:false,chat_id:'personal-chat',chat_type:'group',create_time_ms:Date.now(),
        message_id:'original',text:'/rOtTa confidential request', ...data
      })
      if (mode === 'yield' || mode === 'fallback') {
        if (mode === 'yield') {
          const dm = {chat_type:'p2p',chat_id:'7450001'}
          message({...dm,message_id:'71001',text:'/ANNA hi'})
          message({...dm,message_id:'71002',text:'plain DM'})
          message({...dm,message_id:'71003',text:'/anna'})
          message({...dm,message_id:'71007',text:'/ai alias'})
          message({...dm,message_id:'71008',text:'@Owner review',at_self:true,self_tags:['@Owner']})
          message({chat_id:'7450002',message_id:'71004',text:' /anna：测试   一下 '})
          message({chat_id:'7450003',message_id:'71005',text:'/anna unlisted'})
          message({chat_id:'7450003',message_id:'71005',text:'/anna unlisted'})
        } else {
          message({chat_id:'7450004',message_id:'71006',root_id:'0',text:'/anna fallback'})
        }
        // Ordered wire marker, so tests know accept() has started for every frame.
        frame({event:'reconnecting'})
        return
      }
      if (mode === 'paired') {
        const dm = {chat_type:'p2p',chat_id:'oc_dm'}
        message({...dm,message_id:'prefix',text:'/anna official'})
        message({...dm,message_id:'mention',at_self:true,self_tags:['@_user_1'],text:'@_user_1 review'})
        message({chat_type:'p2p',chat_id:'oc_other',message_id:'other',text:'/anna another DM'})
        return
      }
      message({message_id:'other',sender_id:'another'})
      message({message_id:'app',sender_type:'app'})
      message({message_id:'fake',self_user_id:'another',sender_id:'another'})
      message({message_id:'replay',is_backfill:true})
      message({message_id:'unknown',is_backfill:null})
      message({message_id:'echo',text:'/anna loop [AI回复]'})
      message({message_id:'typed',text:'@self plain'})
      message({message_id:'old',create_time_ms:Date.now()-601000})
      message({root_id:'existing-root'}); message({root_id:'existing-root'})
      message({message_id:'mention',at_self:true,self_tags:['@_user_1'],text:'@_user_1 review'})
    } else if (cmd === 'send_reply') {
      fs.appendFileSync('sends', JSON.stringify(params)+'\\n')
      if (mode === 'uncertain') process.exit(2)
      ok({sent:true,message_id:'posted'})
    } else process.exit(3)
  })
`

async function mount(mode = 'ok', enabled = false, dir?: string, yieldWindowMs?: number) {
  const dataDir = dir ?? join(await root(), 'data')
  const calls: { payload: BotDispatchPayload; url?: string }[] = []
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot' })
  let starts = 0, exits = 0
  main.setWorkerTestOverrides({
    yieldWindowMs,
    personalWeb: { dataDir, spawn: () => {
      starts++
      const child = mode === 'missing'
        ? spawn(join(dataDir, 'non-existent-python'), [])
        : spawn('node', ['-e', fixture, mode], { cwd: dataDir })
      child.on('close', () => { exits++ })
      return child
    } },
    createTransport: async () => transport,
    createDispatcher: () => ({
      async dispatch(payload, options) {
        calls.push({ payload, url: options?.webhookUrl })
        return { accepted: true }
      }
    }),
    startCallbackServer: false
  })
  const host = mockHost({
    settings: {
      appId: 'cli_app', autoConnect: true, targetBot: 'anna', webhookUrl: 'https://bot.test/default',
      ...(mode === 'yield' ? {
        allowedChatIds: 'oc_allow', allowGroupPrefixWithoutMention: true, allowOwnerInUnlistedGroups: true,
        personalWebTriggerPrefix: '/ai'
      } : {}),
      botRoutes: 'Rotta=https://bot.test/extra', ...(enabled ? { personalWebEnabled: true } : {})
    },
    secrets: { [main.SECRET_APP_SECRET]: 'official-credential' }
  })
  const worker = await mountWorker(main, { host })
  const engine = main.getActiveBridgeController()!.engine
  return { dataDir, calls, worker, engine, host, transport, starts: () => starts, exits: () => exits }
}

test('personal defaults off, status and login do not implicitly opt in or touch disk', async () => {
  const { worker, starts, dataDir } = await mount()
  assert.deepEqual(await worker.request('personalWeb.status'), { enabled: false, state: 'disabled' })
  assert.equal((await worker.request('personalWeb.login')).enabled, false)
  await worker.request('personalWeb.disable')
  await worker.deactivate()
  assert.equal(starts(), 0)
  await assert.rejects(access(dataDir))
})

function officialDm(transport: MockLarkTransport, messageId: string, text: string) {
  return transport.simulateIncoming({
    messageId, chatId: 'oc_dm', chatType: 'p2p', senderOpenId: 'ou_owner', senderType: 'user',
    messageType: 'text', text, mentions: [], createTimeMs: Date.now(), rawContent: JSON.stringify({ text })
  })
}

for (const first of ['official', 'personal']) {
  test(first + ' first: only official dispatches Owner DM, allowed and unlisted groups across ID spaces', async () => {
    const { worker, transport, calls, dataDir } = await mount('yield')
    const { code } = await worker.request('bridge.generatePairingCode')
    await officialDm(transport, 'om_pair', '/pair ' + code)
    async function official() {
      await officialDm(transport, 'om_dm', '/anna hi')
      await officialDm(transport, 'om_plain', 'plain DM')
      await officialDm(transport, 'om_empty', '/anna')
      await officialDm(transport, 'om_alias', '/ai alias')
      await transport.simulateIncoming({
        messageId: 'om_self', chatId: 'oc_dm', chatType: 'p2p', senderOpenId: 'ou_owner',
        senderType: 'user', messageType: 'text', text: '@_user_1 review', createTimeMs: Date.now(),
        mentions: [{ key: '@_user_1', openId: 'ou_owner' }], rawContent: '{}'
      })
      for (const [chatId, text] of [['oc_allow', '/anna 测试\n一下'], ['oc_unl', '/anna unlisted']]) {
        await transport.simulateIncoming({
          messageId: 'om_' + chatId, chatId, chatType: 'group', senderOpenId: 'ou_owner',
          senderType: 'user', rawSenderType: 'user', messageType: 'text', text, mentions: [],
          createTimeMs: Math.floor(Date.now() / 1000), rawContent: JSON.stringify({ text })
        })
      }
    }
    if (first === 'official') await official()
    await worker.request('personalWeb.enable')
    await until(async () => (await worker.request('personalWeb.status')).state === 'reconnecting')
    if (first === 'personal') {
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.equal(calls.length, 0)
      await assert.rejects(access(join(dataDir, 'ledger.json')))
      await official()
    }
    await new Promise(resolve => setTimeout(resolve, 700))
    assert.deepEqual(calls.map(c => c.payload.message_id),
      ['om_dm', 'om_plain', 'om_alias', 'om_self', 'om_oc_allow', 'om_oc_unl'])
    assert.ok(calls.every(c => c.payload.target_bot === 'anna' && !c.payload.request_id.startsWith('pweb_')))
    assert.equal(calls[0].payload.text, 'hi')
    assert.equal(calls[1].payload.text, 'plain DM')
    await assert.rejects(access(join(dataDir, 'ledger.json')))
    await assert.rejects(access(join(dataDir, 'sends')))
  })
}

for (const state of ['connected', 'offline'] as const) {
  test('personal fallback completes once with official ' + state, async () => {
    const { worker, transport, calls, dataDir, engine } = await mount('fallback', false, undefined,
      state === 'offline' ? 60_000 : 350)
    const { code } = await worker.request('bridge.generatePairingCode')
    await officialDm(transport, 'om_pair', '/pair ' + code)
    // Mere receipt (bare prefix disallowed) must not suppress a matching trigger.
    await transport.simulateIncoming({
      messageId: 'om_ignored', chatId: 'oc_ignored', chatType: 'group', senderOpenId: 'ou_owner',
      senderType: 'user', rawSenderType: 'user', messageType: 'text', text: '/anna fallback',
      mentions: [], createTimeMs: Date.now(), rawContent: '{}'
    })
    transport.simulateStatus(state)
    await worker.request('personalWeb.enable')
    await until(async () => (await worker.request('personalWeb.status')).state === 'reconnecting')
    const ledger = join(dataDir, 'ledger.json')
    if (state === 'connected') {
      assert.equal(calls.length, 0)
      await assert.rejects(access(ledger))
      await until(() => calls.length > 0)
    }
    assert.equal(calls.length, 1)
    const requestId = calls[0].payload.request_id
    assert.ok(requestId.startsWith('pweb_'))
    assert.equal((await engine.handleBotComplete({ requestId, answer: 'answer' })).ok, true)
    assert.equal((await engine.handleBotComplete({ requestId, answer: 'duplicate' })).ok, false)
    assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')).entries.map((e: {status: string}) => e.status), ['sent'])
    const sent = JSON.parse(await readFile(join(dataDir, 'sends'), 'utf8'))
    assert.deepEqual([sent.chat_id, sent.root_id, sent.parent_id], ['7450004', '71006', '71006'])
  })
}

for (const action of ['disable', 'logout', 'unload']) {
  test(action + ' cancels personal coordination before the delivery lock', async () => {
    const { worker, calls, dataDir } = await mount('fallback', true, undefined, 350)
    await until(async () => (await worker.request('personalWeb.status')).state === 'reconnecting')
    if (action === 'unload') await worker.deactivate()
    else await worker.request('personalWeb.' + action)
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(calls.length, 0)
    await assert.rejects(access(join(dataDir, 'ledger.json')))
  })
}

test('paired Bot DM belongs to the official channel for both prefixes and self mentions', async () => {
  const { worker, calls, transport, dataDir } = await mount('paired')
  const { code } = await worker.request('bridge.generatePairingCode')
  await officialDm(transport, 'om_pair', '/pair ' + code)
  await officialDm(transport, 'om_trigger', '/anna official')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].payload.message_id, 'om_trigger')
  await worker.request('personalWeb.enable')
  await until(() => calls.some(c => c.payload.text.endsWith('another DM')))
  assert.equal(calls.length, 2)
  assert.ok(calls[1].payload.request_id.startsWith('pweb_'))
  assert.equal(JSON.parse(await readFile(join(dataDir, 'ledger.json'), 'utf8')).entries.length, 1)
})

test('a newly paired Bot DM cannot receive an outstanding personal reply', async () => {
  const { worker, calls, transport, dataDir, engine } = await mount('paired', true)
  await until(() => calls.length === 3)
  const requestId = calls.find(c => c.payload.text.endsWith('official'))!.payload.request_id
  const { code } = await worker.request('bridge.generatePairingCode')
  await officialDm(transport, 'om_pair', '/pair ' + code)
  assert.equal((await engine.handleBotComplete({ requestId, answer: 'late' })).code, 'already_settled')
  await assert.rejects(access(join(dataDir, 'sends')))
})

test('personal enable, private QR, guarded webhooks, inline-only tools and coordinated logout', async () => {
  const { worker, engine, host, calls, starts, exits, dataDir, transport } = await mount('login')
  await worker.request('personalWeb.enable')
  await worker.request('personalWeb.enable')
  const login = await worker.request('personalWeb.login')
  assert.equal(login.qr, '██ ▀')
  assert.equal(login.state, 'waiting_for_scan')
  assert.equal(starts(), 1)
  assert.equal(host.data().settings.personalWebEnabled, true)
  await until(() => calls.length >= 2)
  assert.equal(calls.length, 2)
  const route = calls.find(c => c.payload.target_bot === 'Rotta')!
  const mention = calls.find(c => c.payload.target_bot === 'anna')!
  assert.equal(route.url, 'https://bot.test/extra')
  assert.equal(mention.url, 'https://bot.test/default')
  assert.ok(mention.payload.text.endsWith('review'))
  assert.ok(route.payload.text.endsWith('confidential request'))
  assert.ok(!JSON.stringify(calls).includes('personal-chat'))
  const { request_id: requestId, conversation_key: conversationKey } = route.payload
  assert.ok(requestId.startsWith('pweb_') && conversationKey.startsWith('pweb_'))
  for (const refused of await Promise.all([
    engine.handleBotOpenThread({requestId, introMarkdown: 'intro'}),
    engine.handleBotAsk({conversationKey, args:{}}),
    engine.handleBotItemCard({conversationKey, card:{}}),
    engine.handleBotNotify({conversationKey, text:'test'}),
    engine.handleBotSendImage({conversationKey, imagePath:'/no/file.png'}),
    engine.handleBotChatHistory({requestId}),
    engine.handleBotChatHistory({conversationKey}),
    engine.handleBotComplete({requestId, answer:'bad', replyMode:'thread'})
  ])) assert.equal(refused.code, 'forbidden')
  const card = await engine.acceptCardAction({operatorOpenId:'ou_owner', value:{conversation_key:conversationKey}})
  assert.equal(card.response.toast?.type, 'error')
  assert.equal(card.completion, undefined)
  assert.equal((await engine.handleBotProgress({requestId, text:'working'})).ok, true)
  const results = await Promise.all(['done', 'duplicate'].map(answer => engine.handleBotComplete({requestId, answer})))
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal(results.find(r => !r.ok)?.code, 'already_settled')
  const sends = (await readFile(join(dataDir, 'sends'), 'utf8')).trim().split('\n')
  assert.equal(sends.length, 1)
  const sent = JSON.parse(sends[0])
  assert.equal(sent.chat_id, 'personal-chat')
  assert.equal(sent.root_id, 'existing-root')
  assert.equal(sent.parent_id, 'original')
  assert.ok(sent.text.includes(PERSONAL_AI_MARKER))
  assert.equal(transport.cardReplies.length, 0)
  const status = await worker.request('personalWeb.status')
  assert.deepEqual(status, { enabled: true, state: 'connected' })
  assert.ok(!/private-fixture-data|confidential request|personal-owner|██/.test(
    JSON.stringify([worker.logs, worker.posts, host.data(), status, engine.getSnapshot()])))
  await writeFile(join(dataDir, 'session.json'), 'private-fixture-data', {mode:0o600})
  await writeFile(join(dataDir, '.session-test.tmp'), 'partial', {mode:0o600})
  await worker.request('personalWeb.logout')
  await assert.rejects(access(join(dataDir, '.session-test.tmp')))
  assert.equal(exits(), 1)
  assert.equal(host.data().settings.personalWebEnabled, false)
  await assert.rejects(access(join(dataDir, 'session.json')))
  assert.equal((await engine.handleBotComplete({requestId:mention.payload.request_id, answer:'late'})).ok, false)
  assert.equal(engine.getSnapshot().connection.state, 'connected')
})

test('crash during send auto-restarts without replaying the send or accepting stale completions', async () => {
  const first = await mount('uncertain', true)
  await until(() => first.calls.length >= 2)
  const requestId = first.calls[0].payload.request_id
  const input = { requestId, answer:'one attempt' }
  assert.equal((await first.engine.handleBotComplete(input)).code, 'unavailable')
  assert.deepEqual(await first.engine.handleBotComplete(input), {
    ok: false, code: 'unavailable', message: 'Personal Web sidecar is not connected.'
  })
  await until(async () => first.starts() === 2 && (await first.worker.request('personalWeb.status')).state === 'connected')
  assert.equal((await first.engine.handleBotComplete(input)).code, 'not_found')
  assert.equal(first.calls.length, 2)
  await first.worker.deactivate()
  assert.equal(first.exits(), 2)
  const second = await mount('ok', true, first.dataDir)
  await until(async () => (await second.worker.request('personalWeb.status')).state === 'connected')
  assert.equal((await second.engine.handleBotComplete(input)).ok, false)
  await second.worker.request('personalWeb.disable')
  assert.equal(second.calls.length, 0)
  assert.equal(second.exits(), 1)
  assert.equal((await readFile(join(first.dataDir, 'sends'), 'utf8')).trim().split('\n').length, 1)
})

for (const mode of ['missing', 'crash', 'hang']) {
  test('personal ' + mode + ' leaves official pairing and delivery operational, unload reaps child', async () => {
    const { worker, engine, transport, calls, starts, exits } = await mount(mode, true)
    await until(() => starts() === 1)
    if (mode !== 'hang') await until(async () => (await worker.request('personalWeb.status')).state === 'error')
    assert.equal(engine.getSnapshot().connection.state, 'connected')
    const { code } = await worker.request('bridge.generatePairingCode')
    for (const text of ['/pair ' + code, 'official message']) {
      await transport.simulateIncoming({
        messageId: 'om_' + calls.length + text.length, senderType:'user', chatType:'p2p',
        chatId:'oc_dm', senderOpenId:'ou_owner', senderName:'Owner', messageType:'text',
        text, mentions:[], createTimeMs:Date.now(), rawContent:JSON.stringify({text})
      })
    }
    assert.equal(calls.length, 1)
    assert.equal((await engine.handleBotComplete({requestId:calls[0].payload.request_id, answer:'official reply'})).ok, true)
    assert.ok(transport.cardReplies.length > 0)
    if (mode === 'crash') {
      await worker.request('personalWeb.disable')
      await new Promise(resolve => setTimeout(resolve, 1100))
      assert.equal(starts(), 1)
    }
    await worker.deactivate()
    assert.equal(exits(), 1)
    assert.ok(!JSON.stringify(worker.logs).includes('private-fixture-data'))
  })
}

test('persisted opt-in restores the session and MCP completes inline once across a WebSocket drop', async () => {
  const dataDir = await root()
  const session = JSON.stringify({ user_id: 'owner', cookies: { mock: 'offline' } })
  await writeFile(join(dataDir, 'session.json'), session, {mode:0o600})
  const calls: BotDispatchPayload[] = []
  let now = Date.now()
  const offline = `
import sys, time, threading, pathlib, json
sys.path.insert(0, 'sidecar/personal-web')
from sidecar import Sidecar
class Offline:
    def connect(self, session):
        message = dict(message_id='m', chat_id='c', chat_type='p2p', sender_id='owner',
                       sender_type='user', self_user_id='owner', create_time_ms=int(time.time()*1000),
                       text='/ai test', is_backfill=False, at_self=False)
        def push():
            for i in range(5):
                bridge.emit_message(dict(message, message_id=str(i)))
            bridge._connection_changed('reconnecting')
        threading.Timer(0.1, push).start()
    def send_reply(self, chat_id, text, root_id, parent_id):
        assert chat_id == 'c' and root_id == parent_id
        with (pathlib.Path(sys.argv[1])/'reply').open('a', encoding='utf8') as out:
            print(json.dumps([parent_id, text]), file=out)
        if parent_id == '0':
            bridge._connection_changed('connected')
        return {'message_id':'42'}
    def disconnect(self):
        pass
bridge = Sidecar(sys.argv[1], adapter=Offline())
bridge._install = lambda params: {'installed':True}
bridge.run()
`
  main.setWorkerTestOverrides({
    personalWeb: { dataDir, spawn: () => spawn('python3', ['-B', '-u', '-c', offline, dataDir]) },
    runtimeFilePath: null,
    now: () => now,
    createDispatcher: () => ({
      async dispatch(payload) { calls.push(payload); return { accepted:true } }
    })
  })
  const host = mockHost({settings: {
    autoConnect:false, targetBot:'anna', webhookUrl:'https://bot.test/default',
    personalWebEnabled:true, personalWebTriggerPrefix:'/ai'
  }})
  const worker = await mountWorker(main, { host })
  await until(async () => calls.length === 5 && (await worker.request('personalWeb.status')).state === 'reconnecting')
  assert.ok(calls.every(c => c.request_id.startsWith('pweb_')))
  const server = main.getActiveBridgeController()!.getCallbackServer()!
  const headers = { Authorization:'Bearer ' + server.getToken(), 'Content-Type':'application/json' }
  const complete = async (request_id: string, reply_mode?: string) => {
    const response = await fetch(server.getCallbackUrl() + '/mcp', {
      method: 'POST', headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'lark_bridge_complete', arguments: { request_id, answer: 'offline answer', reply_mode } }
      })
    })
    assert.equal(response.status, 200)
    const { result } = await response.json() as { result: { isError: boolean, content: { text: string }[] } }
    const outcome = JSON.parse(result.content[0].text)
    assert.equal(result.isError, !outcome.ok)
    return outcome
  }
  assert.equal((await complete(calls[0].request_id, 'thread')).code, 'forbidden')
  for (const [i, mode] of ['inline', undefined].entries()) {
    const id = calls[i].request_id
    assert.deepEqual(await complete(id, mode), { ok: true, reply_mode: 'inline' })
    assert.deepEqual(await complete(id, mode), {
      ok: false, code: 'already_settled', message: 'Personal Web request was already answered or cancelled.'
    })
    assert.deepEqual(await worker.request('personalWeb.status'), { enabled: true, state: 'connected' })
  }
  const send = () => fetch(server.getCallbackUrl() + '/callback/complete', {
    method:'POST', headers,
    body:JSON.stringify({request_id:calls[2].request_id, answer:'offline answer'})
  })
  assert.equal((await send()).status, 200)
  assert.equal((await send()).status, 409)
  const engine = main.getActiveBridgeController()!.engine
  assert.ok((await engine.handleBotFail({requestId:calls[3].request_id, error:'cancelled'})).ok)
  assert.equal((await complete(calls[3].request_id)).code, 'already_settled')
  now += 86_400_000
  for (const id of [calls[4].request_id, 'pweb_unknown']) {
    assert.deepEqual(await complete(id), {
      ok: false, code: 'not_found', message: 'Personal Web request not found or expired.'
    })
  }
  const replies = (await readFile(join(dataDir, 'reply'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies, ['0', '1', '2'].map(id => [id, 'offline answer\n\n' + PERSONAL_AI_MARKER]))
  assert.equal(await readFile(join(dataDir, 'session.json'), 'utf8'), session)
  await worker.request('personalWeb.logout')
  assert.equal((await complete(calls[0].request_id)).code, 'unavailable')
  await assert.rejects(access(join(dataDir, 'session.json')))
})

test('unanswered send command times out once and never writes a second command', async () => {
  const directory = await root()
  const child = spawn('node', ['-e', `
    process.stdin.on("data", data => require("node:fs").appendFileSync("calls", data))
  `], {cwd: directory})
  const pipe = new SidecarProcess(child, () => {}, () => {})
  try {
    await assert.rejects(pipe.request('send_reply', {}, 350))
    await until(() => access(join(directory, 'calls')).then(() => true, () => false))
  } finally { await pipe.stop() }
  assert.equal((await readFile(join(directory, 'calls'), 'utf8')).trim().split('\n').length, 1)
})
