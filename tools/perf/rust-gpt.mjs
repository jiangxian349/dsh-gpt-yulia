// Paired offline adapter benchmark. Each side gets a fresh Node process,
// actual Runtime.stream calls, JSON-RPC pipes, and the repository's mock.
// node tools/perf/rust-gpt.mjs <baseline root> <out directory> [pairs]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus, release } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const self = fileURLToPath(import.meta.url)
const candidate = fileURLToPath(new URL('../../', import.meta.url))
const [base, out, trials = '9'] = process.argv.slice(2)
const model = 'gpt-test'
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] })
const user = value => text('user', value)
const tools = Array.from({ length: 16 }, (_, i) => ({
  name: 'local.' + i, description: 'Offline adapter tools ' + i,
  parameters: { type: 'object', properties: { path: { type: 'string' }, index: { type: 'integer' } } },
}))
const median = rows => {
  const sorted = rows.slice().sort((a, b) => a - b)
  return (sorted[Math.floor((rows.length - 1) / 2)] + sorted[Math.floor(rows.length / 2)]) / 2
}

async function sample(source) {
  const moduleAt = file => import(pathToFileURL(join(source, 'chatgpt', file)))
  const { Runtime, PROVIDER } = await moduleAt('index.js')
  const { operationKey } = await moduleAt('history.js')
  const { estimateText } = await moduleAt('context.js')
  const { validatedSummary } = await moduleAt('summary.js')
  const rust = process.env.DSH_YULIA_ENGINE === 'rust'
  const native = rust ? (await moduleAt('native.js')).native : null
  if (rust) assert.equal(typeof native?.GptHistory, 'function')
  const config = { proxy: { mode: 'inherit' }, timeout: 15000, firstTimeout: 15000, autoRepair: false }
  const runtime = new Runtime({}, config, async () => ({
    file: process.execPath, args: [join(source, 'chatgpt', 'test', 'mock-codex.mjs')],
    env: { ...process.env, MOCK_MODE: 'weekly' },
  }))
  let injected = 0, starts = 0, turns = 0
  async function run(sessionId, messages, expected = 'stop') {
    let reason
    const content = []
    for await (const chunk of runtime.stream({ model, sessionId, provider: PROVIDER, messages, tools })) {
      if (chunk.type === 'block-end') content.push(chunk.block)
      if (chunk.type === 'finish') reason = chunk.reason
    }
    assert.equal(reason?.kind, expected, JSON.stringify(reason))
    const result = content.find(b => b.type !== 'reasoning')
    messages.push({ role: 'assistant', content })
    return result
  }
  async function one(id, messages) {
    messages.push(user('phase:legacy'))
    assert.equal((await run(id, messages)).text, 'answer')
  }
  const seeded = (payload, meta = false) => Array.from({ length: 400 }, (_, i) => {
    const m = text(i % 2 ? 'assistant' : 'user', i + ' ' + payload)
    if (meta) m.source = i % 2
      ? { provider: PROVIDER, model, replayState: { response: { codexWindow: 500000 } }, trace: i }
      : { kind: 'user', trace: i }
    return m
  })
  const mean = async (n, fn) => {
    const begin = performance.now()
    for (let i = 0; i < n; i++) await fn(i)
    return (performance.now() - begin) / n
  }
  const extension = async (id, messages, n) => {
    await one(id, messages)
    const current = runtime.sessions.get(JSON.stringify([id, 'main']))
    if (native) assert.ok(current.prefix instanceof native.GptHistory)
    const before = { starts, injected }
    const elapsed = await mean(n, () => one(id, messages))
    assert.deepEqual({ starts, injected }, before)
    assert.equal(runtime.sessions.get(JSON.stringify([id, 'main'])), current)
    return elapsed
  }
  const toolStep = async (messages, i, k) => {
    const key = 'tool-' + k
    messages.push(user('tool'))
    const call = await run(key, messages, 'tool-calls')
    assert.equal(call.name, tools[0].name)
    const result = 'S' + k + '-' + i
    messages.push({ ...text('tool', result), source: { callId: call.id } })
    assert.equal(JSON.parse((await run(key, messages)).text)[0].contentItems[0].text, result)
  }
  try {
    await runtime.status()
    const original = runtime.rpc.request.bind(runtime.rpc)
    runtime.rpc.request = (method, ...args) => {
      if (method === 'thread/start') starts++
      if (method === 'turn/start') turns++
      if (method === 'thread/inject_items') injected++
      return original(method, ...args)
    }
    const data = {}
    const threads = Array.from({ length: 8 }, () => [])
    const batch = i => Promise.all(threads.map((history, k) => toolStep(history, i, k)))
    await mean(5, batch)
    data.eightToolRoundTripsMs = await mean(35, batch)
    assert.equal(starts, 8)
    assert.equal(turns, 8 * 40)
    data.shortMs = await extension('short', [], 80)
    const mixed = 'DSH 任务 history event 1234. '.repeat(18)
    const messages = seeded(mixed)
    data.mixedMs = await extension('mixed', messages, 65)
    const before = injected
    messages[195].content[0].text = messages[195].content[0].text.replace('任务', '更新')
    await one('mixed', messages)
    assert.equal(injected, before + 1)
    data.cjkMs = await extension('cjk', seeded('上下文消息历史处理'.repeat(54)), 45)
    data.asciiMs = await extension('ascii', seeded('Offline history event 1234. '.repeat(18)), 45)
    data.richMs = await extension('rich', seeded(mixed, true), 45)
    const fixture = seeded(mixed)
    data.replayMs = await mean(18, i => one('replay-' + i, fixture.slice()))
    assert.equal(injected, 23)
    for (const s of runtime.sessions.values()) assert.equal(s.queue.length + s.calls.size + s.operations.size, 0)
    assert.equal(runtime.locks.size + runtime.creating + runtime.waiting.size, 0)
    const timed = (n, fn) => {
      for (let i = 0; i < 10; i++) fn()
      const start = performance.now()
      for (let i = 0; i < n; i++) fn()
      return (performance.now() - start) * 1000 / n
    }
    const prompt = '🪶 English 中文\n'.repeat(16384)
    data.estimateUs = timed(100, () => estimateText(prompt))
    const args = { z: 1, a: { c: [1, 2], b: false }, c: '工具' }
    data.operationUs = timed(7000, () => operationKey('local.0', args))
    const summary = [{ text: JSON.stringify({ result: 'HTTP 503 已完成排查。'.repeat(128) }), phase: 'final_answer' }]
    data.summaryUs = timed(300, () => validatedSummary(summary))
    return { data, checks: { starts, injected, turns } }
  } finally { await runtime.close() }
}

