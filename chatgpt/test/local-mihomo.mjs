// Optional integration test. No discovery of subscriptions or shared controller.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverMihomoBinary, IsolatedMihomoSidecar } from '../proxy/mihomo-sidecar.js'
import { ProxyManager } from '../proxy/manager.js'
import { probeProxyProtocol } from '../proxy/gateway.js'

const binary = discoverMihomoBinary()
assert.ok(binary, 'Set DSH_GPT_MIHOMO_BIN to the installed Mihomo executable.')
const root = mkdtempSync(join(process.cwd(), 'mihomo-local-'))
const source = join(root, 'fixture.yaml')
const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'sidecar') })
const cfg = { mode: 'clash_isolated', isolated: {
  mihomoBinary: binary, clashConfigPath: source, allowSharedFallback: false, node: 'A', disabledNodes: ['blocked'],
} }
const write = names => writeFileSync(source, 'proxies:\n' + names.map(name =>
  '  - { name: ' + name + ', type: http, server: 127.0.0.1, port: 1 }\n').join(''))
const manager = new ProxyManager({ getProxyConfig: () => cfg, deps: {
  sidecar, getClashState: async () => assert.fail('Must not contact shared controller'),
  // Only the external latency measurement is simulated.
  mihomoRequest: async () => ({ status: 200, json: { delay: 10 } }),
} })
try {
  write(['A', 'B'])
  const initial = await manager.resolveUpstream()
  assert.equal(initial.activeNode, 'A', initial.error)
  assert.ok((await probeProxyProtocol(initial.upstreamUrl)).ok)
  console.log('PASS isolated Mihomo startup, controller and mixed port', sidecar.version)
  assert.equal(await manager.failover(() => true), true)
  assert.equal((await sidecar.getClashState()).activeNode, 'B')
  write(['B', 'C'])
  const sync = () => sidecar.syncConfig({ ...cfg.isolated, preferredNode: 'A', force: true })
  assert.equal((await sync()).activeNode, 'B')
  write(['blocked'])
  const rejected = await sync()
  assert.equal(rejected.restored, true, JSON.stringify(rejected))
  assert.equal((await manager.resolveUpstream()).activeNode, 'B')
  write(['C'])
  assert.equal((await sync()).activeNode, 'C')
  assert.equal((await manager.resolveUpstream()).activeNode, 'C')
  console.log('PASS controller failover, retained selection, rollback and replacement')
} finally {
  await manager.close()
  assert.ok(!sidecar.isRunning())
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
