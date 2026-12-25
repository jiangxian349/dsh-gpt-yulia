import crypto from 'node:crypto'
import { failure } from './rpc.js'

// These fingerprints are private to a live runtime. Feeding long multilingual
// strings to Node as UTF-16 avoids transcoding them to UTF-8 every turn.
// Keep the compact, one-shot path for short keys and plain ASCII.
const encodingOf = text => text.length > 4096 && /[^\x00-\x7f]/.test(text) ? 'utf16le' : 'utf8'
function hashText(text, encoding = encodingOf(text)) {
  if (encoding === 'utf8' && crypto.hash) return crypto.hash('sha256', text)
  return crypto.createHash('sha256').update(text, encoding).digest('hex')
}

function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

/** Join multi-block system messages with paragraph breaks (matching DSH's own serializer). */
function systemTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  if (blocks.some(b => b?.type !== 'text' || typeof b.text !== 'string')) {
    throw failure('INVALID_REQUEST', 'DSH 的系统指令只能包含文本。')
  }
  return blocks
    .filter(block => block.text.length > 0)
    .map((block) => block.text)
    .join('\n\n')
    .trim()
}

export function extractSessionSystemPrompt(optionsSystem = '', messages = []) {
  const parts = []
  const opt = String(optionsSystem ?? '').trim()
  if (opt) parts.push(opt)
  const list = Array.isArray(messages) ? messages : []
  let leadingCount = 0
  while (leadingCount < list.length && list[leadingCount]?.role === 'system') {
    const body = systemTextOf(list[leadingCount])
    if (body) parts.push(body)
    leadingCount += 1
  }
  return {
    system: parts.join('\n\n'),
    leadingCount,
    restMessages: list.slice(leadingCount),
  }
}

export function toolCallIdOf(message) {
  return message?.toolCallId || message?.source?.callId || ''
}

export function isCompactionCheckpointMessage(message) {
  if (message?.role !== 'user') return false
  if (message.source?.kind) return message.source.kind === 'compact-checkpoint'
  const text = textOf(message)
  return text.includes('<compacted-summary>') && text.includes('</compacted-summary>')
}

const INJECTED_USER_PREFIXES = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  '<system-reminder>',
  '## Referenced sessions',
  '[model changed:',
  'This is an automatically generated checkpoint',
]

export function isInjectedUserMessage(message) {
  // DSH represents both user input and plugin-generated notices as user-role
  // messages. Only fall back to text conventions for untagged legacy history.
  if (message.source?.kind) return message.source.kind !== 'user'
  if (isCompactionCheckpointMessage(message)) return true
  const text = textOf(message).trim()
  if (text === '') {
    // An image-only or file-only message is still the user's request.
    return !hasMediaContent(message)
  }
  return INJECTED_USER_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function hasMediaContent(message) {
  return (message?.content ?? []).some((block) => block?.type === 'image' || block?.type === 'file')
}

export function fingerprint(value) {
  return hashText(JSON.stringify(value))
}

// Validate the whole serialized prefix even when the host mutates an existing
// message in place. Reuse the work for the next checkpoint, keeping only a
// digest, encoding and closing bracket offset between turns.
export function historyStamp(messages, previous) {
  const json = JSON.stringify(messages)
  const end = json.length - 1
  const encoding = encodingOf(json)
  if (!previous) return { digest: hashText(json, encoding), end, encoding }
  if (json[previous.end] !== ',') return
  const hash = crypto.createHash('sha256').update(json.slice(0, previous.end), previous.encoding)
  if (hash.copy().update(']', previous.encoding).digest('hex') !== previous.digest) return
  // The first long or multilingual turn can change the encoding. Validate
  // against the previous stamp before building the new one from scratch.
  const digest = previous.encoding === encoding
    ? hash.update(json.slice(previous.end), encoding).digest('hex')
    : hashText(json, encoding)
  return { digest, end, encoding }
}

function toolAlias(name, used) {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && !used.has(name)) return name
  const cleaned = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  let n = 0
  while (used.has('dsh_' + n + '_' + cleaned)) n++
  return 'dsh_' + n + '_' + cleaned
}

