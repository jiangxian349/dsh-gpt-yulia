// Run from work in an isolated PowerShell process using audit/run.ps1. No real subprocess or network.
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import child from 'node:child_process'
import net from 'node:net'
import assert from 'node:assert/strict'
const acp = existsSync('antigravity-acp/index.js')
const plugin = acp ? 'antigravity-acp' : 'chatgpt'
const base = resolve(plugin)
const url = (name) => pathToFileURL(resolve(base, name + '.js')).href
assert(homedir().startsWith(resolve('dist/perf-')), 'isolated home required')
if (acp) assert(process.env.NODE_OPTIONS?.includes('offline.cjs'))
const report = { plugin, engine: process.env.DSH_YULIA_ENGINE }
const alarm = setTimeout(() => {
  console.log(report)
  throw Error('offline probe timed out')
}, 10000)
let instance,
  action = () => {}
class MockPeer extends EventEmitter {
  stdout = new EventEmitter()
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  exitCode = null
  sent = []
  stdin = Object.assign(new EventEmitter(), {
    writableLength: 0,
    write: (s, done) => {
      const row = JSON.parse(s)
      this.sent.push(row)
      queueMicrotask(() => {
        if (row.method === 'initialize')
          this.feed({ id: row.id, result: { agentInfo: { name: 'mock', version: '1.6.0' } } })
        else if (row.method === 'session/new') this.feed({ id: row.id, result: { sessionId: 'local' } })
        else if (row.method === 'turn/start' && this.startHook) this.startHook(row)
        else if (row.method === 'turn/start') this.feed({ id: row.id, result: { turn: { id: 'turn' } } })
        else if (['session/close', 'thread/unsubscribe', 'turn/interrupt'].includes(row.method))
          this.feed({ id: row.id, result: {} })
        else action(row, this)
        done?.()
      })
      return true
    },
    end() {
      this.writableEnded = true
    },
  })
  feed(row, eol = true) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(row) + (eol ? '\n' : '')))
  }
  exit() {
    this.exitCode = 0
    this.emit('exit', 0)
  }
  finish() {
    this.stdout.emit('end')
    this.emit('close', 0)
  }
  kill() {
    this.exitCode = 9
    return true
  }
}
child.spawn = () => {
  instance = new MockPeer()
  return instance
}
child.execFile =
  child.execFileSync =
  child.spawnSync =
    () => {
      throw Error('External process disabled')
    }
net.Socket.prototype.connect = () => {
  throw Error('Network disabled')
}
syncBuiltinESMExports()
const { engine, native } = await import(url('native'))
assert.equal(engine, report.engine)
const { RpcReader, writeRpc, FRAME_LIMIT } = await import(url('transport'))

const users = [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }]
const emit = (name, data) => {
  report[name] = data
}
async function runCase(name, fn) {
  try {
    await fn()
  } catch (e) {
    report[name] = { error: e.message, code: e.code, stack: e.stack.split('\n').slice(1, 3) }
  }
}
await runCase('decoder', async () => {
  for (const protocol of ['codex', 'acp']) {
    const rows = []
    const reader = new RpcReader(protocol, (m) => rows.push(m), 131072)
    const source = { id: 3, result: '💡\u2028\ufeff'.repeat(6000) }
    const payload = Buffer.from(JSON.stringify(source) + '\r\n')
    for (let i = 0; i < payload.length; i += 3) reader.push(payload.subarray(i, i + 3))
    reader.push(Buffer.from('{"id":9}'))
    reader.end()
    assert.deepEqual(rows, [source, { id: 9 }])
    assert.equal(reader.buffered, 0)
    const tiny = new RpcReader(protocol, () => {}, 8192)
    for (let i = 0; i < 8192; i++) tiny.push(Buffer.from('x'))
    assert.throws(() => tiny.push(Buffer.from('x')), { code: 'TRANSPORT' })
    assert.equal(tiny.buffered, 0)
    const invalid = []
    for (const bytes of [
      [0xff, 10],
      [0xc0, 0x80, 10],
      [0xed, 0xa0, 0x80, 10],
      [0xe2, 0x82],
    ]) {
      const check = new RpcReader(protocol, (m) => invalid.push(m))
      assert.throws(
        () => {
          check.push(Buffer.from(bytes))
          check.end()
        },
        { code: 'TRANSPORT' },
      )
      check.push(Buffer.from('{"id":42}\n'))
    }
    assert.deepEqual(invalid, [])
    const bad = new RpcReader(protocol, (m) => invalid.push(m))
    try {
      bad.push(Buffer.from('\u0085{"id":66}\n'))
    } catch (e) {
      assert.equal(protocol, 'codex')
      assert.equal(e.code, 'TRANSPORT')
    }
    const max = []
    const crlf = new RpcReader(protocol, (m) => max.push(m), 8)
    try {
      crlf.push(Buffer.from('{"id":1}\r\n'))
    } catch (e) {
      max.push(e.code)
    }
    emit(protocol + 'Decoder', {
      multibyteBytes: payload.length,
      oversize: true,
      invalidUtf8: true,
      nelDelivered: invalid.length,
      boundaryCRLF: max,
    })
  }
  let count = 0
  const stalled = {
    writableLength: FRAME_LIMIT,
    write() {
      count++
    },
  }
  try {
    writeRpc(stalled, '{}')
  } catch {}
  stalled.writableLength++
  assert.throws(() => writeRpc(stalled, '{}'), { code: 'TRANSPORT' })
  emit('writeAtExactLimit', { writes: count })
})

