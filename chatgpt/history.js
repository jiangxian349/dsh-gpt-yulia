import { createHash } from 'node:crypto'
import { failure } from './rpc.js'


const hashText = text => createHash('sha256').update(text).digest('hex')

function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

/** Join multi-block system messages with paragraph breaks (matching DSH's own serializer). */
function systemTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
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

/**
 * Identify DSH's superseding context snapshots (blocks whose own contract states
 * that each new copy completely replaces earlier copies of the same category).
 */
export function classifySnapshotMessage(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('<system-reminder>')) {
    if (
      trimmed.includes('The following information describes your current session.') &&
      trimmed.includes('It replaces earlier versions of this context')
    ) {
      return 'session-context'
    }
    if (
      trimmed.includes('The available skill catalog changed.') &&
      trimmed.includes('replaces every earlier')
    ) {
      return 'skill-catalog'
    }
  }
  if (trimmed.startsWith('Current runtime context.')) {
    return 'runtime-context'
  }
  return null
}

/**
 * Compact a full conversation transcript before cold replay:
 * - Drops superseded earlier copies of `session-context`, `skill-catalog`, and `runtime-context`
 *   so only the newest copy of each rides along (reclaiming huge replay budget in long chats).
 * - Drops consecutive exact-duplicate injected user messages.
 * Returns both the compacted message list and the latest snapshot digests for seeding the new session.
 */
export function compactTranscriptMessages(
  messages,
  { getText, isInjected, isTimestamp, hasMedia, hashFn },
) {
  const list = Array.isArray(messages) ? messages : []
  const lastCatIdx = new Map()
  const meta = list.map((msg, idx) => {
    if (msg?.role !== 'user') return { msg, skip: false, injected: false, category: null, text: '' }
    if (isTimestamp?.(msg)) return { msg, skip: true, injected: true, category: null, text: '' }
    const media = Boolean(hasMedia?.(msg))
    if (media || !isInjected?.(msg)) return { msg, skip: false, injected: false, category: null, text: '' }
    const text = String(getText(msg) ?? '').trim()
    const category = classifySnapshotMessage(text)
    if (category) lastCatIdx.set(category, idx)
    return { msg, skip: false, injected: true, category, text }
  })

  const kept = []
  const latestSnapshots = new Map()
  let lastInjectedKey = ''
  let dropped = 0

  for (let i = 0; i < meta.length; i += 1) {
    const item = meta[i]
    if (item.skip) {
      dropped += 1
      continue
    }
    if (!item.injected) {
      lastInjectedKey = ''
      kept.push(item.msg)
      continue
    }
    if (item.category) {
      if (lastCatIdx.get(item.category) !== i) {
        dropped += 1
        continue
      }
      const digest = hashFn(item.text)
      latestSnapshots.set(item.category, digest)
      lastInjectedKey = digest
      kept.push(item.msg)
      continue
    }
    if (item.text) {
      const key = hashFn(item.text)
      if (key === lastInjectedKey) {
        dropped += 1
        continue
      }
      lastInjectedKey = key
    }
    kept.push(item.msg)
  }

  return { kept, dropped, latestSnapshots }
}

export function fingerprint(value) {
  return hashText(JSON.stringify(value))
}

export function toolCatalog(tools) {
  const names = new Map()
  let serial = 0
  const specs = tools.map(tool => {
    let name = tool.name
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || names.has(name)) {
      const cleaned = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
      do { name = 'dsh_' + serial++ + '_' + cleaned } while (names.has(name))
    }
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

function toolText(text) {
  return String(text ?? '').replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]{200,}/gi, '[inline image data omitted]')
}

export async function toolResult(message, attachments, signal) {
  const contentItems = []
  for (const block of message.content ?? []) {
    if (block.type === 'text') contentItems.push({ type: 'inputText', text: toolText(block.text) })
    if (block.type === 'image') {
      const imageUrl = await readImage(block, attachments, signal)
      contentItems.push(imageUrl ? { type: 'inputImage', imageUrl } : { type: 'inputText', text: '[image unavailable]' })
    }
  }
  if (!contentItems.length) contentItems.push({ type: 'inputText', text: '(empty tool result)' })
  return { success: !message.isError, contentItems }
}

export async function userInput(messages, attachments, signal) {
  const { kept } = compactTranscriptMessages(messages, {
    getText: textOf, isInjected: isInjectedUserMessage, hasMedia: hasMediaContent, hashFn: hashText,
  })
  const request = kept.findLast(m => m.role === 'user' && !isInjectedUserMessage(m) && !isCompactionCheckpointMessage(m))
  const lines = []
  const input = []
  const flush = () => {
    if (lines.length) input.push({ type: 'text', text: lines.splice(0).join('\n\n'), text_elements: [] })
  }
  for (const msg of kept) {
    let role = msg.role
    if (msg.role === 'tool') role = 'tool result ' + toolCallIdOf(msg) + (msg.isError ? ' failed' : ' succeeded')
    if (msg === request) role = 'latest user request'
    else if (msg.role === 'user' && isInjectedUserMessage(msg)) role = 'context'
    let label = kept.length === 1 && msg === request ? '' : '[' + role + ']\n'
    const parts = []
    const appendText = beforeImage => {
      if (parts.length || (beforeImage && label)) lines.push(label + parts.splice(0).join('\n'))
      label = ''
    }
    for (const block of msg.content ?? []) {
      if (block.type === 'text') parts.push(msg.role === 'tool' ? toolText(block.text) : block.text)
      if (block.type === 'tool-call') {
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
        parts.push('[tool-call ' + block.name + ' ' + block.id + '] ' + args)
      }
      if (block.type === 'image') {
        // Keep interleaved text and pictures in the order DSH supplied them.
        // Label historical image-only messages, but never add a fake user turn.
        appendText(true)
        flush()
        const url = await readImage(block, attachments, signal)
        input.push(url ? { type: 'image', url } : { type: 'text', text: '[image unavailable]', text_elements: [] })
      }
      if (block.type === 'file') {
        let path
        try { path = await attachments?.fileHostPath?.(block.attachment) } catch { /* filename only */ }
        parts.push('[DSH file] ' + (path || block.attachment?.name || '(unavailable)'))
      }
    }
    if (msg.role === 'tool' && label && !parts.length) parts.push('(no text)')
    appendText(false)
  }
  if (trailingBatch(kept).results.length) lines.push('Continue from the recorded tool results. Do not repeat completed actions.')
  flush()
  if (!input.length) throw new Error('没有可发送的消息或图片。')
  return input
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
    if (msg.role === 'tool') results.add(toolCallIdOf(msg))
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