export function toolCatalog(tools) {
  const names = new Map()
  const specs = tools.map(tool => {
    const name = toolAlias(tool.name, names)
    names.set(name, tool.name)
    return {
      type: 'function', name,
      description: String(tool.description || tool.name),
      inputSchema: tool.parameters || { type: 'object', properties: {} },
    }
  })
  return { specs, names }
}

export function imageTarget(image) {
  const bytes = Math.min(image.bytes || 4_000_000, 4_000_000)
  return { width: image.width || 1, height: image.height || 1, maxImageBytes: bytes, imageTargetBytes: bytes }
}

async function readImage(block, attachments, signal) {
  if (block.offloaded || !attachments || !block.attachment) return null
  const target = imageTarget(block.attachment)
  let stored
  try {
    if (attachments.readImageRequest) stored = await attachments.readImageRequest(block.attachment, target, signal)
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'IMAGE_REQUEST_TOO_LARGE' || error?.code === 'IMAGE_TOO_LARGE') {
      throw failure('INVALID_REQUEST', '图片超过请求大小限制，请缩小图片后重试。')
    }
    if (error?.code !== 'ATTACHMENT_PROJECTION_UNSUPPORTED') return null
  }
  if (!stored) {
    try { stored = await attachments.readImage?.(block.attachment, signal) }
    catch { signal?.throwIfAborted(); return null }
  }
  signal?.throwIfAborted()
  const bytes = stored?.data ?? stored?.content ?? stored?.bytes
  const type = stored?.mediaType ?? stored?.ref?.mediaType ?? block.attachment.mediaType ?? 'image/png'
  if (!bytes || !/^image\/(png|jpeg|webp|gif)$/i.test(type)) return null
  if (Buffer.byteLength(bytes) > target.maxImageBytes) {
    throw failure('INVALID_REQUEST', '图片超过请求大小限制，请缩小图片后重试。')
  }
  return 'data:' + type + ';base64,' + Buffer.from(bytes).toString('base64')
}

async function visibleContent(message, attachments, signal) {
  const parts = []
  for (const block of message.content ?? []) {
    signal?.throwIfAborted()
    if (block.type === 'text') {
      if (block.text) parts.push({ type: 'input_text', text: block.text })
    } else if (block.type === 'image') {
      const url = await readImage(block, attachments, signal)
      parts.push(url ? { type: 'input_image', image_url: url } : { type: 'input_text', text: '[image unavailable]' })
    } else if (block.type === 'file') {
      // LlmRuntime normally projects files before adapter dispatch.
      let path
      try { path = await attachments?.fileHostPath?.(block.attachment) } catch { /* filename only */ }
      parts.push({ type: 'input_text', text: '[DSH file] ' + (path || block.attachment?.name || '(unavailable)') })
    } else {
      throw failure('INVALID_REQUEST', '无法传递 DSH 消息中的内容类型：' + block.type)
    }
  }
  return parts
}

export async function toolResult(message, attachments, signal) {
  const parts = await visibleContent(message, attachments, signal)
  const contentItems = parts.map(part => part.type === 'input_image'
    ? { type: 'inputImage', imageUrl: part.image_url }
    : { type: 'inputText', text: part.text })
  return { success: !message.isError, contentItems }
}