await runCase('coalescing', async () => {
  for (const protocol of ['codex', 'acp']) {
    const makeRow = (text, id = 'm') =>
      protocol === 'codex'
        ? { method: 'item/agentMessage/delta', params: { threadId: 'T', turnId: 't', itemId: id, delta: text } }
        : {
            method: 'session/update',
            params: {
              sessionId: 'T',
              update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } },
            },
          }
    const rows = [
      '\ud83d',
      '\udca1',
      '\0',
      '\u2029',
      '\n',
      '\\',
      '\ufeff',
      '💡',
      'x'.repeat(16200),
      'more',
      'A',
    ].map((t) => makeRow(t))
    rows.push({
      id: 'barrier',
      method: protocol === 'codex' ? 'item/tool/call' : 'session/request_permission',
      params: {},
    })
    rows.push(
      ...[
        'A',
        'context canceled',
        'B',
        'The request was cancelled by the client.',
        'The request was ',
        'cancelled by the client.',
        '\0',
        '}","id":3}.',
      ].map((t) => makeRow(t)),
    )
    rows.push(makeRow('end', 'm2'), { id: 'final', result: 7 })
    const normalize = (arr) =>
      arr.reduce((all, row) => {
        const p = row.params
        const value = protocol === 'codex' ? p?.delta : p?.update?.content?.text
        if (typeof value !== 'string') {
          all.push(row)
          return all
        }
        const id = protocol === 'codex' ? p.itemId : p.update.messageId
        if (
          protocol === 'acp' &&
          ['context canceled', 'The request was cancelled by the client.'].includes(value.trim())
        )
          return all
        if (all.at(-1)?.name === id) all.at(-1).value += value
        else all.push({ name: id, value })
        return all
      }, [])
    const wire = Buffer.from(rows.map((x) => JSON.stringify(x)).join('\r\n') + '\r\n')
    const delivered = []
    for (const n of [3, 16384, wire.length]) {
      const items = []
      const reader = new RpcReader(protocol, (m) => items.push(m))
      for (let i = 0; i < wire.length; i += n) reader.push(wire.subarray(i, i + n))
      reader.end()
      assert.deepEqual(normalize(items), normalize(rows))
      delivered.push(items.length)
    }
    emit(protocol + 'Coalescing', { source: rows.length, delivered, semantics: true })
  }
})

