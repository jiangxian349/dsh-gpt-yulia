import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { contextLimits, historyWindow, modelWindows } from '../context.js'
import { settings } from '../deployment.js'
import { createAdapter, PROVIDER, Runtime } from '../index.js'
import { networkControl } from '../network.js'

const model = 'gpt-test'
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const metadata = { slug: model, context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 }
const hint = { effective: 258400, maximum: 828400, percent: 95 }
const manual = contextWindow => ({ contextWindow, contextWindowMode: 'manual' })

function fixture(t, initial = {}) {
  const dir = mkdtempSync(join(process.cwd(), 'context-test-'))
  const file = join(dir, 'settings.json')
  const modelCache = join(dir, 'models_cache.json')
  writeFileSync(file, JSON.stringify(initial))
  writeFileSync(modelCache, JSON.stringify({ identity: 'private', models: [
    { ...metadata, base_instructions: 'sensitive prompt' },
    { ...metadata, slug: 'gpt-other', context_window: 400000, max_context_window: 400000 },
    { ...metadata, slug: 'not-in-catalog' },
  ] }))
  const reload = () => settings({ DSH_GPT_LOCAL_FILE: file })
  const rt = new Runtime({}, reload(), async () => ({
    file: process.execPath, args: [fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))],
    env: { ...process.env, MOCK_MODE: 'context' }, modelCache,
  }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  const adapter = createAdapter(rt)
  const save = contextWindow => networkControl(rt, { action: 'context', contextWindow })
  const resolve = async (id = model) => (await adapter.prepareCall(PROVIDER, id)).model.context.contextWindow
  const run = async (messages, options = {}) => {
    const blocks = []
    for await (const chunk of adapter.stream({ sessionId: 'context', provider: PROVIDER, model, messages, ...options })) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      if (chunk.type === 'finish') return { ...chunk, blocks }
    }
    assert.fail('no finish')
  }
  return { file, modelCache, rt, reload, save, resolve, run, read: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('cached capacity uses only numeric metadata for exact catalog models, with safe fallbacks', async t => {
  const { modelCache, rt, resolve } = fixture(t)
  assert.equal(await resolve(), 232560)
  assert.equal(await resolve('gpt-other'), 342000)
  assert.deepEqual(rt.windowHints.get(model), hint)
  assert.equal(rt.windowHints.has('not-in-catalog'), false)
  const info = await rt.status(false)
  assert.equal(info.contextSettings.catalogMaximum, 828400)
  assert.doesNotMatch(JSON.stringify(info), /sensitive|private|models_cache|not-in-catalog/)
  for (const text of ['{broken', '{}', '{"models":[null,{"slug":"gpt-test","context_window":"800000"}]}']) {
    writeFileSync(modelCache, text)
    assert.equal((await modelWindows(modelCache, rt.catalog)).size, 0)
  }
  await rt.models(true)
  assert.equal(await resolve(), 115200)
  rt.event({ method: 'account/updated', params: {} })
  assert.equal(rt.windowHints.size, 0)
})

test('manual settings account for the model percentage once, bound input, and respect observed limits', () => {
  assert.deepEqual(contextLimits(manual(512000), undefined, undefined, hint),
    { advertised: 512000, input: 495616, override: 538948 })
  assert.equal(contextLimits(manual(800000), 450000, undefined, hint).advertised, 450000)
  assert.equal(contextLimits(manual(999999), undefined, undefined, hint).override, 872000)
  assert.equal(contextLimits(manual(999999), undefined, undefined, hint).advertised, 828400)
  assert.equal(contextLimits(manual(128000), undefined, 31000, hint).input, 97000)
  assert.equal(contextLimits({ contextWindow: 800000 }, undefined, undefined, hint).advertised, 232560)
  for (const n of [64000, 128000, 256000, 272000, 512000, 732481, 800000, 828400]) {
    const { override, advertised } = contextLimits(manual(n), undefined, undefined, hint)
    assert.equal(Math.floor(override * 95 / 100), n)
    assert.equal(advertised, n)
  }
})

test('the setting survives reload, preserves unrelated settings, and clears both keys on reset', async t => {
  const extras = { proxy: { mode: 'inherit' }, maxThreads: 4, extra: 'kept' }
  const { rt, save, resolve, read, reload } = fixture(t, { ...extras, contextWindow: 88000 })
  assert.equal(await resolve(), 88000)
  assert.equal(rt.contextSettings().mode, 'ceiling')
  const result = await networkControl(rt, { action: 'context', contextWindow: 512000,
    codexBinary: 'ignored', proxy: { mode: 'direct' }, contextWindowMode: 'ignored' })
  assert.equal(result.contextSettings.advertised, 512000)
  assert.deepEqual(read(), { ...extras, ...manual(512000) })
  assert.equal(reload().contextWindowMode, 'manual')
  assert.equal(reload().contextWindow, 512000)
  assert.equal(await resolve('gpt-other'), 380000)
  assert.equal(await resolve(), 512000)
  assert.equal((await save(null)).contextSettings.mode, 'auto')
  assert.equal(await resolve(), 232560)
  assert.deepEqual(read(), extras)
  assert.equal(reload().contextWindow, undefined)
})

test('bad settings and failed writes never change the live configuration or lose a measured value', async t => {
  const { rt, read, resolve, file, save } = fixture(t)
  await resolve()
  rt.windows.set(model, 258400)
  for (const invalid of [undefined, 0, -2, 0.5, 828401, 10000001, Infinity, NaN, '512000', true, {}, []]) {
    await assert.rejects(save(invalid), /上下文窗口/)
  }
  assert.deepEqual(read(), {})
  rt.locks.add('running')
  await assert.rejects(save(512000), /正在生成/)
  rt.locks.clear()
  writeFileSync(file, '{bad')
  await assert.rejects(save(512000), /无法保存/)
  assert.equal(rt.windows.get(model), 258400)
  assert.equal(rt.config.contextWindow, undefined)
  assert.equal(readFileSync(file, 'utf8'), '{bad')
})

test('changing the window recreates the thread on the next request with DSH history and no stale override', async t => {
  const { rt, resolve, save, run } = fixture(t)
  await resolve()
  const server = rt.rpc
  const request = server.request.bind(server)
  const settings = []
  server.request = (method, params, ...rest) => {
    if (method === 'thread/start') settings.push(params.config)
    return request(method, params, ...rest)
  }
  const messages = [user('original question')]
  for (const [target, expected, observed] of [[undefined,232560,258400],[512000,512000,512000],[null,232560,258400]]) {
    if (target !== undefined) await save(target)
    assert.equal(await resolve(), expected)
    const { blocks, replayState, reason } = await run(messages)
    assert.equal(reason.kind, 'stop')
    assert.equal(replayState.response.codexWindow, observed)
    assert.equal(await resolve(), expected)
    assert.equal(rt.rpc, server)
    assert.match(JSON.parse(blocks.find(b => b.type === 'text').text).input[0].text, /original question/)
    messages.push({ role: 'assistant', source: { provider: PROVIDER, model, replayState }, content: blocks }, user('continue'))
  }
  assert.deepEqual(settings, [undefined, { model_context_window: 538948 }, undefined])
  assert.equal(historyWindow(messages, PROVIDER, model, 538948), 512000)
  assert.equal(historyWindow(messages, PROVIDER, model), 258400)
  assert.equal(historyWindow(messages, PROVIDER, model, 123456), undefined)
})

test('manual input budget works on the very first request and still enforces smaller windows', async t => {
  const { resolve, run, save } = fixture(t)
  const messages = [user('汉'.repeat(120000))]
  await resolve()
  await save(64000)
  assert.equal((await run(messages)).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  await save(512000)
  assert.equal((await run(messages)).reason.kind, 'stop')
})

test('window edits cannot break the pending tool result in a live thread', async t => {
  const { rt, resolve, run, save, modelCache } = fixture(t, manual(256000))
  await resolve()
  const messages = [user('tool')]
  const tools = [{ name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = await run(messages, { tools })
  assert.equal(first.reason.kind, 'tool-calls')
  await assert.rejects(save(512000), /工具回传/)
  const thread = [...rt.sessions.values()][0]
  writeFileSync(modelCache, '{}')
  await rt.models(true)
  const call = first.blocks.find(b => b.type === 'tool-call')
  messages.push({ role: 'assistant', content: first.blocks },
    { role: 'tool', source: { callId: call.id }, content: [{ type: 'text', text: 'ok' }] })
  assert.equal((await run(messages, { tools })).reason.kind, 'stop')
  assert.equal([...rt.sessions.values()][0], thread)
  writeFileSync(modelCache, JSON.stringify({ models: [metadata] }))
  await rt.models(true)
  await save(512000)
  assert.equal(await resolve(), 512000)
})
