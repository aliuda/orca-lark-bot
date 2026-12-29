import { spawn } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { LarkCliUserReadBroker, type UserScope } from './user-read-broker'

function fakeCli(self = 'ou_owner') {
  const args: string[][] = []
  const cli = new LarkCliUserReadBroker(argv => {
    args.push(argv)
    // A real pipe, with no Lark executable. Reject any widening or malformed stdin.
    return spawn('node', ['-e', `
      let text = ''
      process.stdin.on('data', b => text += b).on('end', () => {
        const input = JSON.parse(text)
        const path = process.argv[1]
        const row = (message_id, chat_id) => ({
          message_id, chat_id, msg_type: 'text', create_time: '1234',
          sender: { sender_type: 'user', id: 'ou_owner' }, body: { content: '{"text":"0123456789abcdef01234567"}' }
        })
        const items = [row('om_match', 'oc_group'), row('om_bad', 'oc_elsewhere'), row('om_missing')]
        let data
        if (path.endsWith('chats/search')) data = {items: [{chat_id: 'oc_group'}]}
        else if (path.endsWith('search')) {
          if (input.query === '0123456789abcdef01234567') data = {items: ['om_match']}
          else {
            require('node:assert/strict').deepEqual(input, {
              query: 'private-canary',
              filter: {
                chat_type: 'group', chat_ids: ['oc_group'], from_ids: ['ou_sender'],
                time_range: { start_time: '1970-01-01T00:00:00.001Z', end_time: '1970-01-01T00:00:03.000Z' }
              }
            })
            data = {items: items.map(i => i.message_id), has_more: true, page_token: 'more'}
          }
        } else if (path.endsWith('mget')) data = {items: items.filter(i => input.message_ids.includes(i.message_id))}
        else {
          if (input.container_id !== 'oc_group' || input.page_size !== '50') process.exit(3)
          data = {items}
        }
        console.log(JSON.stringify({ ok: true, identity: 'user', meta: {user_open_id: process.argv[2]}, data }))
      })
    `, argv[2], self])
  })
  const scope: UserScope = { chatId: 'oc_group', selfId: 'ou_owner', signal: new AbortController().signal,
    check: () => {}, foreign: () => {} }
  return { cli, args, scope }
}

test('broker maps only four fixed single-page operations, passes input over stdin and guards every message', async () => {
  const { cli, args, scope } = fakeCli()
  const search = await cli.search(scope, { query: 'private-canary', sender: 'ou_sender', since: 1, until: 3000, pageToken: 'page-2' })
  assert.deepEqual(search.items.map(i => i.messageId), ['om_match'])
  assert.equal(search.pageToken, 'more')
  assert.equal(search.hasMore, true)
  const list = await cli.list(scope, { container: { type: 'chat', chatId: 'oc_group' }, pageSize: 50 })
  assert.deepEqual(list.items.map(i => i.messageId), ['om_match'])
  assert.deepEqual((await cli.chats('private-canary', scope.signal)).ids, ['oc_group'])
  assert.deepEqual((await cli.proofGroups({ code: '0123456789abcdef01234567', issued: 1, expires: 120001 }, scope.signal)).ids, ['oc_group'])
  assert.deepEqual((await cli.proofGroups({ code: '0123456789abcdef01234567', issued: 1400, expires: 121400 }, scope.signal)).ids, [])
  assert.deepEqual(args.slice(0, 4).map(a => a[2]), ['messages/search', 'messages/mget', 'messages', 'chats/search']
    .map(s => '/open-apis/im/v1/' + s))
  for (const argv of args) {
    const post = argv[2].endsWith('messages/search')
    const paging = argv === args[0] ? { page_size: 20, page_token: 'page-2' } : { page_size: 20 }
    const input = post ? ['--params', JSON.stringify(paging), '--data', '-'] : ['--params', '-']
    assert.deepEqual(argv, ['api', post ? 'POST' : 'GET', argv[2], '--as', 'user', ...input])
  }
  const other = fakeCli('ou_other')
  await assert.rejects(other.cli.mget(scope, ['om_match']))
  await assert.rejects(fakeCli('').cli.mget(scope, ['om_match']))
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