const { Runtime } = await import(url('index'))
const { Conversation } = await import(url('conversation'))
const { operationKey } = await import(url('history'))
const make = async () => {
  const rt = new Runtime({}, { proxy: { mode: 'none' }, timeout: 1400, autoRepair: false }, async () => ({
    file: 'in-memory',
    args: [],
    env: {},
  }))
  const rpc = await rt.open()
  const session = new Conversation(rpc, 'T', 'sig', new Map([['mock', 'mock']]), 1500)
  rt.sessions.set('mock', session)
  rt.threads.set('T', session)
  const peer = instance
  const send = (method, p = {}, id) =>
    peer.feed({ id, method, params: { threadId: 'T', turnId: 'turn', ...p } })
  const step = session.step(users, users, undefined, undefined, undefined, { budget: 1e6 })
  return {
    rt,
    rpc,
    session,
    step,
    peer,
    send,
    end() {
      rpc.close()
      peer.finish()
      clearInterval(rt.sweep)
    },
  }
}
await runCase('rpcExit', async () => {
  const { rpc, peer, end } = await make()
  const p = rpc.request('offline-final', {}, 1000)
  peer.exit()
  peer.feed({ id: peer.sent.at(-1).id, result: 42 }, false)
  peer.finish()
  assert.equal(await p, 42)
  emit('rpcExit', { unterminatedOK: true, closed: rpc.closed, pending: rpc.pending.size })
  end()
})
await runCase('late', async () => {
  const { rpc, peer, end } = await make()
  let late = 0
  const p = rpc.request('late-test', {}, 8, () => late++)
  const id = peer.sent.at(-1).id
  await assert.rejects(p, { code: 'TIMEOUT' })
  peer.feed({ id, result: 42 })
  peer.feed({ id, result: 42 })
  const next = rpc.request('pending', {}, 1000)
  const rejected = assert.rejects(next, { code: 'TRANSPORT' })
  peer.exit()
  peer.finish()
  await rejected
  emit('late', { lateReleases: late, pending: rpc.pending.size, lateIndex: rpc.lateReplies.size })
  end()
})
for (const mode of ['normal', 'exit', 'doneThenExit'])
  await runCase(mode, async () => {
    const { session, step, send, peer, end } = await make()
    const started = step.next()
    await tick()
    send('item/agentMessage/delta', { turnId: 'stale', itemId: 'old', delta: 'late' })
    send('item/agentMessage/delta', { itemId: 'ok', delta: 'hello' })
    const first = await started
    if (mode === 'exit') peer.exit()
    send('item/completed', { item: { type: 'agentMessage', id: 'ok', text: 'hello world' } })
    send('turn/completed', { turn: { id: 'turn', status: 'completed' } })
    if (mode === 'doneThenExit') {
      await tick()
      peer.exit()
    }
    if (mode !== 'normal') peer.finish()
    const result = { events: [first.value.type], visible: '', status: null, queued: session.queue.length }
    try {
      for (;;) {
        const { value, done } = await step.next()
        if (done) {
          result.status = value
          break
        }
        result.events.push(value.type)
        if (value.type === 'text-delta') result.visible += value.text
      }
    } catch (e) {
      result.status = e.code || e.message
    }
    emit(mode, result)
    end()
  })
await runCase('queueLimit', async () => {
  const { session, step, send, rpc, end } = await make()
  const pending = step.next()
  await tick()
  for (let i = 0; i < 70 && !session.closed; i++)
    session.receive(
      { method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'i', delta: 'x' } },
      1024 * 1024,
    )
  await assert.rejects(pending, { code: 'INVALID_RESPONSE' })
  emit('queueLimit', {
    closed: session.closed.code,
    queued: session.queue.length,
    units: session.queuedUnits,
    sharedOpen: !rpc.closed,
  })
  end()
})
for (const kind of ['string', 'object', 'conflict'])
  await runCase('tool-' + kind, async () => {
    const { session, step, send, peer, end } = await make()
    const pending = step.next()
    await tick()
    const args = kind === 'string' ? '{"x":1}' : { x: 1 }
    const call = { tool: 'mock', callId: 'x', arguments: args }
    send('item/tool/call', call, 1)
    send('item/tool/call', { ...call, arguments: kind === 'conflict' ? { x: 2 } : args }, 2)
    const result = { published: 0, signatureOK: false }
    try {
      await pending
      for await (const ev of step)
        if (ev.type === 'block-end') {
          result.published++
          const c = ev.block
          result.signatureOK = operationKey(c.name, c.arguments) === session.calls.get(c.id).signature
          result.wire = c.arguments
          result.idCount = session.calls.get(c.id).ids.size
        }
    } catch (e) {
      result.error = e.code || e.message
    }
    emit('tool-' + kind, result)
    end()
  })