if (base === '--sample') {
  console.log(JSON.stringify(await sample(resolve(out))))
} else {
  if (!base || !out || !Number.isSafeInteger(+trials) || +trials < 1) throw Error('Expected <baseline root> <out directory> [pairs]')
  mkdirSync(out, { recursive: true })
  const report = { date: new Date(), cpu: cpus()[0].model, node: process.version, os: release(),
    baseline: resolve(base), candidate, trials: [], summary: {} }
  for (let i = 0; i < Number(trials); i++) {
    const row = { order: i % 2 ? ['rust', 'js'] : ['js', 'rust'] }
    for (const engine of row.order) {
      const job = spawnSync(process.execPath, [self, '--sample', engine === 'rust' ? candidate : report.baseline], {
        windowsHide: true, encoding: 'utf8', timeout: 120000,
        env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1', DSH_YULIA_ENGINE: engine },
      })
      if (job.status !== 0) throw Error(String(job.error || job.stderr || job.stdout))
      row[engine] = JSON.parse(job.stdout)
    }
    assert.deepEqual(row.js.checks, row.rust.checks)
    report.trials.push(row)
    for (const key of Object.keys(row.js.data)) {
      const js = median(report.trials.map(t => t.js.data[key]))
      const rust = median(report.trials.map(t => t.rust.data[key]))
      const paired = report.trials.map(t => (t.rust.data[key] / t.js.data[key] - 1) * 100)
      report.summary[key] = { js, rust, deltaPct: (rust / js - 1) * 100,
        medianPairedPct: median(paired), fasterPairs: paired.filter(x => x < 0).length }
    }
    writeFileSync(join(out, 'rust-gpt.json'), JSON.stringify(report, null, 2))
  }
  console.table(report.summary)
}
