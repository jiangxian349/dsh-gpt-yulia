/**
 * Isolated lightweight Mihomo sidecar orchestrator (zero third-party dependencies).
 *
 * Architectural attributions:
 * - Dedicated per-purpose local Mihomo port isolation inspired by
 *   github.com/Rain-kl/PoolX (MIT).
 * - Ordinary-user sidecar & named-pipe controller conventions follow public
 *   Mihomo CLI flags (`-d`, `-f`, `-t`, `-ext-ctl-pipe`/`-ext-ctl-unix`).
 *   No external GPL source code is copied.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { mihomoRequest } from './clash.js'
import { probeProxyProtocol } from './gateway.js'

const STRIP_TOP_LEVEL_KEYS = new Set([
  'port', 'socks-port', 'redir-port', 'tproxy-port', 'mixed-port', 'listeners', 'inbounds',
  'external-controller', 'external-controller-tls', 'external-controller-unix', 'external-controller-pipe',
  'external-controller-cors', 'external-ui', 'external-ui-name', 'external-ui-url', 'secret',
  'tun', 'tuic-server', 'ss-config', 'vmess-config', 'ebpf', 'iptables', 'sniffer',
  'dns', 'mode', 'allow-lan', 'bind-address', 'profile', 'rules', 'rule-providers', 'sub-rules',
  'geodata-mode', 'geo-auto-update', 'geo-update-interval', 'geox-url', 'geodata-loader',
  'geosite-matcher', 'log-level', 'find-process-mode', 'unified-delay', 'ipv6', 'authentication',
  'skip-auth-prefixes', 'lan-allowed-ips', 'lan-disallowed-ips',
])

const INTERNAL_PSEUDO_TYPES = new Set(['Compatible', 'Pass', 'PassRule', 'Reject', 'RejectDrop'])
const WRAPPER_GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance'])
const SPECIAL_NODE_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'PassRule'])

export function defaultSidecarDir(env = process.env) {
  const override = String(env.DSH_GPT_SIDECAR_DIR || '').trim()
  if (override) return override
  return join(homedir(), '.dsh', 'cache', 'dsh-gpt-yulia', 'mihomo-sidecar')
}

function toYamlSafePath(filePath) {
  return String(filePath || '').replaceAll('\\', '/')
}

/**
 * Sanitize a user's Clash / Mihomo YAML for isolated sidecar execution without
 * any third-party YAML library.
 *
 * - Strips all conflicting ports, controllers, TUN, DNS, and GeoIP/GeoSite rules.
 * - Preserves `proxies`, `proxy-providers`, `proxy-groups`, `hosts`, and YAML anchors.
 * - Copies any local `proxy-providers` cache files into `<isolatedDir>/providers/`
 *   and sets `interval: 0` to prevent Windows file-lock contention with the main client.
 * - Forces `mode: global` so Mihomo exposes every node/provider under `GLOBAL`
 *   with ~17ms startup and zero GeoIP memory overhead.
 */