await runCase('retention', async () => {
  let last = null
  const session = new Conversation(
    {
      closed: true,
      send(m) {
        last = m
      },
    },
    'T',
    'sig',
    new Map([['mock', 'mock']]),
    1500,
  )
  session.active = true
  session.turnId = 'turn'
  const seed = { ids: new Set([9]), signature: 'seed' }
  session.calls.set('seed', seed)
  session.operations.set('seed', seed)
  let prev = 'seed'
  const deliver = (i, id = i + 10) =>
    session.receive({
      id,
      method: 'item/tool/call',
      params: {
        turnId: 'turn',
        callId: 'w' + i,
        tool: 'mock',
        arguments: { n: i },
      },
    })
  const text = 'one two three '.repeat(40000)
  for (let i = 0; i < 130; i++) {
    deliver(i)
    const msgs = [{ role: 'tool', toolCallId: prev, content: [{ type: 'text', text: text + i }] }]
    for await (const e of session.step([], msgs, undefined, undefined, undefined, {
      budget: 1e6,
      hostTokens: 1,
    })) {
      if (e.type === 'block-end') prev = e.block.id
    }
  }
  last = null
  deliver(0, 900)
  const old = { replied: last?.id === 900, error: last?.result?.success === false }
  last = null
  deliver(128, 901)
  const recent = {
    replied: last?.id === 901,
    success: last?.result?.success === true,
    exact: last?.result?.contentItems[0]?.text === text + 129,
  }
  emit('retention', {
    old,
    recent,
    operations: session.operations.size,
    resultUnits: session.resultUnits,
    queued: session.queue.length,
  })
  session.close()
})

for (const mode of ['startBatch', 'wrongTurn', 'missingDone', 'toolAndEof', 'loggedOut'])
  await runCase(mode, async () => {
    const { rt, session, step, send, peer, end } = await make()
    peer.startHook = (row) => {
      peer.exit()
      peer.feed({ id: row.id, result: { turn: { id: 'turn' } } })
      send('item/agentMessage/delta', { itemId: 'ok', delta: 'hello' })
      send('item/completed', { item: { type: 'agentMessage', id: 'ok', text: 'hello world' } })
      if (mode === 'toolAndEof') send('item/tool/call', { tool: 'mock', callId: 'x', arguments: {} }, 701)
      if (mode !== 'missingDone')
        send('turn/completed', { turn: { id: mode === 'wrongTurn' ? 'stale' : 'turn', status: 'completed' } })
      peer.finish()
      if (mode === 'loggedOut')
        rt.invalidateAccount(Object.assign(Error('logged out'), { code: 'INVALID_CREDENTIAL' }))
    }
    const result = { visible: '', status: null, tools: 0 }
    try {
      for (;;) {
        const { value, done } = await step.next()
        if (done) {
          result.status = value
          break
        }
        if (value.type === 'text-delta') result.visible += value.text
        if (value.type === 'tool-call-delta') result.tools++
      }
    } catch (e) {
      result.status = e.code || e.message
    }
    result.sessions = rt.sessions.size
    result.threads = rt.threads.size
    emit(mode, result)
    end()
  })

