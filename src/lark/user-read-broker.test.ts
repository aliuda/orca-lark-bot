import { spawn } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { LarkCliUserReadBroker, SearchParametersRejected, type UserScope } from './user-read-broker'

function fakeCli(self = 'ou_owner') {
  let now = 0
  const args: string[][] = []
  const cli = new LarkCliUserReadBroker(argv => {
    args.push(argv)
    // A real pipe, with no Lark executable. Reject any widening or malformed stdin.
    return spawn('node', ['-e', `
      let text = ''
      process.stdin.on('data', b => text += b).on('end', () => {
        const input = text ? JSON.parse(text) : {}
        const path = process.argv[1]
        const row = (message_id, chat_id) => ({
          message_id, chat_id, msg_type: 'text', create_time: '1700000001234', update_time: '1700000001234',
          chat_default_name: 'Demo', chat_type: 'group', message_position: '3', deleted: false, updated: false,
          sender: { sender_type: 'user', id: 'ou_owner', id_type: 'open_id', is_agent: false, tenant_key: 'sample' },
          body: { content: '{"text":"0123456789abcdef01234567"}' }
        })
        const items = [row('om_match', 'oc_group'), row('om_bad', 'oc_elsewhere'), row('om_missing')]
        const hit = (message_id, chat_id) => ({ id: 'opaque', display_info: 'untrusted', meta_data: {
          message_id, chat_id, create_time: '1700000001234', update_time: '1700000001234',
          position: 3, type: 'text', from_id: 'ou_owner', is_p2p_chat: false
        } })
        let data
        if (path.endsWith('user_info')) {
          if (text) process.exit(2)
          data = { open_id: process.argv[2] }
        } else if (path.endsWith('chats/search')) data = {items: [{chat_id: 'oc_group'}]}
        else if (path.endsWith('search')) {
          if (input.query === '0123456789abcdef01234567') data = {
            items: [hit('om_match', 'oc_group')], has_more: false, notice: ''
          }
          else if (input.query === 'omitted') data = { has_more: false }
          else if (input.query === 'null') data = { items: null }
          else if (input.query === 'malformed') data = { items: 'bad', has_more: false }
          else if (input.query === 'fail') process.exit(3)
          else if (input.query === 'rejected') {
            console.error(JSON.stringify({ok:false,identity:'user',error:{code:99992402,message:'private-canary'}}))
            process.exit(1)
          }
          else if (input.query === '000000000000000000000000') data = {
            items: [hit('om_match', 'oc_mismatch')], has_more: false, notice: ''
          }
          else {
            require('node:assert/strict').deepEqual(input, {
              query: 'private-canary',
              filter: {
                chat_type: 'group', chat_ids: ['oc_group'], from_ids: ['ou_sender'],
                time_range: { start_time: '1970-01-01T00:00:00Z', end_time: '1970-01-01T00:00:03Z' }
              }
            })
            data = {items: [hit('om_match', 'oc_group'), hit('om_foreign', 'oc_other'), hit('om_unknown'),
              hit('om_bad', 'oc_group'), hit('om_missing', 'oc_group'), {message_id:'om_decoy'}],
              has_more: true, page_token: 'more', notice: ''}
          }
        } else if (path.endsWith('mget')) {
          if (input.message_ids.some(id => !items.some(i => i.message_id === id))) process.exit(4)
          data = {items: items.filter(i => input.message_ids.includes(i.message_id))}
        } else {
          if (input.container_id !== 'oc_group' || input.page_size !== '50') process.exit(3)
          data = {items, has_more: true, page_token: 'next'}
        }
        console.log(JSON.stringify({ ok: true, identity: 'user', data, _notice: {update:{},skills:{}} }))
      })
    `, argv[2], self])
  }, () => now)
  const scope: UserScope = { chatId: 'oc_group', selfId: 'ou_owner', signal: new AbortController().signal,
    check: () => {}, foreign: () => {} }
  return { cli, args, scope, switchTo: (id: string) => { self = id }, advance: () => { now += 10_000 } }
}