export function sanitizeClashYamlForSidecar(rawYaml, {
  mixedPort,
  sourceDir = '',
  isolatedDir = '',
  providerDir = 'providers',
  copyFileFn = copyFileSync,
  existsFn = existsSync,
  mkdirFn = mkdirSync,
} = {}) {
  const keptLines = []
  const copiedProviders = []
  let currentTopKey = ''
  let skipping = false
  let hasProxiesOrProviders = false
  let providerCounter = 0

  const lines = String(rawYaml || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '---' || trimmed === '...') continue
    const topMatch = /^["']?([A-Za-z0-9_-]+)["']?\s*:/.exec(line)
    if (topMatch) {
      currentTopKey = topMatch[1].toLowerCase()
      skipping = STRIP_TOP_LEVEL_KEYS.has(currentTopKey)
      if (currentTopKey === 'proxies' || currentTopKey === 'proxy-providers') {
        hasProxiesOrProviders = true
      }
    }
    if (skipping) continue

    if (currentTopKey === 'proxy-providers') {
      // Rewrite interval to 0 so isolated sidecar never races main Clash for provider writes
      const intervalMatch = /^(\s*["']?interval["']?\s*:)\s*\d+.*$/.exec(line)
      if (intervalMatch) {
        keptLines.push(`${intervalMatch[1]} 0`)
        continue
      }
      const pathMatch = /^(\s*["']?path["']?\s*:)\s*['"]?([^'"#\r\n]+?)['"]?\s*(#.*)?$/.exec(line)
      if (pathMatch && isolatedDir) {
        const rawPath = pathMatch[2].trim()
        const resolvedSrc = isAbsolute(rawPath) ? rawPath : (sourceDir ? resolve(sourceDir, rawPath) : '')
        if (!resolvedSrc || !existsFn(resolvedSrc)) throw new Error('请先在本机 Clash 中更新订阅缓存。')
        const destDir = join(isolatedDir, providerDir)
        const base = basename(resolvedSrc).replace(/[^A-Za-z0-9._-]/g, '_')
        const destPath = join(destDir, `${++providerCounter}-${base}`)
        mkdirFn(destDir, { recursive: true, mode: 0o700 })
        copyFileFn(resolvedSrc, destPath)
        copiedProviders.push({ src: resolvedSrc, dest: destPath })
        keptLines.push(`${pathMatch[1]} ${JSON.stringify(toYamlSafePath(destPath))}`)
        continue
      }
    }

    keptLines.push(line)
  }

  const header = [
    '# Generated by dsh-gpt-yulia isolated proxy sidecar',
    'mode: global',
    `mixed-port: ${Number(mixedPort) || 0}`,
    'allow-lan: false',
    'bind-address: 127.0.0.1',
    'log-level: warning',
    'ipv6: true',
    'unified-delay: true',
    "external-controller: ''",
    'tun:',
    '  enable: false',
    'dns:',
    '  enable: false',
    'profile:',
    '  store-selected: false',
    '  store-fake-ip: false',
    '',
  ]

  return {
    yaml: [...header, ...keptLines].join('\n') + '\n',
    copiedProviders,
    hasProxiesOrProviders,
  }
}

/** Discover an installed Mihomo / Clash Meta executable on the local host (no bundled binary). */
export function discoverMihomoBinary({
  configured = '',
  platform = process.platform,
  env = process.env,
  existsFn = existsSync,
} = {}) {
  const cleanCfg = String(configured || env.DSH_GPT_MIHOMO_BIN || '').trim()
  if (cleanCfg) return existsFn(cleanCfg) ? cleanCfg : ''

  const home = homedir()
  const candidates = []
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    candidates.push(
      join(pf, 'Clash Verge', 'verge-mihomo.exe'),
      join(pf, 'Clash Verge', 'verge-mihomo-alpha.exe'),
      join(localAppData, 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
      join(pf, 'Mihomo Party', 'resources', 'sidecar', 'mihomo.exe'),
      join(pf, 'Mihomo Party', 'resources', 'sidecar', 'mihomo-alpha.exe'),
      join(localAppData, 'Programs', 'mihomo-party', 'resources', 'sidecar', 'mihomo.exe'),
      join(pf, 'Clash Nyanpasu', 'mihomo.exe'),
      join(pf, 'FlClash', 'FlClashCore.exe'),
      join(pf86, 'Clash Verge', 'verge-mihomo.exe'),
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo',
      '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo-alpha',
      '/Applications/Mihomo Party.app/Contents/Resources/sidecar/mihomo',
      '/opt/homebrew/bin/mihomo',
      '/usr/local/bin/mihomo',
    )
  } else {
    candidates.push(
      '/usr/bin/verge-mihomo',
      '/usr/local/bin/mihomo',
      '/usr/bin/mihomo',
      join(home, '.local', 'bin', 'mihomo'),
    )
  }

  const pathEnv = String(env.PATH || env.Path || '')
  const exeNames = platform === 'win32'
    ? ['verge-mihomo.exe', 'mihomo.exe', 'clash-meta.exe']
    : ['verge-mihomo', 'mihomo', 'clash-meta']
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    for (const name of exeNames) candidates.push(join(cleanDir, name))
  }

  for (const cand of candidates) {
    try {
      if (existsFn(cand)) return cand
    } catch { /* ignore */ }
  }
  return ''
}

/** Windows fallback: inspect running Mihomo / Clash Verge processes to find custom-drive or portable installs. */
export function discoverRunningMihomoBinaryWindows({ platform = process.platform, existsFn = existsSync, execFn = null } = {}) {
  if (platform !== 'win32') return Promise.resolve('')
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn()).then((p) => {
      const clean = String(p || '').trim()
      return clean && existsFn(clean) ? clean : ''
    }).catch(() => '')
  }
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const cmd = existsSync(psExe) ? psExe : 'powershell.exe'
  const filter = "Name='verge-mihomo.exe' OR Name='verge-mihomo-alpha.exe' OR Name='mihomo.exe' OR Name='mihomo-alpha.exe' OR Name='clash-meta.exe' OR Name='FlClashCore.exe'"
  return new Promise((resolveBin) => {
    execFile(
      cmd,
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ExecutablePath -First 1)`],
      { timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err) { resolveBin(''); return }
        const found = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
        resolveBin(found && existsFn(found) ? found : '')
      },
    )
  })
}

/** Discover the user's local Clash / Mihomo runtime YAML config containing nodes. */
export function discoverClashSourceYaml({
  configured = '',
  binaryPath = '',
  platform = process.platform,
  env = process.env,
  existsFn = existsSync,
  statFn = statSync,
} = {}) {
  const cleanCfg = String(configured || env.DSH_GPT_CLASH_CONFIG || '').trim()
  if (cleanCfg) return existsFn(cleanCfg) ? cleanCfg : ''

  const home = homedir()
  const candidates = []
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    candidates.push(
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
      join(appData, 'clash-verge', 'clash-verge.yaml'),
      join(appData, 'mihomo-party', 'work', 'config.yaml'),
      join(appData, 'mihomo-party', 'mihomo.yaml'),
      join(appData, 'mihomo-party', 'config.yaml'),
      join(appData, 'clash-nyanpasu', 'clash-config.yaml'),
      join(appData, 'flclash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
    )
    if (binaryPath) {
      const binDir = dirname(String(binaryPath))
      candidates.push(
        join(binDir, '.config', 'clash-verge.yaml'),
        join(binDir, '.config', 'config.yaml'),
        join(binDir, 'data', 'work', 'config.yaml'),
      )
    }
  } else if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    candidates.push(
      join(appSupport, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appSupport, 'clash-verge', 'clash-verge.yaml'),
      join(appSupport, 'mihomo-party', 'work', 'config.yaml'),
      join(appSupport, 'mihomo-party', 'mihomo.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
    )
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(home, '.config')
    candidates.push(
      join(xdg, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(xdg, 'clash-verge', 'clash-verge.yaml'),
      join(xdg, 'mihomo-party', 'work', 'config.yaml'),
      join(xdg, 'mihomo-party', 'mihomo.yaml'),
      join(xdg, 'mihomo', 'config.yaml'),
      join(xdg, 'clash', 'config.yaml'),
    )
  }

  const existing = []
  for (const file of candidates) {
    try {
      if (!existsFn(file)) continue
      const st = statFn(file)
      if (st && st.size > 0) existing.push({ file, mtimeMs: st.mtimeMs || 0 })
    } catch { /* ignore */ }
  }
  if (existing.length === 0) return ''
  // Prefer the first canonical client config, or newest when multiple clients exist
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return existing[0].file
}

export function buildIsolatedControllerAddress({
  isolatedDir,
  pid = process.pid,
  platform = process.platform,
  rand = randomBytes(4).toString('hex'),
} = {}) {
  if (platform === 'win32') {
    return {
      transport: 'pipe',
      target: `\\\\.\\pipe\\dsh-gpt-mihomo-${pid}-${rand}`,
      flag: '-ext-ctl-pipe',
      secret: '',
    }
  }
  return {
    transport: 'pipe',
    target: join(isolatedDir, `ctl-${pid}-${rand}.sock`),
    flag: '-ext-ctl-unix',
    secret: '',
  }
}

function inspectProcessCmdline(pid, platform = process.platform) {
  return new Promise((resolveCmd) => {
    if (platform === 'win32') {
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const cmd = existsSync(psExe) ? psExe : 'powershell.exe'
      execFile(
        cmd,
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`],
        { timeout: 2500, windowsHide: true },
        (err, stdout) => resolveCmd(err ? '' : String(stdout || '').trim()),
      )
      return
    }
    execFile('ps', ['-p', String(pid), '-o', 'args='], { timeout: 2000 }, (err, stdout) => {
      resolveCmd(err ? '' : String(stdout || '').trim())
    })
  })
}

