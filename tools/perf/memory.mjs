// Force GC after the normal workload to help separate retained data from
// allocation peaks. Rotate the order of the source directories every trial.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { release, cpus } from 'node:os'

const [dest, count, ...sources] = process.argv.slice(2)
assert.ok(sources.length && Number.isSafeInteger(+count) && +count > 0, 'node tools/perf/memory.mjs <output> <samples> <source...>')
const data = sources.map(source => ({ source: resolve(source), samples: [] }))
mkdirSync(dest, { recursive: true })
const raw = { node: process.version, os: release(), cpu: cpus()[0].model, date: new Date(), data }
const worker = fileURLToPath(new URL('adapter.mjs', import.meta.url))
for (let trial = 0; trial < +count; trial++) {
  for (let j = 0; j < data.length; j++) {
    const { source, samples } = data[(trial + j) % data.length]
    const run = spawnSync(process.execPath, ['--expose-gc', worker, source, dest, 'memory'], {
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' }, windowsHide: true, encoding: 'utf8', timeout: 120000,
    })
    if (run.status !== 0) throw Error(String(run.error || run.stderr || run.stdout))
    samples.push(JSON.parse(run.stdout.trim()))
  }
  writeFileSync(resolve(dest, 'memory.json'), JSON.stringify(raw, null, 2))
}
for (const { source, samples } of data) {
  console.log(source, samples.length, Object.fromEntries(Object.keys(samples[0]).map(key => {
    const sorted = samples.map(s => s[key]).sort((a,b) => a-b)
    const value = (sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)]) / 2
    return [key, Number(value.toFixed(4))]
  })))
}