test('broker verifies user_info and maps only four fixed single-page IM operations, passes input over stdin and guards every message', async () => {
  const { cli, args, scope } = fakeCli()
  const search = await cli.search(scope, { query: 'private-canary', sender: 'ou_sender', since: 1, until: 2001, pageToken: 'page-2' })
  assert.deepEqual(search.items.map(i => i.messageId), ['om_match'])
  assert.equal(search.pageToken, 'more')
  assert.equal(search.hasMore, true)
  const list = await cli.list(scope, { container: { type: 'chat', chatId: 'oc_group' }, pageSize: 50 })
  assert.deepEqual(list.items.map(i => i.messageId), ['om_match'])
  assert.equal(list.items[0].createTimeMs, 1700000001234)
  assert.equal(list.items[0].senderId, 'ou_owner')
  assert.equal(list.pageToken, 'next')
  assert.equal(list.hasMore, true)
  assert.deepEqual((await cli.chats('private-canary', scope.signal)).ids, ['oc_group'])
  assert.deepEqual((await cli.proofGroups({ code: '0123456789abcdef01234567', issued: 1700000000001, expires: 1700000120001 }, scope.signal)).ids, ['oc_group'])
  assert.deepEqual((await cli.proofGroups({ code: '0123456789abcdef01234567', issued: 1700000001400, expires: 1700000121400 }, scope.signal)).ids, [])
  assert.deepEqual((await cli.proofGroups({ code: '0123456789abcdef01234567', issued: 1699999881234, expires: 1700000001234 }, scope.signal)).ids, [])
  await assert.rejects(cli.proofGroups({ code: '000000000000000000000000', issued: 1700000000001,
    expires: 1700000120001 }, scope.signal))
  assert.equal(args[0][2], '/open-apis/authen/v1/user_info')
  assert.deepEqual(args.slice(1, 5).map(a => a[2]), ['messages/search', 'messages/mget', 'messages', 'chats/search']
    .map(s => '/open-apis/im/v1/' + s))
  for (const argv of args) {
    const post = argv[2].endsWith('messages/search')
    const paging = argv === args[1] ? { page_size: 20, page_token: 'page-2' } : { page_size: 20 }
    const input = argv[2].endsWith('user_info') ? [] : post ? ['--params', JSON.stringify(paging), '--data', '-'] : ['--params', '-']
    assert.deepEqual(argv, ['api', post ? 'POST' : 'GET', argv[2], '--as', 'user', ...input])
  }
  const other = fakeCli('ou_other')
  await assert.rejects(other.cli.mget(scope, ['om_match']))
  assert.deepEqual(other.args.map(a => a[2]), ['/open-apis/authen/v1/user_info'])
  await assert.rejects(fakeCli('').cli.mget(scope, ['om_match']))
})

test('CLI identity expires, errors invalidate it and revocation blocks the subsequent IM request', async () => {
  const { cli, scope, args, advance } = fakeCli()
  const get = () => cli.mget(scope, ['om_match'])
  const checks = () => args.filter(a => a[2].endsWith('user_info')).length
  await get()
  await get()
  assert.equal(checks(), 1)
  advance()
  await get()
  assert.equal(checks(), 2)
  await assert.rejects(cli.search(scope, { query: 'fail', since: 1, until: 2 }))
  await get()
  assert.equal(checks(), 3)
  const revoked = fakeCli()
  revoked.scope.check = () => { if (revoked.args.length) throw new Error('revoked') }
  await assert.rejects(revoked.cli.mget(revoked.scope, ['om_match']))
  assert.equal(revoked.args.length, 1)
})

test('abort kills the in-flight CLI and prevents a subsequent spawn', async () => {
  const ctrl = new AbortController()
  const { scope } = fakeCli()
  let started = 0
  let exited!: (signal: string | null) => void
  const stopped = new Promise<string | null>(resolve => { exited = resolve })
  const cli = new LarkCliUserReadBroker(() => {
    started++
    const child = spawn('node', ['-e', 'setTimeout(() => {}, 30000)'])
    child.on('exit', (_, signal) => exited(signal))
    return child
  })
  const read = () => cli.mget({ ...scope, signal: ctrl.signal }, ['om_anchor'])
  const pending = read()
  ctrl.abort()
  await assert.rejects(pending)
  assert.equal(await stopped, 'SIGKILL')
  await assert.rejects(read())
  assert.equal(started, 1)
})

test('message search accepts omitted and null items as empty results, rejecting malformed lists', async () => {
  const { cli, scope } = fakeCli()
  for (const query of ['omitted', 'null']) {
    const result = await cli.search(scope, { query, since: 1, until: 2 })
    assert.deepEqual(result.items, [])
    assert.equal(result.hasMore, false)
  }
  await assert.rejects(cli.search(scope, { query: 'malformed', since: 1, until: 2 }))
  await assert.rejects(cli.search(scope, { query: 'rejected', since: 1, until: 2 }),
    error => error instanceof SearchParametersRejected && !error.message.includes('private-canary'))
})

test('a bound Personal Web read refreshes the CLI identity even within the page cache', async () => {
  const { cli, scope, args, switchTo } = fakeCli()
  scope.binding = 'binding'
  await cli.mget(scope, ['om_match'])
  switchTo('ou_other')
  await assert.rejects(cli.mget(scope, ['om_match']))
  assert.deepEqual(args.map(a => a[2].split('/').pop()), ['user_info', 'mget', 'user_info'])
})
