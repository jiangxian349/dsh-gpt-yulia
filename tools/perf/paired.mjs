// Run both revisions side by side in time, never in parallel. This keeps
// machine load and antivirus / filesystem cache changes visible.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, release } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [a, b, out, cold = '21', loops = '11', frameSource, memory = '0'] = process.argv.slice(2)
if (!a || !b || !out) throw Error('node tools/perf/paired.mjs <before> <after> <out> [cold count] [trial count] [after source for private frame tests] [GC pairs]')
for (const n of [cold, loops]) assert.ok(Number.isSafeInteger(+n) && +n > 0)
const source = { before: resolve(a), after: resolve(b) }
assert.ok(Number.isSafeInteger(+memory) && +memory >= 0)
const frameTrees = {before: source.before, after: frameSource ? resolve(frameSource) : source.after}
const dir = resolve(out)
const run = (file, ...args) => {
  const task = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(new URL(file, import.meta.url)), ...args], {
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 180000,
  })
  if (task.status !== 0) throw Error(String(task.error || task.stderr || task.stdout))
  return task.stdout.trim()
}
const info = { date: new Date(), node: process.version, cpu: cpus()[0].model, os: release() }
const results = {}
const order = { cold: [], workload: [], frames: [], memory: [] }
for (const [label, path] of Object.entries(source)) {
  mkdirSync(join(dir, label), { recursive: true })
  results[label] = {
    adapter: { ...info, source: path, cold: [], workload: [], memory: [] },
    frames: { ...info, source: frameTrees[label], paced: [], bursts: [], idle: [] },
  }
}
for (const task of Object.keys(order)) {
  const trials = task === 'cold' ? Number(cold) : task === 'memory' ? Number(memory) : Number(loops)
  for (let i = 0; i < trials; i++) {
    const pair = i % 2 === 0 ? ['before', 'after'] : ['after', 'before']
    order[task].push(pair)
    for (const label of pair) {
      const data = results[label]
      if (task === 'frames') {
        const path = join(dir, 'frame-trials', label + '-' + i)
        run('frames.mjs', frameTrees[label], path, '1')
        const sample = JSON.parse(readFileSync(join(path, 'frames.json'), 'utf8'))
        for (const key of ['paced', 'bursts', 'idle']) data.frames[key].push(sample[key][0])
      } else {
        data.adapter[task].push(JSON.parse(run('adapter.mjs', source[label], dir, task)))
      }
      for (const name of ['adapter', 'frames']) {
        writeFileSync(join(dir, label, name + '.json'), JSON.stringify(data[name], null, 2))
      }
      writeFileSync(join(dir, 'order.json'), JSON.stringify(order, null, 2))
    }
  }
  console.log('Paired ' + task + ' samples per revision', trials)
}
console.log(run('panel.mjs', source.before, dir, 'paired', loops, source.after))