await runCase('runtimeReconnect', async () => {
  const rt = new Runtime({}, { proxy: { mode: 'none' }, timeout: 1500, autoRepair: false }, async () => ({
    file: 'in-memory',
    args: [],
    env: {},
  }))
  action = (row, p) => {
    if (row.method === 'account/read') p.feed({ id: row.id, result: { account: { type: 'chatgpt' } } })
    if (row.method === 'thread/start')
      p.feed({
        id: row.id,
        result: {
          thread: { id: 'T' },
          model: row.params.model,
          modelProvider: 'openai',
          isolatedDynamicTools: true,
          instructionSources: [],
        },
      })
  }
  const create = async (id) => {
    const it = rt.stream({
      sessionId: id,
      messages: users,
      model: 'stub',
      tools: [],
      signal: AbortSignal.timeout(1000),
    })
    const start = it.next()
    await tick()
    const p = instance
    p.feed({
      method: 'item/agentMessage/delta',
      params: { threadId: 'T', turnId: 'turn', itemId: 'm', delta: id },
    })
    const first = await start
    assert.equal(first.value.type, 'block-start', JSON.stringify(first.value))
    return { p, it }
  }
  const done = ({ p }, id) => {
    p.feed({
      method: 'item/completed',
      params: { threadId: 'T', turnId: 'turn', item: { type: 'agentMessage', id: 'm', text: id } },
    })
    p.feed({
      method: 'turn/completed',
      params: { threadId: 'T', turnId: 'turn', turn: { id: 'turn', status: 'completed' } },
    })
  }
  const collect = async ({ it }) => {
    const r = { text: '', status: null }
    for await (const ev of it) {
      if (ev.type === 'finish') r.status = ev.reason.kind
      if (ev.type === 'text-delta') r.text += ev.text
    }
    return r
  }
  try {
    const old = await create('old')
    done(old, 'old')
    old.p.exit()
    old.p.finish()
    const fresh = await create('fresh')
    const previous = await collect(old)
    const owned = rt.threads.get('T')?.rpc === rt.rpc
    old.p.feed({
      method: 'item/agentMessage/delta',
      params: { threadId: 'T', turnId: 'turn', itemId: 'm', delta: 'late' },
    })
    done(fresh, 'fresh')
    const current = await collect(fresh)
    emit('runtimeReconnect', { previous, current, owned, sessions: rt.sessions.size, locks: rt.locks.size })
  } finally {
    rt.rpc?.close()
    instance.finish()
    clearInterval(rt.sweep)
    action = () => {}
  }
})

await runCase('multiThreadTool', async () => {
  const { rt, rpc, peer, session, step, end } = await make()
  const other = new Conversation(rpc, 'T2', 'sig', new Map([['mock', 'mock']]), 1500)
  rt.sessions.set('other', other)
  rt.threads.set('T2', other)
  const otherStep = other.step(users, users, undefined, undefined, undefined, { budget: 1e6 })
  async function count(gen) {
    let published = 0
    try {
      for await (const e of gen) if (e.type === 'block-end' && e.block.type === 'tool-call') published++
    } catch (e) {
      return { published, code: e.code }
    }
    return { published }
  }
  const pa = count(step),
    pb = count(otherStep)
  await tick()
  for (const threadId of ['T', 'T2'])
    peer.feed({
      id: 77,
      method: 'item/tool/call',
      params: {
        threadId,
        turnId: 'turn',
        tool: 'mock',
        callId: 'call-' + threadId,
        arguments: { value: threadId },
      },
    })
  emit('multiThreadTool', { first: await pa, second: await pb })
  end()
})

clearTimeout(alarm)
const checks = {},
  failures = []
