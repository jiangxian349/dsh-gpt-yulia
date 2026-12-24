import { failure } from './rpc.js'

// Request a verifiable envelope only on DSH's tool-free compaction route.
// Never expose partial JSON, progress, or an error banner to the DSH assembler.
const sections = {
  progress: 'User goal, completed work and decisions. Use the conversation language.',
  context: 'Important constraints, preferences and facts to preserve.',
  nextSteps: 'Outstanding work, or explicitly state that nothing remains.',
  references: 'Critical data and references. Empty if none.',
}
export const summarySchema = {
  type: 'object',
  properties: Object.fromEntries(Object.entries(sections).map(([key, description]) => [key, { type: 'string', description }])),
  required: Object.keys(sections),
  additionalProperties: false,
}

function reject(reason) {
  throw failure('INVALID_REQUEST', '压缩已停止，保留原上下文。' + reason)
}

function checkSection(value) {
  const text = value.trim()
  const lines = text.split(/\r?\n/).map(line => line.replace(/^[\s#>*⚠️❌✖-]+/u, ''))
  // Match a standalone HTTP error line, while allowing sentences about that status.
  const banner = /^(?:HTTP(?:\/[\d.]+)?\s+)?(?:401|403|429|50[0234])(?:\s*[:：-]?\s*(?:Unauthorized|Forbidden|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout))?[\s.!。]*$/i
  const errorLine = lines.find((line, i) => banner.test(line) ||
    /^(?:API|Upstream|HTTP|Request)\s+(?:Error|failed)\s*[:：]|^(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|UNAVAILABLE|QUOTA_EXHAUSTED|DEADLINE_EXCEEDED|PERMISSION_DENIED|INTERNAL|UNAUTHENTICATED)\s*[:(]/i.test(line) ||
    (i === 0 && /^(?:Error|failed)\s*[:：]|^(?:Too many requests|Quota exceeded|You have (?:hit|exhausted)|Not signed in|Authentication required|请求失败|服务不可用|额度已耗尽)/i.test(line)))
  if (errorLine) {
    throw failure(/429|quota|rate.limit|exhausted|too many requests|额度/i.test(errorLine) ? 'RATE_LIMIT' : 'INVALID_REQUEST',
      '摘要包含服务错误，已停止压缩并保留原上下文。')
  }
  if (/^(?:我(?:先|来|将|正在)|正在|稍等|请稍候|let me |i(?:'ll| will) |working on it)[^。\n.!?]{0,42}[。.!…]*$/i.test(text)) {
    reject('只收到进度说明。')
  }
  if (/<\/?compacted-summary>/i.test(text)) reject('摘要含有嵌套的历史标记。')
  return text
}

export function validatedSummary(item) {
  if (!item || (item.phase != null && item.phase !== 'final_answer')) reject('未收到最终摘要。')
  const raw = String(item.text || '').trim()
  if (!raw.startsWith('{')) checkSection(raw)
  let data
  try { data = JSON.parse(raw) } catch { reject('摘要格式不完整。') }
  if (!data || Object.keys(data).length !== summarySchema.required.length) reject('摘要字段不完整。')
  const parts = summarySchema.required.map(key => {
    if (typeof data[key] !== 'string') reject('摘要字段缺失。')
    const value = checkSection(data[key])
    if (!value && key !== 'references') reject('摘要缺少进度、约束或下一步。')
    return value
  })
  return parts.filter(Boolean).join('\n\n')
}
