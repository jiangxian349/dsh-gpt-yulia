// Exercise the installed DSH worker only with a fixed offline test program.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function ptcCheck(ctx, libraries, turn) {
  const { NodePtcRuntime } = await libraries.load('dsh-ptc-runtime-node')
  const { LocalSubprocessRuntime } = await libraries.load('dsh-subprocess-local')
  const { renderToolsSdk } = await libraries.load('dsh-tool-registry-ptc')
  const { RUN_CODE_NAME } = await libraries.load('dsh-tools')
  const cwd = mkdtempSync(join(process.cwd(), 'ptc-test-'))
  const bootstrapPath = join(cwd, 'worker.mjs')
  let runtime, subprocess
  try {
    writeFileSync(bootstrapPath, libraries.ptcWorker(), { flag: 'wx' })
    ctx.provide('fs', { processPathFromHostPath: path => path })
    ctx.provide('sandbox', {})
    ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: cwd, mode: 'danger-full-access' }) })
    subprocess = await ctx.plugin(LocalSubprocessRuntime)
    runtime = await ctx.plugin(NodePtcRuntime, {
      executionMode: 'per-call', timeoutMs: 10000,
      launch: { kind: 'node-script', executable: process.execPath, bootstrapPath },
    })
    const engine = ctx.get('ptcRuntime')
    const description = renderToolsSdk([{
      name: 'double', description: 'Double n', output: { type: 'number' },
      parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    }], engine.programFormat)
    const tools = [{ name: RUN_CODE_NAME, description, parameters: {
      type: 'object', properties: { code: { type: 'string' } }, required: ['code'],
    } }]
    const first = await turn(tools)
    const [call] = first.blocks()
    assert.equal(first.finish.kind, 'tool-calls')
    assert.equal(call.name, RUN_CODE_NAME)
    const program = 'return await tools.double({ n: 461 })'
    assert.deepEqual(JSON.parse(call.arguments), { code: program })
    let hits = 0
    const spec = engine.resolve({
      program, bindings: [{ global: 'tools', functions: {
        double: async ({ n }) => { hits++; return 2 * n },
      } }],
    })
    const result = await engine.run(spec)
    assert.equal(hits, 1, JSON.stringify(result))
    assert.equal(result.value, 922, JSON.stringify(result))
    const last = await turn(tools, call, String(result.value))
    assert.equal(last.finish.kind, 'stop')
    assert.equal(JSON.parse(last.blocks().find(b => b.type === 'text').text)[0].contentItems[0].text, '922')
    assert.equal(hits, 1)
    console.log('PASS DSH PTC Node worker, run_code, one inner dispatch and return')
  } finally {
    await runtime?.dispose()
    await subprocess?.dispose()
    rmSync(cwd, { force: true, recursive: true })
  }
}