function check(name, test) {
  try {
    checks[name] = Boolean(test())
  } catch {
    checks[name] = false
  }
  if (!checks[name]) failures.push(name)
}
const r = report
for (const p of ['acp', 'codex']) {
  const d = r[p + 'Decoder']
  check(p + 'Utf8', () => d.multibyteBytes > 60000 && d.oversize && d.invalidUtf8 && d.nelDelivered === 0)
  check(p + 'Crlf', () => d.boundaryCRLF[0]?.id === 1)
  check(p + 'Coalescing', () => r[p + 'Coalescing'].semantics)
}
check('backlog', () => r.writeAtExactLimit.writes === 0)
check('rpcExit', () => r.rpcExit.unterminatedOK && r.rpcExit.pending === 0)
check(
  'late',
  () =>
    r.late.pending === 0 &&
    (acp ? r.rpcExit.staleDropped : r.late.lateReleases === 1 && r.late.lateIndex === 0),
)
for (const mode of ['normal', 'exit', 'doneThenExit']) {
  check(
    mode,
    () =>
      r[mode].visible === 'hello world' && r[mode].status === 'stop' && r[mode].events.includes('block-end'),
  )
}
check(
  'queueLimit',
  () =>
    r.queueLimit.queued === 0 &&
    r.queueLimit.units === 0 &&
    (acp
      ? r.queueLimit.kind === 'error' && !r.queueLimit.active
      : r.queueLimit.closed === 'INVALID_RESPONSE' && r.queueLimit.sharedOpen),
)
check(
  'runtimeReconnect',
  () =>
    r.runtimeReconnect.owned &&
    r.runtimeReconnect.locks === 0 &&
    r.runtimeReconnect.previous.text === 'old' &&
    r.runtimeReconnect.current.text === 'fresh' &&
    r.runtimeReconnect.previous.status === 'stop' &&
    r.runtimeReconnect.current.status === 'stop',
)
if (acp) {
  check('blockLimit', () => r.blockLimit.held === 0 && !r.blockLimit.active && r.blockLimit.queuedEnd === 0)
  check(
    'tools',
    () =>
      r.tool.responses.length === 4 &&
      r.tool.responses.every(([tag, error]) => error === ['B', 'C'].includes(tag)),
  )
  check('cache', () => r.tool.cachedUnitsBeforeCancel <= 4194304 && r.tool.cachedAfterCancel <= 256)
  check('retries', () => r.tool.retries[10].error && r.tool.retries[259].exact && r.tool.queued === 0)
  check('disconnect', () => r.failParked.released && !r.failParked.stale && r.failParked.duplicateRejected)
  check('history', () => r.history.mismatches.length === 0)
  check(
    'duplicates',
    () =>
      r.duplicates.open === 1 &&
      r.duplicates.extras <= 16 &&
      r.duplicates.replies === 512 &&
      r.duplicates.postCancel === 0,
  )
  check(
    'permission',
    () =>
      r.permission.active.decision === 'allow' &&
      r.permission.missing.decision !== 'allow' &&
      r.permission.retired.decision !== 'allow' &&
      r.permission.badOptions.alive,
  )
  check('afterPrompt', () => r.afterPrompt.visible === 'hello' && r.afterPrompt.status === 'stop')
  check('notification', () => r.notification.alive)
  check('metaLimit', () => r.metaLimit.retained < 1024 * 1024 && r.metaLimit.keys <= 512)
  check(
    'multiToolHttp',
    () =>
      r.multiToolHttp.ended === 1 &&
      r.multiToolHttp.afterEnd === 0 &&
      ((r.multiToolHttp.status === 200 && r.multiToolHttp.open === 2) ||
        (r.multiToolHttp.status >= 400 && r.multiToolHttp.open === 0)),
  )
  check('relayLimit', () => r.relayLimit.retained <= 64 * 1024 * 1024 && r.relayLimit.postCancel === 0)
  check(
    'multiOwner',
    () =>
      r.multiOwner.owner === 'first' &&
      r.multiOwner.prompts === 1 &&
      r.multiOwner.first.text === 'row1-line' &&
      r.multiOwner.second.status === 'error',
  )
} else {
  for (const k of ['tool-string', 'tool-object'])
    check(k, () => r[k].published === 1 && r[k].signatureOK && r[k].idCount === 2)
  check(
    'tool-conflict',
    () => r['tool-conflict'].published === 0 && r['tool-conflict'].error === 'INVALID_REQUEST',
  )
  check(
    'retention',
    () =>
      r.retention.old.replied &&
      r.retention.old.error &&
      r.retention.recent.exact &&
      r.retention.resultUnits <= 4194304 &&
      r.retention.queued === 0,
  )
  check('startBatch', () => r.startBatch.visible === 'hello world' && r.startBatch.status === 'stop')
  for (const k of ['wrongTurn', 'missingDone', 'toolAndEof', 'loggedOut'])
    check(
      k,
      () =>
        r[k].tools === 0 &&
        r[k].visible === '' &&
        r[k].status === (k === 'loggedOut' ? 'INVALID_CREDENTIAL' : 'TRANSPORT'),
    )
  check('multiThreadTool', () => r.multiThreadTool.first.published + r.multiThreadTool.second.published <= 1)
}
for (const [name, v] of Object.entries(report)) if (v?.stack && !failures.includes(name)) failures.push(name)
report.validation = { checks: Object.keys(checks).length, failures }
console.log(JSON.stringify(report, null, 2))
if (failures.length && process.argv.includes('--strict')) process.exitCode = 1
