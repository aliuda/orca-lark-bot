#!/usr/bin/env node
// Local approved development load only. No command line secrets, raw RPC output or QR URLs.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const cli = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca')
const command = process.argv[2]
const actions = ['enable', 'login', 'status', 'disable', 'logout']
if (!actions.includes(command) || process.argv.length !== 3) {
  console.error('Usage: node scripts/personal-web.mjs ' + actions.join('|'))
  process.exit(2)
}

function rpc(action) {
  try {
    const raw = execFileSync(cli, [
      'plugin', 'dev', 'request', plugin, 'personalWeb.' + action,
      '--environment', 'local', '--timeout-ms', '120000', '--json'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 125000 })
    const reply = JSON.parse(raw)
    if (reply.ok && reply.result.name === 'personalWeb.' + action) return reply.result.result
  } catch { /* do not echo nested errors */ }
  throw new Error('Orca request failed. Use an approved local dev load of this checkout (see README).')
}

// Only explicit enable provisions Python. The worker never starts pip or an installer subprocess.
function preparePython() {
  console.error('Checking the private Python environment…')
  try {
    execFileSync('python3', ['-I', '-B', join(plugin, 'sidecar', 'personal-web', 'installer.py'), '--prepare'],
      { stdio: 'ignore', timeout: 240000 })
  } catch {
    throw new Error('Python setup failed. Check python3, venv, pip and PyPI connectivity.')
  }
}

try {
  if (command === 'enable') {
    rpc('status') // Confirm an approved worker before making any local changes.
    console.error('Unofficial Web client. Account restrictions are possible. Replies are visible in the source chat.')
    preparePython()
  }
  if (command === 'login' && !process.stdout.isTTY) throw new Error('Use login in a private interactive terminal.')
  let result = rpc(command)
  if (command === 'enable') {
    const deadline = Date.now() + 100000
    while (result.state === 'starting' && Date.now() < deadline) {
      await delay(1000)
      result = rpc('status')
    }
  }
  if (command === 'login' && result.qr) {
    if (!process.stdout.isTTY || /[^ ▄▀█\n]/u.test(result.qr)) throw new Error('Use login in a private interactive terminal.')
    console.log('Scan with Feishu and confirm on your phone. Keep this QR private.')
    console.log(result.qr.split('\n').map(line => '\x1b[30;47m' + line + '\x1b[0m').join('\n'))
    const deadline = Date.now() + 125000
    while (result.state === 'waiting_for_scan' && Date.now() < deadline) {
      await delay(2000)
      result = rpc('status')
    }
  }
  console.log(JSON.stringify({ enabled: result.enabled, state: result.state, error: result.error }))
  if (result.error || (command === 'login' && result.state !== 'connected')) process.exitCode = 1
} catch (error) {
  console.error(error.code ? 'Unable to prepare the private runtime directory.' : error.message)
  process.exitCode = 1
}
