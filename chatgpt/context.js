import { failure } from './rpc.js'

const DEFAULT_WINDOW = 128_000
const valid = n => Number.isSafeInteger(n) && n > 0
export function contextLimits(config, reported, maxTokens) {
  const physical = valid(reported) ? reported : config.contextWindow || DEFAULT_WINDOW
  // DSH basic compaction normally starts at 80% of the advertised capacity.
  // Advertise less than the physical size to leave room for its summarizer.
  const ceiling = valid(config.contextWindow) ? config.contextWindow : Infinity
  const advertised = Math.max(1, Math.min(ceiling, Math.floor(physical * 0.9)))
  const reserve = Math.min(16_384, Math.ceil(physical * 0.08))
  const output = valid(maxTokens) ? Math.max(reserve, Math.min(maxTokens, Math.floor(physical / 4))) : reserve
  return { advertised, input: physical - output }
}

// Approximation only. Count CJK separately from ASCII and never cut bytes out
// of the transcript to make it fit. The service enforces its own hard limit.
export function estimateText(value) {
  let units = 0
  for (let i = 0; i < value.length; i++) units += value.charCodeAt(i) < 128 ? 1 : 4
  return Math.ceil(units / 3.5)
}

export function checkBudget(items, budget, used = 0) {
  const tokens = items.reduce((sum, item) => sum + 4 +
    (item.type === 'image' || item.type === 'inputImage' ? 1536 : estimateText(item.text || '')), used)
  if (tokens > budget) {
    throw failure('CONTEXT_WINDOW_EXCEEDED',
      '预计输入约 ' + tokens + ' tokens，超过可用预算 ' + budget + '。已停止请求，未截断原文。请在 DSH 中压缩历史或选择更大窗口的模型。')
  }
  return tokens
}

// DSH persists this envelope on each assistant message. It is a hint only,
// never a thread handle or an instruction. A fresh server report wins.
export function historyWindow(messages, provider, model) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i]
    if (role !== 'assistant' || source?.provider !== provider || source.model !== model) continue
    const hint = source.replayState?.response?.codexWindow
    if (valid(hint) && hint <= 10_000_000) return hint
  }
}
