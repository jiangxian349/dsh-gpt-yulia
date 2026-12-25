import { homedir } from 'node:os'
import { resolve as absolute } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import child from 'node:child_process'
import net from 'node:net'
import assert from 'node:assert/strict'
assert(homedir().startsWith(absolute('dist/perf-')), 'isolated home required')
assert.equal(process.env.DSH_YULIA_ENGINE, 'rust')
child.execFile =
  child.execFileSync =
  child.spawn =
  child.spawnSync =
    () => {
      throw Error('External process disabled')
    }
net.Socket.prototype.connect = () => {
  throw Error('Network disabled')
}
syncBuiltinESMExports()
import { registerHooks } from 'node:module'
import { isDeepStrictEqual as eq } from 'node:util'
const hooks = registerHooks({
  resolve(s, c, next) {
    if (s.startsWith('./') && c.parentURL?.endsWith('?ref'))
      return { shortCircuit: true, url: new URL(s + '?ref', c.parentURL).href }
    return next(s, c)
  },
  load(url, c, next) {
    if (url.endsWith('/native.js?ref'))
      return { format: 'module', shortCircuit: true, source: 'export const native=null,engine="js";' }
    return next(url, c)
  },
})
const load = async (q) =>
  Object.assign(
    {},
    ...(await Promise.all(
      ['history', 'context', 'conversation', 'summary', 'reply', 'native'].map(
        (n) => import('../../../chatgpt/' + n + '.js' + q),
      ),
    )),
  )
const J = await load('?ref'),
  R = await load('')
