import { readFile } from 'node:fs/promises'
import { failure } from './rpc.js'

const DEFAULT_WINDOW = 128_000
export const MAX_WINDOW = 10_000_000
const valid = n => Number.isSafeInteger(n) && n > 0
export const validWindow = n => valid(n) && n <= MAX_WINDOW
export const usableWindow = (n, hint) => validWindow(n) && n <= (hint?.maximum ?? MAX_WINDOW) ? n : undefined

// model/list does not always include window sizes. Use only numeric hints
// for the exact slugs in this child process's current catalog. The cache
// can also contain account metadata and model instructions. Never expose it.
export async function modelWindows(file, catalog) {
  const hints = new Map()
  if (!file) return hints
  try {
    const cache = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (!Array.isArray(cache?.models)) return hints
    for (const m of cache.models) {
      if (!catalog.has(m?.slug) || !validWindow(m.context_window)) continue
      const value = m.effective_context_window_percent
      const percent = valid(value) && value <= 100 ? value : 100
      const effective = Math.floor(m.context_window * percent / 100)
      const maximum = validWindow(m.max_context_window) && m.max_context_window >= m.context_window
        ? Math.floor(m.max_context_window * percent / 100) : undefined
      if (effective) hints.set(m.slug, { effective, maximum, percent })
    }
  } catch { /* The cache is optional and may be getting replaced by Codex. */ }
  return hints
}

export function contextLimits(config, reported, maxTokens, hint) {
  const manual = config.contextWindowMode === 'manual' && validWindow(config.contextWindow)
  const requested = manual ? Math.min(config.contextWindow, hint?.maximum ?? MAX_WINDOW) : undefined
  // A manual value is the usable DSH window. Codex applies its own model
  // percentage to the raw thread setting. Account for it exactly once.
  const override = manual ? Math.ceil(requested * 100 / (hint?.percent ?? 100)) : undefined
  // A previous thread can predate a reduction in the model's capacity.
  // An impossible reading must not expand either the UI or the input budget.
  const measured = usableWindow(reported, hint)
  const physical = manual ? Math.min(requested, measured ?? requested)
    : measured ?? hint?.effective ?? DEFAULT_WINDOW
  // Preserve the old ceiling-only setting for existing installations.
  const ceiling = valid(config.contextWindow) ? config.contextWindow : Infinity
  const advertised = manual ? physical : Math.max(1, Math.min(ceiling, Math.floor(physical * 0.9)))
  const reserve = Math.min(16_384, Math.ceil(physical * 0.08))
  const output = valid(maxTokens) ? Math.max(reserve, Math.min(maxTokens, Math.floor(physical / 4))) : reserve
  return { advertised, input: physical - output, ...(manual ? { override } : {}) }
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
export function historyWindow(messages, provider, model, override) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i]
    if (role !== 'assistant' || source?.provider !== provider || source.model !== model) continue
    const response = source.replayState?.response
    if (response?.codexWindowOverride !== override) continue
    if (validWindow(response?.codexWindow)) return response.codexWindow
  }
}