/** Safely reap a leaked orphan sidecar PID only after verifying its command line belongs to us. */
export async function reapStaleSidecar({
  pidFile,
  isolatedDir,
  inspectCmdlineFn = inspectProcessCmdline,
  killFn = (pid) => process.kill(pid, 'SIGTERM'),
} = {}) {
  if (!pidFile || !existsSync(pidFile)) return { killed: false }
  let record = null
  try {
    record = JSON.parse(readFileSync(pidFile, 'utf8'))
  } catch {
    try { unlinkSync(pidFile) } catch { /* ignore */ }
    return { killed: false }
  }
  const pid = Number(record?.pid)
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    try { unlinkSync(pidFile) } catch { /* ignore */ }
    return { killed: false }
  }
  let killed = false
  try {
    const cmdline = String(await inspectCmdlineFn(pid) || '')
    const normCmd = cmdline.toLowerCase().replaceAll('\\', '/')
    const normDir = String(isolatedDir || record?.isolatedDir || '').toLowerCase().replaceAll('\\', '/')
    const belongsToUs = Boolean(normCmd && ((normDir && normCmd.includes(normDir)) || normCmd.includes('dsh-gpt-mihomo')))
    if (belongsToUs) {
      try {
        killFn(pid)
        killed = true
      } catch { /* already exited */ }
    }
  } finally {
    try { unlinkSync(pidFile) } catch { /* ignore */ }
  }
  return { killed, pid }
}