console.log('loaded ' + J.engine + ' and ' + R.engine)
hooks.deregister()
let seed = 7319021
function rnd(n = 16) {
  return (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
}
const pick = (l) => l[rnd(l.length)],
  lit = [
    '',
    'abc',
    '  hello\n',
    '\u0000',
    '甲\ufeff丙',
    '\ud83d',
    '\udc02',
    '\u0085',
    '𐀀',
    '🪷',
    '\r\n',
    '\u2028',
    '\u2029',
    '"z"',
    '\u00a0',
    '✖️',
  ]
const words = (n = 9) => Array.from({ length: rnd(n) + 1 }, () => pick(lit)).join('')
const msg = (role, txt) => ({ role, content: [{ type: 'text', text: txt }] })
const stringify = (v) => JSON.stringify(v)
const safe = async (fn) => {
  try {
    return await fn()
  } catch (e) {
    return { err: e.code, name: e.name, message: e.message }
  }
}

assert.equal(R.engine, 'rust')
{
  const collect = async (engine, history, raw = true) => {
    const op = { raw, estimate: true }
    const got = await engine.turnInput(
      history,
      new Map([['alias1', 't1']]),
      { fileHostPath: () => '/file', readImage: async () => ({ bytes: Buffer.from([0, 0, 42]) }) },
      undefined,
      op,
    )
    const items = got.itemsJson ? JSON.parse(got.itemsJson) : got.items
    const estimate = engine.checkBudget([...items, ...got.input], Infinity, 27, undefined, got.estimate)
    return { items, input: got.input, estimate }
  }
  const genM = (i) => {
    const role = pick(['system', 'developer', 'user', 'assistant', 'user', 'assistant', 'user'])
    const base = msg(role, words())
    if (rnd(4) === 0) base.source = { kind: role, model: 'm', provider: 'p' }
    if (rnd(4) === 1) base.id = String(i)
    if (rnd(5) === 0) base.content.push({ type: 'text', text: words() })
    if (role === 'user' && rnd(3) === 0)
      base.content.push({ type: pick(['image', 'file']), attachment: { name: words(), id: i } })
    if (role === 'assistant' && rnd(3) === 0) {
      const call = 'c' + i
      base.content.push({
        type: 'tool-call',
        name: pick(['t1', 't2', '🪷', '中文']),
        id: call,
        arguments: pick([
          '{"a":17}',
          { b: words(), c: null, d: rnd(9), f: [false, {}, 'a'] },
          null,
          undefined,
          'foo',
        ]),
      })
      return [base, { ...msg('tool', words()), toolCallId: call, isError: !!rnd(2) }]
    }
    return [base]
  }
  let dif = 0
  for (let i = 0; i < 3000; i++) {
    const h = Array.from({ length: 1 + rnd(12) }, (_, j) => genM(j)).flat()
    const r = await safe(() => collect(R, h)),
      j = await safe(() => collect(J, h))
    if (!eq(r, j)) {
      console.log('different', stringify(h), stringify(r), stringify(j))
      if (++dif > 2) break
    }
  }
  console.log('projection differences', dif)

  assert.equal(dif, 0)
}
{
  async function held(E, h) {
    const s = new E.Conversation({ closed: true }, 'T', 'sig', new Map(), 1000)
    s.length = h.length
    s.windowConfig = { model: 'm' }
    if (E.native) {
      s.prefix = new E.native.GptHistory()
      await E.turnInput(h, new Map(), undefined, undefined, { opening: s.prefix, raw: true, estimate: true })
    } else s.prefix = E.historyStamp(h)
    return s
  }
  let dif = 0,
    turns = 0,
    invalid = 0
  const stats = { head: 0, dense: 0, primitive: 0 }
  for (let run = 0; run < 60; run++) {
    let h = [msg('user', run % 3 === 1 ? words().repeat(4500) : 'abc')]
    if (run % 3 === 0) h[0].id = 'id-0'
    const js = await held(J, h),
      rs = await held(R, h)
    for (let step = 0; step < 40; step++) {
      const calls = rnd(4) === 1 ? [String(step), String(step) + '2'] : []
      const answer = words()
      for (const [s, E] of [
        [js, J],
        [rs, R],
      ]) {
        s.calls.clear()
        for (const c of calls) s.calls.set(c, {})
        s.answer = E.recordAnswer(s.prefix, answer, calls)
      }
      const reply = msg('assistant', answer)
      if (rnd(4) === 3) reply.source = { provider: 'p', model: 'm' }
      for (const c of calls) reply.content.push({ type: 'tool-call', name: 't', id: c, arguments: '{}' })
      const tail = calls.length
        ? calls.map((c) => ({ ...msg('tool', words()), toolCallId: c }))
        : [msg('user', words())]
      if (!calls.length && rnd(3) === 1) tail.unshift(msg('developer', words()))
      if (rnd(6) === 2) tail.at(-1).source = { kind: 'user' }
      if (step === 30 && run % 3 === 0) tail.at(-1).content[0].text += 'z'.repeat(50000)
      if (step % 9 === 0) h = structuredClone(h)
      const input = h.concat([reply], tail)
      const at = rnd(h.length)
      const old = input[at].content[0].text
      input[at].content[0].text = old + 'x'
      const a = rs.extension(input, 'sig', 'p')
      if (a) {
        console.log('invalidly accepted', run, step, at)
        invalid++
        break
      }
      input[at].content[0].text = old
      const r = rs.extension(input, 'sig', 'p'),
        j = js.extension(input, 'sig', 'p')
      if (
        !r ||
        !j ||
        !eq(r.delta, j.delta) ||
        !R.matchesHistory(r.stamp, input) ||
        !J.matchesHistory(j.stamp, input)
      ) {
        console.log(
          'diff at',
          run,
          step,
          'R/J',
          !!r,
          !!j,
          'head',
          !!rs.prefix.textHead,
          'dense',
          rs.prefix.jsonMode,
        )
        dif++
        break
      }
      if (r.stamp.textHead) stats.head++
      if (r.stamp.jsonMode) stats.dense++
      if (r.stamp.plainTokens) stats.primitive++
      h = input
      rs.prefix = r.stamp
      js.prefix = j.stamp
      rs.length = js.length = h.length
      turns++
    }
  }
  console.log({ turns, dif, invalid, stats })
  assert.equal(dif + invalid, 0)
  assert.equal(turns, 2400)
}
