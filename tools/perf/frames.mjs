// Supplemental stress workload. Exercise actual Conversation instances with
// deterministic local Codex notifications and a deliberately paused reader.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cpus, release } from 'node:os'

const [source, out, trials = '11'] = process.argv.slice(2)
if (!source || !out || !global.gc) throw Error('node --expose-gc tools/perf/frames.mjs <source> <output> [trials]')
const { Conversation } = await import(pathToFileURL(resolve(source, 'chatgpt/conversation.js')))
const session = () => Object.assign(new Conversation({ closed: true }, 'local', 'stamp', new Map()), { active: true, turnId: 'turn' })
const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed }
const median = a => a.slice().sort((a,b) => a-b)[Math.floor(a.length / 2)]
const raw = { node: process.version, cpu: cpus()[0].model, os: release(), date: new Date(), source: resolve(source),
  bursts: [], idle: [], paced: [] }
async function burst(size, batchSize) {
  const s = session()
  const begin = performance.now()
  for (let k = 0; k < size; k += batchSize) {
    for (let i = k; i < k + batchSize; i++) {
      s.receive({ method: 'item/agentMessage/delta', params: { turnId: 'turn', delta: String(i) } })
    }
    for (let i = k; i < k + batchSize; i++) {
      const { event } = await s.next(undefined, Infinity)
      assert.equal(event.params.delta, String(i))
    }
  }
  const elapsed = performance.now() - begin
  assert.equal(s.queue.length, 0)
  s.close()
  return { size, batchSize, elapsed }
}
function idle(size) {
  const s = session()
  const base = heap()
  for (let i = 0; i < size; i++) {
    s.receive({ method: 'thread/status/changed', params: { turnId: 'turn', status: i } })
  }
  const waiting = heap()
  const queued = s.queue.length
  s.close()
  assert.equal(s.queue.length, 0)
  return { size, queued, base, waiting, delta: waiting - base, after: heap() }
}
await burst(2048, 8)
await burst(4096, 4096)
idle(1000)
for (let i = 0; i < Number(trials); i++) {
  raw.idle.push(idle(20000))
  raw.paced.push(await burst(32768, 8))
  raw.bursts.push(await burst(32768, 32768))
}
mkdirSync(out, { recursive: true })
writeFileSync(resolve(out, 'frames.json'), JSON.stringify(raw, null, 2))
for (const key of ['paced', 'bursts', 'idle']) {
  console.log(key, Object.fromEntries(Object.keys(raw[key][0]).map(k => [k, median(raw[key].map(x => x[k]))])))
}