function probeMixedPort(candidate) {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(candidate, '127.0.0.1', () => {
      const { port } = srv.address()
      const udp = createSocket('udp4')
      const finish = error => {
        udp.close()
        srv.close(() => error ? reject(error) : resolvePort(port))
      }
      udp.once('error', finish)
      udp.bind(port, '127.0.0.1', () => finish())
    })
  })
}

// Windows reserves different port ranges for UDP and TCP. Mihomo may keep
// its controller alive even when one failed bind disabled the whole listener.
export async function pickFreeLoopbackPort(probe = probeMixedPort) {
  for (let i = 0; i < 16; i++) {
    try { return await probe(i === 0 ? 0 : randomInt(20000, 49152)) }
    catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    }
  }
  throw new Error('未找到可同时监听 TCP 和 UDP 的独享代理端口。')
}

async function mixedReady(port) {
  const result = await probeProxyProtocol('http://127.0.0.1:' + port, { timeoutMs: 700 })
  return result.ok
}

function validateMihomoConfig(binary, isolatedDir, yamlPath, timeoutMs = 6000) {
  return new Promise((resolveVal) => {
    execFile(
      binary,
      ['-d', isolatedDir, '-f', yamlPath, '-t'],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          resolveVal({ ok: true })
          return
        }
        const raw = `${stderr || ''}\n${stdout || ''}`.trim() || err.message
        resolveVal({ ok: false, error: raw.slice(-300) })
      },
    )
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function extractSidecarNodes(proxiesMap) {
  const globalEntry = proxiesMap?.GLOBAL
  const all = Array.isArray(globalEntry?.all) ? globalEntry.all.map(String) : []
  const leafNodes = []
  const specialNodes = []
  for (const name of all) {
    const info = proxiesMap[name] ?? {}
    const type = String(info.type || 'Unknown')
    if (INTERNAL_PSEUDO_TYPES.has(type)) continue
    if (WRAPPER_GROUP_TYPES.has(type)) continue
    const last = Array.isArray(info.history) && info.history.length > 0
      ? info.history[info.history.length - 1]
      : undefined
    const delay = typeof last?.delay === 'number' ? last.delay : 0
    const item = {
      name,
      type,
      alive: Boolean(info.alive),
      delay,
      isSpecial: type === 'Unknown' || SPECIAL_NODE_TYPES.has(type) || name === 'DIRECT' || name === 'REJECT',
    }
    if (item.isSpecial) specialNodes.push(item)
    else leafNodes.push(item)
  }
  return [...leafNodes, ...specialNodes]
}

export class IsolatedMihomoSidecar {
  constructor({ isolatedDir = defaultSidecarDir(), logger = null, deps = {} } = {}) {
    this.isolatedDir = isolatedDir
    this.pidFile = join(isolatedDir, 'sidecar.pid.json')
    this.runtimeYamlPath = join(isolatedDir, 'runtime.yaml')
    this.logger = logger
    this.deps = deps
    this.child = null
    this.port = 0
    this.controller = null
    this.version = ''
    this.activeNode = null
    this.binaryPath = ''
    this.sourceYamlPath = ''
    this.sourceMtimeMs = 0
    this.lastError = ''
    this.startingPromise = null
    this.rebinding = null
    this.#exitHook = () => {
      if (this.child && !this.child.killed) {
        try { this.child.kill() } catch { /* ignore */ }
      }
    }
  }

  #exitHook

  #log(msg) {
    if (typeof this.logger === 'function') this.logger(`[sidecar] ${msg}`)
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.port > 0 && this.controller?.available)
  }

  getController() {
    return this.isRunning() ? this.controller : null
  }

  async #ensureListener(yamlPath = this.runtimeYamlPath) {
    if (this.rebinding) return this.rebinding
    this.rebinding = this.#verifyListener(yamlPath).finally(() => { this.rebinding = null })
    return this.rebinding
  }

  async #verifyListener(yamlPath) {
    const ready = this.deps.portReady ?? mixedReady
    const ctl = this.controller
    const valid = () => this.isRunning() && this.controller === ctl
    if (await ready(this.port)) return valid()
    const request = this.deps.mihomoRequest ?? mihomoRequest
    const pick = this.deps.pickFreePort ?? pickFreeLoopbackPort
    for (let i = 0; i < 3 && valid(); i++) {
      try {
        const port = await pick()
        if (!valid()) return false
        const res = await request(ctl, '/configs', {
          method: 'PATCH', body: { 'mixed-port': port }, timeoutMs: 2500,
        })
        if (![200, 204].includes(res.status) || !await ready(port) || !valid()) continue
        const yaml = readFileSync(yamlPath, 'utf8')
        writeFileSync(yamlPath, yaml.replace(/^mixed-port: \d+$/m, 'mixed-port: ' + port), { mode: 0o600 })
        this.port = port
        this.lastError = ''
        return true
      } catch { /* Another process may have taken the port after release. */ }
    }
    this.lastError = '独享代理端口无法监听，请检查本机 TCP 和 UDP 端口。'
    return false
  }

  getStatus() {
    return {
      running: this.isRunning(),
      port: this.isRunning() ? this.port : 0,
      activeNode: this.isRunning() ? this.activeNode : null,
      version: this.version,
      binaryPath: this.binaryPath,
      sourceYamlPath: this.sourceYamlPath,
      error: this.lastError,
    }
  }

  async ensureStarted({
    mihomoBinary = '',
    clashConfigPath = '',
    preferredNode = '',
    nodePriority = [],
    disabledNodes = ['DIRECT', 'REJECT'],
  } = {}) {
    if (this.syncing) await this.syncing
    if (this.startingPromise) return this.startingPromise
    if (this.isRunning()) {
      if (!await this.#ensureListener()) return { ok: false, error: this.lastError }
      // A listening port does not guarantee that GLOBAL is using a real node.
      const state = await this.getClashState()
      if (!state.available || !state.nodes.some(n => n.name === state.activeNode && !n.isSpecial && !disabledNodes.includes(n.name))) {
        return { ok: false, error: '未能确认独享代理正在使用可用节点。' }
      }
      return { ok: true, port: this.port, activeNode: state.activeNode, version: this.version }
    }
    this.startingPromise = this.#startInternal({ mihomoBinary, clashConfigPath, preferredNode, nodePriority, disabledNodes })
      .catch(async () => {
        this.lastError = '独享代理启动失败，请检查配置、订阅缓存和目录权限。'
        await this.stop()
        return { ok: false, error: this.lastError }
      })
      .finally(() => { this.startingPromise = null })
    return this.startingPromise
  }

  async #startInternal({ mihomoBinary, clashConfigPath, preferredNode, nodePriority, disabledNodes }) {
    this.lastError = ''
    const findBin = this.deps.discoverMihomoBinary ?? discoverMihomoBinary
    const findRunningBin = this.deps.discoverRunningMihomoBinaryWindows ?? discoverRunningMihomoBinaryWindows
    const findYaml = this.deps.discoverClashSourceYaml ?? discoverClashSourceYaml
    const pickPort = this.deps.pickFreePort ?? pickFreeLoopbackPort
    const validateCfg = this.deps.validateConfigFn ?? validateMihomoConfig
    const spawnChild = this.deps.spawnFn ?? spawn
    const reapFn = this.deps.reapStaleFn ?? reapStaleSidecar
    const reqFn = this.deps.mihomoRequest ?? mihomoRequest

    let bin = findBin({ configured: mihomoBinary })
    if (!bin && !mihomoBinary && !this.deps.discoverMihomoBinary) {
      bin = await findRunningBin()
    }
    if (!bin) {
      this.lastError = '未在本机找到 Mihomo / Clash Verge 内核程序，无法启动插件独享代理'
      return { ok: false, error: this.lastError }
    }
    const srcYaml = findYaml({ configured: clashConfigPath, binaryPath: bin })
    if (!srcYaml) {
      this.lastError = '未在本机找到 Clash 节点配置文件（如 clash-verge.yaml），请先在 Clash 中导入订阅'
      return { ok: false, error: this.lastError }
    }

    mkdirSync(this.isolatedDir, { recursive: true, mode: 0o700 })
    await reapFn({ pidFile: this.pidFile, isolatedDir: this.isolatedDir }).catch(() => {})

    let rawYaml = ''
    let srcMtime = 0
    try {
      rawYaml = readFileSync(srcYaml, 'utf8')
      srcMtime = statSync(srcYaml).mtimeMs || 0
    } catch (err) {
      this.lastError = `读取 Clash 节点配置失败：${err instanceof Error ? err.message : String(err)}`
      return { ok: false, error: this.lastError }
    }

    const port = await pickPort()
    this.runtimeYamlPath = join(this.isolatedDir, 'runtime.yaml')
    const sanitized = sanitizeClashYamlForSidecar(rawYaml, {
      mixedPort: port,
      sourceDir: dirname(srcYaml),
      isolatedDir: this.isolatedDir,
    })
    if (!sanitized.hasProxiesOrProviders) {
      this.lastError = `配置文件 ${basename(srcYaml)} 中未包含 proxies 或 proxy-providers 节点定义`
      return { ok: false, error: this.lastError }
    }

    writeFileSync(this.runtimeYamlPath, sanitized.yaml, { encoding: 'utf8', mode: 0o600 })
    const check = await validateCfg(bin, this.isolatedDir, this.runtimeYamlPath)
    if (!check.ok) {
      this.lastError = `隔离 Mihomo 配置预检失败：${check.error}`
      return { ok: false, error: this.lastError }
    }

    const ctl = buildIsolatedControllerAddress({ isolatedDir: this.isolatedDir })
    if (process.platform !== 'win32' && existsSync(ctl.target)) {
      try { unlinkSync(ctl.target) } catch { /* ignore */ }
    }

    let stderrBuf = ''
    const child = spawnChild(bin, ['-d', this.isolatedDir, '-f', this.runtimeYamlPath, ctl.flag, ctl.target], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let launchError = false
    child.on('error', () => { launchError = true })
    child.stderr?.on('data', (chunk) => { stderrBuf = (stderrBuf + chunk.toString()).slice(-800) })
    child.on('exit', () => {
      if (this.child === child) {
        process.removeListener('exit', this.#exitHook)
        this.child = null
        this.port = 0
        this.controller = null
      }
    })
    this.child = child
    this.binaryPath = bin
    this.sourceYamlPath = srcYaml
    this.sourceMtimeMs = srcMtime
    process.once('exit', this.#exitHook)

    if (child.pid) {
      try {
        writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, isolatedDir: this.isolatedDir, startedAt: new Date().toISOString() }), 'utf8')
      } catch { /* ignore */ }
    }

    // Poll isolated controller until /version answers (typically ready in <100ms)
    const deadline = Date.now() + 6000
    let version = ''
    while (Date.now() < deadline) {
      if (launchError) {
        this.lastError = '无法启动独立代理内核，请检查内核路径和运行权限。'
        await this.stop()
        return { ok: false, error: this.lastError }
      }
      if (child.exitCode !== null) {
        this.lastError = `独立代理内核异常退出（exit=${child.exitCode}）：${stderrBuf.trim() || '未知错误'}`
        await this.stop()
        return { ok: false, error: this.lastError }
      }
      try {
        const v = await reqFn(ctl, '/version', { timeoutMs: 800 })
        if (v.status === 200 && v.json?.version) {
          version = String(v.json.version)
          break
        }
      } catch { /* keep polling */ }
      await sleep(80)
    }

    if (!version) {
      this.lastError = '独立代理内核启动超时，未响应控制接口'
      await this.stop()
      return { ok: false, error: this.lastError }
    }

    this.port = port
    this.version = version
    this.controller = { ...ctl, available: true, version, meta: true }
    if (!await this.#ensureListener()) {
      await this.stop()
      return { ok: false, error: this.lastError }
    }
    this.#log(`started ${version} on 127.0.0.1:${port}`)

    // Pick initial real node so GLOBAL does not remain stuck on DIRECT
    const selected = await this.#selectInitialNode({ preferredNode, nodePriority, disabledNodes, reqFn })
    if (!selected.ok) {
      this.lastError = selected.error
      await this.stop()
      return selected
    }
    return { ok: true, port: this.port, activeNode: this.activeNode, version: this.version }
  }

  async #selectInitialNode({ preferredNode, nodePriority, disabledNodes, reqFn }) {
    const state = await this.getClashState({ reqFn })
    if (!state.available) return { ok: false, error: '无法读取独享代理节点。' }
    const blocked = new Set(disabledNodes)
    const eligible = new Set(state.nodes.filter(n => !n.isSpecial && !blocked.has(n.name)).map(n => n.name))
    const chosen = [preferredNode, ...nodePriority, ...eligible].find(name => eligible.has(name))
    if (!chosen) return { ok: false, error: '没有可用的独享节点，请检查订阅和禁用列表。' }
    if (chosen === state.activeNode) return { ok: true, node: chosen }
    return this.selectNode(chosen, { reqFn })
  }

  async selectNode(nodeName, { reqFn = this.deps.mihomoRequest ?? mihomoRequest } = {}) {
    if (!this.isRunning()) return { ok: false, error: '插件独立代理内核未运行' }
    if (!nodeName) return { ok: false, error: '未指定节点名称' }
    try {
      const res = await reqFn(this.controller, '/proxies/GLOBAL', {
        method: 'PUT',
        body: { name: nodeName },
        timeoutMs: 3000,
      })
      if (res.status === 204 || res.status === 200) {
        const state = await this.getClashState({ reqFn })
        if (!state.available || state.activeNode !== nodeName || !state.nodes.some(n => n.name === nodeName && !n.isSpecial)) {
          return { ok: false, error: '独享代理未确认节点切换。' }
        }
        return { ok: true, node: nodeName }
      }
      return { ok: false, error: `独立内核切换节点失败（HTTP ${res.status}）` }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Read isolated sidecar state in the exact same shape as doctor/clash.js getClashState(). */
  async getClashState({ reqFn = this.deps.mihomoRequest ?? mihomoRequest } = {}) {
    if (!this.isRunning()) {
      return {
        available: false,
        isolated: true,
        error: this.lastError || '插件独立代理内核未运行',
        groups: [],
        group: 'GLOBAL',
        activeNode: null,
        nodes: [],
        mixedPort: 0,
        tunEnabled: false,
      }
    }
    try {
      const proxiesRes = await reqFn(this.controller, '/proxies', { timeoutMs: 3000 })
      if (proxiesRes.status !== 200) throw new Error('无法读取独享代理控制器状态。')
      const proxiesMap = proxiesRes.json?.proxies ?? {}
      const nodes = extractSidecarNodes(proxiesMap)
      const activeNode = proxiesMap.GLOBAL?.now ? String(proxiesMap.GLOBAL.now) : null
      this.activeNode = activeNode
      return {
        available: true,
        isolated: true,
        controller: this.controller,
        transport: this.controller.transport,
        version: this.version,
        mixedPort: this.port,
        mode: 'global',
        tunEnabled: false,
        groups: [{ name: 'GLOBAL', type: 'Selector', now: activeNode, all: nodes.map((n) => n.name) }],
        group: 'GLOBAL',
        activeNode,
        nodes,
      }
    } catch (err) {
      return {
        available: false,
        isolated: true,
        error: `读取独立代理内核状态失败：${err instanceof Error ? err.message : String(err)}`,
        groups: [],
        group: 'GLOBAL',
        activeNode: null,
        nodes: [],
        mixedPort: 0,
        tunEnabled: false,
      }
    }
  }

  /** Reload isolated sidecar config when the source Clash YAML changed (or when forced). */
  async syncConfig(options = {}) {
    if (this.startingPromise) await this.startingPromise
    if (this.syncing) return this.syncing
    if (!this.isRunning()) return this.ensureStarted(options)
    this.syncing = this.#syncRunning(options)
      .catch(() => ({ ok: false, error: '无法读取或预检新配置，请检查本机订阅缓存和文件权限。' }))
      .finally(() => { this.syncing = null })
    return this.syncing
  }

  async #syncRunning({ force, clashConfigPath, preferredNode, nodePriority = [], disabledNodes = ['DIRECT', 'REJECT'] }) {
    const findYaml = this.deps.discoverClashSourceYaml ?? discoverClashSourceYaml
    const validateCfg = this.deps.validateConfigFn ?? validateMihomoConfig
    const reqFn = this.deps.mihomoRequest ?? mihomoRequest
    const srcYaml = clashConfigPath || this.sourceYamlPath || findYaml({ binaryPath: this.binaryPath })
    if (!srcYaml || !existsSync(srcYaml)) {
      return { ok: false, error: '未找到源 Clash 配置文件' }
    }
    let mtime = 0
    try { mtime = statSync(srcYaml).mtimeMs || 0 } catch { /* ignore */ }
    if (!force && srcYaml === this.sourceYamlPath && mtime > 0 && mtime === this.sourceMtimeMs) {
      return { ok: true, reloaded: false, activeNode: this.activeNode }
    }
    // Alternate two disjoint YAML/provider slots so a failed validation or
    // reload can never overwrite the files needed by the active controller.
    const previous = this.runtimeYamlPath
    const alternate = basename(previous) === 'runtime.yaml'
    const nextYamlPath = join(this.isolatedDir, alternate ? 'runtime.next.yaml' : 'runtime.yaml')
    const rawYaml = readFileSync(srcYaml, 'utf8')
    const sanitized = sanitizeClashYamlForSidecar(rawYaml, {
      mixedPort: this.port,
      sourceDir: dirname(srcYaml),
      isolatedDir: this.isolatedDir,
      providerDir: alternate ? 'providers-next' : 'providers',
    })
    if (!sanitized.hasProxiesOrProviders) {
      return { ok: false, error: '源 Clash 配置文件中未包含可用节点' }
    }
    writeFileSync(nextYamlPath, sanitized.yaml, { encoding: 'utf8', mode: 0o600 })
    const check = await validateCfg(this.binaryPath, this.isolatedDir, nextYamlPath)
    if (!check.ok) {
      try { unlinkSync(nextYamlPath) } catch { /* ignore */ }
      return { ok: false, error: '新节点配置校验失败。' }
    }
    const state = await this.getClashState({ reqFn })
    if (!state.available) return { ok: false, error: '同步前无法确认独享控制器状态。' }
    const original = state.activeNode
    const reload = async path => {
      try {
        const res = await reqFn(this.controller, '/configs?force=true', {
          method: 'PUT', body: { path }, timeoutMs: 5000,
        })
        return res.status === 204 || res.status === 200
      } catch { return false }
    }
    if (await reload(nextYamlPath)) {
      const selected = await this.#selectInitialNode({
        preferredNode: original || preferredNode, nodePriority: [preferredNode, ...nodePriority], disabledNodes, reqFn,
      })
      if (selected.ok && await this.#ensureListener(nextYamlPath)) {
        this.runtimeYamlPath = nextYamlPath
        this.sourceYamlPath = srcYaml
        this.sourceMtimeMs = mtime
        this.lastError = ''
        return { ok: true, reloaded: true, activeNode: this.activeNode }
      }
    }
    if (await reload(previous) && !disabledNodes.includes(original) && (await this.selectNode(original, { reqFn })).ok && await this.#ensureListener()) {
      return { ok: false, restored: true, error: '新节点不可用，已恢复原配置和节点。' }
    }
    this.lastError = '同步失败且无法确认原节点，已停止独享内核。'
    await this.stop()
    return { ok: false, stopped: true, error: this.lastError }
  }

  async stop() {
    process.removeListener('exit', this.#exitHook)
    const child = this.child
    const ctl = this.controller
    this.child = null
    this.activeNode = null
    this.port = 0
    this.controller = null
    if (child && child.exitCode === null && !child.killed) {
      await new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          resolveStop()
        }, 1500)
        timer.unref?.()
        child.once('exit', () => { clearTimeout(timer); resolveStop() })
        try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolveStop() }
      })
    }
    if (child?.pid && existsSync(this.pidFile)) {
      try { unlinkSync(this.pidFile) } catch { /* ignore */ }
    }
    if (process.platform !== 'win32' && ctl?.target && existsSync(ctl.target)) {
      try { unlinkSync(ctl.target) } catch { /* ignore */ }
    }
  }
}
