import { failure } from './rpc.js'

// DSH supplies the compaction prompt and owns the checkpoint format. Buffer
// only to keep a failed or incomplete turn out of its durable history.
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
  const text = checkSection(String(item.text ?? ''))
  if (!text) reject('未收到摘要内容。')
  // A truncated JSON object may arrive from older or custom summarizers.
  // Plain text and Markdown are the default DSH format.
  if (/^\{\s*"[^"]+"\s*:/.test(text)) {
    let parsed
    try { parsed = JSON.parse(text) } catch { reject('收到不完整的 JSON 摘要。') }
    for (const value of Object.values(parsed)) if (typeof value === 'string') checkSection(value)
  }
  return text
}
