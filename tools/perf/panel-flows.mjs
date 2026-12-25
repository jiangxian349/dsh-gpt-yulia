// These tests use the same offline host as the screenshots. No external
// endpoint, browser profile or DSH preferences are used.
import assert from 'node:assert/strict'

const open = async (page, id) => {
  const trigger = page.locator('[data-collapsible="' + id + '"] button[aria-expanded]')
  await trigger.focus()
  await trigger.press('Enter')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(await trigger.evaluate(el => document.activeElement === el), true)
}

async function settings(page) {
  for (const id of ['context', 'logs', 'clash', 'models', 'connection']) await open(page, id)
  const raw = await page.locator('main').innerText()
  assert.doesNotMatch(raw, /undefined|NaN|\bnull\b/, 'partial diagnostics must not leak JS values')
  assert.equal(await page.getByRole('meter', { name: '周额度剩余' }).getAttribute('aria-valuenow'), '73')
  assert.equal(await page.locator('[data-current-model]').count(), 1)
  assert.equal(await page.locator('[data-collapsible][data-open=true]').count(), 5)
  const widths = [320, 380, 442, 480, 510, 529, 551, 570, 601, 650, 900]
  for (const width of widths) {
    await page.setViewportSize({ width, height: 810 })
    const issues = await page.evaluate(async () => {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      const problems = []
      const root = document.querySelector('main')
      if (document.documentElement.scrollWidth > innerWidth) problems.push('window')
      for (const el of root.querySelectorAll('[data-collapsible], [data-node-list], [data-section], button, .dsh-gpt-node-row')) {
        const r = el.getBoundingClientRect()
        if (el.scrollWidth > el.clientWidth + 1 || r.right > innerWidth + 1 || r.left < -1) {
          problems.push([el.dataset.collapsible || el.dataset.section || el.className, el.scrollWidth, el.clientWidth])
        }
      }
      return problems
    })
    assert.deepEqual(issues, [], 'overflow ' + width + ' ' + JSON.stringify(issues.slice(0, 6)))
  }
  await page.setViewportSize({ width: 650, height: 810 })
  await page.getByLabel('上下文窗口', { exact: true }).selectOption('custom')
  const box = page.getByLabel('自定义上下文窗口', { exact: true })
  await box.fill('invalid')
  assert.equal(await box.getAttribute('aria-invalid'), 'true')
  assert.ok(await page.getByRole('button',{ name: '保存上下文窗口' }).isDisabled())
  await box.fill('256K')
  await box.press('Enter')
  await page.waitForFunction(() => window.bench.toggle('context').textContent.includes('256,000'))
  await page.getByRole('button', { name: '恢复自动' }).click()
  await page.waitForFunction(() => window.bench.toggle('context').textContent.includes('自动'))
  const timing = page.getByLabel('首响应超时', { exact: true })
  const policy = page.getByRole('switch', { name: '无响应或报错时修复连接' })
  const failover = page.getByRole('switch', { name: '独享节点异常时自动切换' })
  await policy.press('Space')
  await page.waitForFunction(() => window.bench.log.includes('policy') && !window.bench.button('刷新').disabled)
  assert.equal(await policy.isChecked(), false)
  assert.equal(await failover.isDisabled(), true)
  assert.equal(await timing.isDisabled(), false)
  await policy.press('Space')
  await page.waitForFunction(() => window.bench.log.filter(v => v === 'policy').length === 2 && !window.bench.button('刷新').disabled)
  assert.equal(await failover.isDisabled(), false)
  const custom = page.locator('[data-proxy-mode=custom]')
  await custom.click()
  const url = page.locator('[data-input=custom-proxy-url]')
  await url.fill('http://127.0.0.1:1234')
  assert.equal(await url.getAttribute('type'), 'password')
  await page.locator('[data-proxy-mode=clash_isolated]').click()
  assert.equal(await url.count(), 0)
  const actions = await page.evaluate(() => window.bench.log)
  assert.equal(actions.filter(a => a === 'save').length, 0)
  assert.equal(actions.filter(a => a === 'context').length, 2)
  console.log('PASS keyboard, context, switches, discard unsaved proxy, partial data, widths', widths.join(','))
}