// TurnStart accepts user input only. Inject prior messages as typed Responses
// items, never as labels in a prompt. Do not infer authority from text, tags,
// attachment names, tool results or the source.kind of a user message.
export async function turnInput(messages, names, attachments, signal) {
  const items = []
  const input = []
  const aliases = new Map(Array.from(names, ([wire, local]) => [local, wire]))
  const usedNames = new Set(names.keys())
  const pending = new Set()
  const seen = new Set()
  for (let i = 0; i < messages.length; i++) {
    signal?.throwIfAborted()
    const msg = messages[i]
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = systemTextOf(msg)
      if (text) items.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
    } else if (msg.role === 'assistant') {
      let content = []
      const flush = () => {
        if (content.length) items.push({ type: 'message', role: 'assistant', content })
        content = []
      }
      for (const block of msg.content) {
        if (block.type === 'reasoning') continue
        if (block.type === 'text') {
          if (block.text) content.push({ type: 'output_text', text: block.text })
          continue
        }
        if (block.type !== 'tool-call') throw failure('INVALID_REQUEST', '不支持的 DSH 助手消息内容：' + block.type)
        flush()
        if (!block.id || !block.name || seen.has(block.id)) {
          throw failure('INVALID_REQUEST', '历史工具调用缺少名称或 ID，或 ID 重复。')
        }
        seen.add(block.id)
        pending.add(block.id)
        // A removed plugin may still have results in the DSH transcript.
        // Retain the name without adding a callable tool to the active list.
        if (!aliases.has(block.name)) {
          const name = toolAlias(block.name, usedNames)
          aliases.set(block.name, name)
          usedNames.add(name)
        }
        items.push({ type: 'function_call', call_id: block.id, name: aliases.get(block.name),
          arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}) })
      }
      flush()
    } else if (msg.role === 'tool') {
      const id = toolCallIdOf(msg)
      if (!pending.delete(id)) throw failure('INVALID_REQUEST', 'DSH 历史包含重复或无法匹配的工具结果。')
      const parts = await visibleContent(msg, attachments, signal)
      // Historical function outputs have no separate success flag.
      if (msg.isError) parts.unshift({ type: 'input_text', text: '[DSH tool error]' })
      items.push({ type: 'function_call_output', call_id: id, output: parts.length ? parts : '' })
    } else if (msg.role === 'user') {
      const content = await visibleContent(msg, attachments, signal)
      if (i === messages.length - 1) {
        for (const part of content) input.push(part.type === 'input_image'
          ? { type: 'image', url: part.image_url }
          : { type: 'text', text: part.text, text_elements: [] })
      } else if (content.length) {
        items.push({ type: 'message', role: 'user', content })
      }
    } else {
      throw failure('INVALID_REQUEST', '无法传递 DSH 消息角色：' + msg.role)
    }
  }
  if (pending.size) throw failure('INVALID_REQUEST', '历史工具调用缺少结果，已停止重放。')
  if (!input.length && !items.length) throw failure('INVALID_REQUEST', '没有可发送的消息或图片。')
  return { items, input }
}

// Last tool batch only. A later real user request starts a fresh operation.
export function trailingBatch(messages) {
  const results = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'tool') results.push(toolCallIdOf(msg))
    if (msg.role === 'user' && !isInjectedUserMessage(msg)) break
    if (msg.role === 'assistant') {
      const calls = msg.content.filter(b => b.type === 'tool-call')
      if (calls.length) return { calls, results }
      // A progress update after a tool result does not begin a new operation.
    }
  }
  return { calls: [], results }
}

// Rebuilding the thread can happen more than once during a multi-step task.
// Keep every matched result since the last real user message, not just the
// last batch. A new explicit instruction starts a new task.
export function completedOperations(messages) {
  const results = new Set()
  const completed = new Set()
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'user' && !isInjectedUserMessage(msg)) break
    if (msg.role === 'tool' && !msg.isError) results.add(toolCallIdOf(msg))
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call' && block.id && results.delete(block.id)) {
          completed.add(operationKey(block.name, block.arguments))
        }
      }
    }
  }
  return completed
}

export function operationKey(name, args) {
  let input = args
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { /* preserve opaque arguments */ }
  }
  return fingerprint([name, JSON.stringify(input ?? {}, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)])
}
