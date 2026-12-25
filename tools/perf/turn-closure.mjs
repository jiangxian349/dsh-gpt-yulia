// Compare the same Runtime -> AppServer -> Conversation call chain in both
// revisions. The peer and stdio are simulated, no subprocess or network.
import assert from 'node:assert/strict'
import child from 'node:child_process'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { resolve, dirname } from 'node:path'
import { writeFileSync, mkdirSync } from 'node:fs'

const [src = '.', output, iterations = '250'] = process.argv.slice(2)
const count = Number(iterations)
assert.ok(Number.isSafeInteger(count) && count > 0)
let peer
class Peer extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode = null
  stdin = new Writable({
    write: (bytes, _encoding, done) => {
      const row = JSON.parse(bytes)
      queueMicrotask(() => {
        if (row.method === 'initialize') this.send({ id: row.id, result: {} })
        if (row.method === 'turn/start') this.send({ id: row.id, result: { turn: { id: 'turn' } } })
        done()
      })
    },
  })
  send(row) {
    this.stdout.write(JSON.stringify(row) + '\n')
  }
  exit() {
    this.exitCode = 0
    this.emit('exit', 0)
  }
  async eof() {
    this.stdout.end()
    await tick()
    this.emit('close', 0)
  }
  kill() {
    this.exitCode = 9
    return true
  }
}
child.spawn = (file) => {
  assert.equal(file, 'fake-cli')
  peer = new Peer()
  return peer
}
net.Socket.prototype.connect = () => {
  throw Error('no network allowed')
}
syncBuiltinESMExports()
const load = (f) => import(pathToFileURL(resolve(src, 'chatgpt', f + '.js')))
const { Runtime } = await load('index')
const { Conversation } = await load('conversation')
const same = resolve(src) === resolve('.')
const engine = same ? (await load('native')).engine : 'baseline'
if (same) assert.equal(engine, process.env.DSH_YULIA_ENGINE)
const users = [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }]
const stats = {
  source: resolve(src),
  engine,
  iterations: count,
  node: process.version,
  time: new Date(),
  scenarios: {},
}
const alarm = setTimeout(() => {
  throw Error('stalled fixture')
}, 60000)
async function trial(mode, i) {
  const rt = new Runtime({}, { proxy: { mode: 'none' }, timeout: 3000, autoRepair: false }, async () => ({
    file: 'fake-cli',
    args: [],
    env: {},
  }))
  const rpc = await rt.open()
  const session = new Conversation(rpc, 'thread', 'sig', new Map(), 3000)
  rt.sessions.set('session', session)
  rt.threads.set('thread', session)
  const step = session.step(users, users, undefined, undefined, undefined, { budget: 1e6 })
  const msg = (method, p) => ({ method, params: { threadId: 'thread', turnId: 'turn', ...p } })
  const answer = 'answer ' + i + ' 你🌿好' + ' extra text'.repeat(i % 11)
  const first = step.next()
  await tick()
  peer.send(msg('item/agentMessage/delta', { itemId: 'i', delta: answer.slice(0, 6) }))
  assert.equal((await first).value.type, 'block-start')
  if (mode === 'exitBeforeRead') peer.exit()
  const item = msg('item/completed', { item: { type: 'agentMessage', id: 'i', text: answer } })
  const terminal = msg('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const bytes = Buffer.from(
    JSON.stringify(item) +
      '\r\n' +
      (mode === 'missingTerminal'
        ? ''
        : JSON.stringify(terminal) + (i % 2 === 1 || mode === 'normal' ? '\n' : '')),
  )
  const split = (i * 17) % bytes.length
  peer.stdout.write(bytes.subarray(0, split))
  peer.stdout.write(bytes.subarray(split))
  if (mode !== 'normal') {
    if (mode !== 'exitBeforeRead') peer.exit()
    await peer.eof()
  }
  let text = '',
    reason,
    blocks = 0
  try {
    for (;;) {
      const { value, done } = await step.next()
      if (done) {
        reason = value
        break
      }
      if (value.type === 'text-delta') text += value.text
      if (value.type === 'block-end') {
        assert.equal(value.block.text, answer)
        blocks++
      }
    }
  } catch (e) {
    if (e.code !== 'TRANSPORT') throw e
    reason = e.code
  }
  if (mode === 'normal') {
    peer.exit()
    await peer.eof()
  }
  await rt.close()
  assert.equal(rpc.pending.size + rt.threads.size + rt.sessions.size, 0)
  return { reason, complete: text === answer && blocks === 1 }
}
for (const mode of ['normal', 'exitBeforeRead', 'completedBeforeExit', 'missingTerminal']) {
  const totals = { delivered: 0, rejected: 0, falseSuccess: 0, partialSuccess: 0 }
  for (let i = 0; i < count; i++) {
    const { reason, complete } = await trial(mode, i)
    if (reason === 'stop') {
      if (mode === 'missingTerminal') totals.falseSuccess++
      else if (complete) totals.delivered++
      else totals.partialSuccess++
    } else {
      assert.equal(reason, 'TRANSPORT')
      totals.rejected++
    }
  }
  stats.scenarios[mode] = totals
  if (same || mode === 'normal' || mode === 'missingTerminal') {
    assert.equal(totals.falseSuccess + totals.partialSuccess, 0)
    assert.equal(mode === 'missingTerminal' ? totals.rejected : totals.delivered, count)
  }
}
clearTimeout(alarm)
if (output) {
  mkdirSync(dirname(resolve(output)), { recursive: true })
  writeFileSync(output, JSON.stringify(stats, null, 2))
}
console.log(JSON.stringify(stats))