export async function verifyFlows(withPanel, client) {
  await withPanel(12, 'overview', 650, false, settings)
  await withPanel(12, 'handover', 650, false, page => page.evaluate(checkLifecycle, client))
  console.log('PASS shared badge read, paired subscriptions, abort, overlapping reload and last style release')
  await withPanel(12, 'quota', 650, false, async page => {
    assert.equal(await page.locator('[data-quota-error]').count(), 1)
    await page.getByRole('button', { name: '重试读取' }).click()
    await page.waitForSelector('[data-quota-windows]')
    assert.equal(await page.locator('[data-quota-error]').count(), 0)
    assert.equal(await page.getByRole('meter').count(), 1)
    console.log('PASS quota unavailable, explicit retry, weekly only')
  })
  await withPanel(12, 'failure', 650, false, async page => {
    await page.getByRole('button', { name: '切换到 香港 · 02', exact: true }).click()
    await page.getByText(/未切换到 香港/).first().waitFor()
    await page.getByRole('button', { name: '切换到 新加坡 · 03', exact: true }).click()
    await page.waitForSelector('[data-quota-windows]')
    const visible = await page.locator('[data-section=diagnosis]').innerText()
    assert.match(visible, /新加坡.*已验证/)
    assert.doesNotMatch(visible, /未切换到|超时/)
    assert.equal(await page.evaluate(() => window.bench.log.filter(a => a === 'select').length), 2)
    console.log('PASS failed switch followed by recovery without stale error')
  })
}

async function checkLifecycle(code) {
  const { react: React, 'react-dom': dom, 'react-dom/client': renderer } = window.lib
  const { bench } = window
  const style = () => document.querySelectorAll('#dsh-gpt-quota-badge-style').length
  const assert = (ok, message) => { if (!ok) throw Error(message) }
  bench.unmount()
  const root = renderer.createRoot(document.querySelector('main'))
  const oldLoader = window.__ModuleLoader__
  const oldSet = window.setInterval
  const oldClear = window.clearInterval
  const timers = new Set()
  const subscribers = new Set()
  const requests = []
  const selected = { current: { provider: 'chatgpt-yulia' } }
  const directory = {
    getSnapshot: () => selected,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
  }
  const load = () => {
    let plugin, cleanup
    const slots = {}
    window.__ModuleLoader__ = { load(p) { plugin = p } }
    const pending = (url, { signal }) => new Promise(resolve => {
      requests.push({ route: url.split('/').pop(), signal, resolve })
    })
    new Function('window', 'fetch', code)(window, pending)
    plugin.factory(() => React).apply({
      effect(fn) { cleanup = fn() },
      get: key => key === 'modelDirectories' ? { directoryFor: () => ({ store: directory }) } : undefined,
      slots: { inject: (_, fn) => fn(), register(meta, component) { slots[meta.name] = component } },
    })
    return { cleanup, panel: slots['settings.section'], badge: slots['conversation.input.right'] }
  }
  try {
    window.setInterval = (...args) => { const handle = oldSet(...args); timers.add(handle); return handle }
    window.clearInterval = handle => { timers.delete(handle); oldClear(handle) }
    const first = load()
    const show = (panel, badge) => dom.flushSync(() => root.render(React.createElement(React.Fragment, null,
      panel && React.createElement(first.panel, { key: 'settings' }),
      badge && React.createElement(first.badge, { key: 'badge', directory }))))
    show(true, true)
    assert(requests.length === 2 && timers.size === 2, 'duplicate initial reads or clocks')
    const status = requests.find(r => r.route === 'status')
    const read = requests.find(r => r.route === 'network')
    show(false, true)
    await Promise.resolve()
    assert(read.signal.aborted && !status.signal.aborted, 'closing panel must keep badge request')
    assert(timers.size === 1 && subscribers.size === 1, 'badge should retain one clock and subscriber')
    show(false, false)
    show(false, true)
    await Promise.resolve()
    assert(!status.signal.aborted && requests.length === 2, 'same-turn resubscription duplicated status')
    show(false, false)
    await Promise.resolve()
    assert(status.signal.aborted && !timers.size && !subscribers.size, 'last subscriber leaked a timer or request')
    for (const job of requests) job.resolve(Response.json({ ok: true }))
    const second = load()
    assert(style() === 1, 'duplicate style during reload')
    first.cleanup()
    assert(style() === 1, 'old cleanup removed replacement stylesheet')
    second.cleanup()
    assert(style() === 0, 'style was retained after final unload')
  } finally {
    dom.flushSync(() => root.unmount())
    window.__ModuleLoader__ = oldLoader
    window.setInterval = oldSet
    window.clearInterval = oldClear
    await bench.mount()
  }
}
