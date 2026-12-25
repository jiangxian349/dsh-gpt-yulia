// Verify that two installed Node-API kernels can share a process across
// independent V8 environments. No DSH connection or model calls.
import assert from 'node:assert/strict'
import { Worker, workerData, isMainThread, parentPort } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
const [gpt, acp, batches = 8, slots = 8] = process.argv.slice(2)
const turns = 256
if (isMainThread) {
  assert.ok(gpt && acp, 'node tools/perf/worker-dual.mjs <gpt> <acp> [batches] [parallel workers]')
  assert.ok([batches, slots].every((n) => Number.isSafeInteger(+n) && n > 0) && +slots <= 16)
  const roots = [resolve(gpt), resolve(acp)]
  const samples = []
  for (let i = 0; i < batches; i++) {
    await Promise.all(
      Array.from(
        { length: +slots },
        (_, j) =>
          new Promise((done, fail) => {
            const id = i * slots + j
            const w = new Worker(new URL(import.meta.url), {
              workerData: { roots: id % 2 ? roots.slice().reverse() : roots, id },
              env: { ...process.env, DSH_YULIA_ENGINE: 'rust' },
            })
            let result
            const guard = setTimeout(() => {
              w.terminate()
              fail(Error('Worker timeout ' + id))
            }, 15000)
            w.on('message', (msg) => {
              result = msg
            })
            w.on('error', fail)
            w.on('exit', (code) => {
              clearTimeout(guard)
              if (code !== 0 || result !== turns * 2) fail(Error('Incomplete worker ' + id + ' status ' + code))
              else done()
            })
          }),
      ),
    )
    await tick()
    global.gc?.()
    samples.push(process.memoryUsage().rss)
  }
  console.log(
    JSON.stringify({
      workers: slots * batches,
      parallel: +slots,
      frames: slots * batches * turns * 2,
      samples,
    }),
  )
} else {
  const { roots, id } = workerData
  const require = createRequire(import.meta.url)
  let frames = 0
  for (const root of roots) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const g = pkg.name === 'dsh-gpt-yulia'
    const entry = resolve(root, pkg.exports['.'])
    const mod = await import(pathToFileURL(entry))
    assert.equal(typeof mod.apply, 'function')
    const dir = join(dirname(entry), 'native')
    const matches = Object.entries(require.cache).filter(
      ([key]) => key.endsWith('.node') && dirname(key) === dir,
    )
    assert.equal(matches.length, 1)
    const binding = matches[0][1].exports
    assert.equal(binding.engineId(), g ? 'dsh-gpt-core/1' : 'dsh-acp-core/1')
    const left = new binding.RpcDecoder(g ? 'codex' : 'acp', 4096)
    const right = new binding.RpcDecoder(g ? 'codex' : 'acp', 4096)
    for (let k = 0; k < turns; k++) {
      const body = JSON.stringify({ id: k, result: 'hello 世界🌿' + id + '|' + k })
      const bytes = Buffer.from(body + '\n')
      const cut = 1 + (k % (bytes.length - 1))
      assert.equal(left.feed(bytes.subarray(0, cut)), '')
      assert.equal(left.buffered, cut)
      assert.equal(right.feed(Buffer.from('{"ok":true}\n')), '{"ok":true}')
      if (k % 32 === 0) await tick()
      assert.equal(left.feed(bytes.subarray(cut)), body)
      assert.equal(left.buffered, 0)
      frames++
    }
    assert.equal(left.finish(), '')
  }
  parentPort.postMessage(frames)
}
