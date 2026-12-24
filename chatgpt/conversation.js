import { randomUUID } from 'node:crypto'
import { fingerprint, isCompactionCheckpointMessage, operationKey, toolCallIdOf, toolResult, userInput } from './history.js'
import { cancellable, failure, turnFailure } from './rpc.js'
import { summarySchema, validatedSummary } from './summary.js'
import { checkBudget } from './context.js'

export function usageOf(last) {
  const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0
  const prompt = count(last.inputTokens)
  const outputTokens = count(last.outputTokens)
  const cacheReadTokens = Math.min(prompt, count(last.cachedInputTokens))
  const cacheWriteTokens = Math.min(prompt - cacheReadTokens, count(last.cacheWriteInputTokens))
  return {
    inputTokens: prompt - cacheReadTokens - cacheWriteTokens,
    outputTokens, totalTokens: prompt + outputTokens, cacheReadTokens, cacheWriteTokens,
    reasoningTokens: Math.min(outputTokens, count(last.reasoningOutputTokens)),
  }
}

// A Codex turn spans multiple DSH streams. Only the stream which receives a tool
// result may answer its parked JSON-RPC request. Never execute the tool here.
export class Conversation {
  queue = []
  calls = new Map()
  operations = new Map()
  turnId = null
  lastUsed = Date.now()

  constructor(rpc, threadId, signature, names, timeout, onWindow) {
    Object.assign(this, { rpc, threadId, signature, names, timeout, onWindow })
  }

  // Reuse a thread only for a strict extension. A reset, compaction, edit or
  // response from another model requires replay from DSH's current history.
  extension(messages, signature, provider) {
    if (this.closed || this.compacted || signature !== this.signature || messages.length <= this.length) return
    if (fingerprint(messages.slice(0, this.length)) !== this.prefix) return
    const rest = messages.slice(this.length)
    const assistant = rest[0]?.role === 'assistant' ? rest.shift() : undefined
    if (assistant?.source?.provider && assistant.source.provider !== provider) return
    if (rest.some(isCompactionCheckpointMessage)) return
    if (this.calls.size) {
      if (rest.length !== this.calls.size || rest.some(m => m.role !== 'tool' || !this.calls.has(toolCallIdOf(m)))) return
      if (new Set(rest.map(toolCallIdOf)).size === this.calls.size) return rest
    } else if (assistant && rest.length && rest.every(m => m.role === 'user')) {
      const text = assistant.content.filter(b => b.type === 'text').map(b => b.text).join('')
      if (fingerprint(text) === this.answer) return rest
    }
  }

  receive(event) {
    if (this.closed) return false
    const { id, method, params } = event
    if (method === 'thread/compacted' || (method === 'item/completed' && params.item?.type === 'contextCompaction')) {
      this.compacted = true
      return true
    }
    if (id != null && method !== 'item/tool/call') return false
    if (!this.active || (this.turnId && params.turnId && this.turnId !== params.turnId)) return false
    if (method === 'item/tool/call' && (!this.names.has(params.tool) || params.namespace)) {
      this.rpc.send({ id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Unknown DSH tool' }] } })
      return true
    }
    if (method === 'item/tool/call') {
      const key = params.callId || id
      const signature = operationKey(this.names.get(params.tool), params.arguments)
      const existing = this.operations.get(key)
      if (existing) {
        if (existing.signature !== signature) {
          this.close(failure('INVALID_REQUEST', '同一工具调用 ID 的参数发生变化，已停止执行。'))
        } else if (!existing.ids.has(id)) {
          existing.ids.add(id)
          if (existing.result) this.rpc.send({ id, result: existing.result })
        }
        return true
      }
      event.operation = { signature, ids: new Set([id]) }
      this.operations.set(key, event.operation)
    }
    this.queue.push(event)
    this.wake?.()
    return true
  }

  async next(signal, deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw failure('TIMEOUT', '等待 ChatGPT 有效输出超时。')
    if (!this.queue.length && !this.closed) {
      let timer
      try {
        await cancellable(new Promise((resolve, reject) => {
          this.wake = resolve
          timer = setTimeout(() => reject(failure('TIMEOUT', '等待 ChatGPT 输出超时，请检查网络或代理设置。')), remaining)
        }), signal)
      } finally {
        clearTimeout(timer)
        this.wake = null
      }
    }
    if (this.closed) throw this.closed
    signal?.throwIfAborted()
    return this.queue.shift()
  }

  close(error = failure('ABORTED', '会话已结束')) {
    if (this.closed) return
    this.closed = error
    this.wake?.()
    if (!this.rpc.closed) {
      if (this.turnId) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000).catch(() => {})
      this.rpc.unsubscribe(this.threadId)
    }
    this.calls.clear()
    this.operations.clear()
    this.queue.length = 0
  }

  async *step(messages, delta, attachments, effort, signal, { purpose, budget, firstTimeout, replayed, onUsage, onOutput } = {}) {
    const compact = purpose === 'compaction'
    let finalItem
    this.prefix = fingerprint(messages)
    this.length = messages.length
    if (this.calls.size) {
      const replies = []
      for (const msg of delta) {
        const key = toolCallIdOf(msg)
        const result = await cancellable(toolResult(msg, attachments, signal), signal)
        if (this.closed) throw this.closed
        replies.push({ key, result })
      }
      this.occupied = checkBudget(replies.flatMap(r => r.result.contentItems), budget, this.occupied)
      for (const { key, result } of replies) {
        const op = this.calls.get(key)
        op.result = result
        this.replayed?.add(op.signature)
        for (const id of op.ids) this.rpc.send({ id, result })
        this.calls.delete(key)
      }
    } else {
      const input = await cancellable(userInput(delta, attachments, signal), signal)
      if (this.closed) throw this.closed
      signal?.throwIfAborted()
      // Keep the recovery guard across tool handoffs within this Codex turn.
      this.replayed = replayed
      this.occupied = checkBudget(input, budget, this.occupied)
      this.turnTokens = 0
      this.active = true
      const start = this.rpc.request('turn/start', {
        threadId: this.threadId, input, effort, ...(compact ? { outputSchema: summarySchema } : {}),
      })
      const { turn } = await cancellable(start, signal).catch(error => {
        if (signal?.aborted) {
          void start.then(({ turn }) => this.rpc.request('turn/interrupt', {
            threadId: this.threadId, turnId: turn.id,
          }, 5000)).catch(() => {})
        }
        throw error
      })
      if (this.closed) {
        if (!this.rpc.closed) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: turn.id }, 5000).catch(() => {})
        throw this.closed
      }
      this.turnId = turn.id
    }

    let index = 0
    let block
    let text = ''
    let incomplete = false
    let answered = false
    let usage
    const streamed = new Map()
    const completed = new Set()
    function* endBlock() {
      if (!block) return
      yield { type: 'block-end', index: index++, block: { type: block.type, text: block.text } }
      block = null
    }
    function* append(type, itemId, part) {
      if (!part) return
      onOutput?.()
      if (block?.type !== type || block.itemId !== itemId) {
        yield* endBlock()
        block = { type, itemId, text: '' }
        yield { type: 'block-start', index, blockType: type }
      }
      block.text += part
      if (type === 'text') text += part
      yield { type: type + '-delta', index, text: part }
    }

    let deadline = Date.now() + Math.min(this.timeout, firstTimeout ?? this.timeout)
    while (true) {
      const event = await this.next(signal, deadline)
      const { method, params: p } = event
      if (p.turnId && p.turnId !== this.turnId) continue
      if ((p.delta && (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta'))
        || method === 'item/tool/call' || (method === 'item/completed' && p.item?.type === 'agentMessage')) {
        deadline = Date.now() + this.timeout
      }
      if (compact && method.startsWith('item/')) {
        if (method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.phase !== 'commentary') {
          finalItem = p.item
        }
        continue
      }
      if (method === 'item/agentMessage/delta') {
        if (completed.has(p.itemId)) continue
        if (p.delta) streamed.set(p.itemId, (streamed.get(p.itemId) || '') + p.delta)
        yield* append('text', p.itemId, p.delta)
      } else if (method === 'item/reasoning/summaryTextDelta') {
        yield* append('reasoning', p.itemId, p.delta)
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        const { id, phase } = p.item
        if (completed.has(id)) continue
        const prefix = streamed.get(id) || ''
        const full = p.item.text ?? prefix
        if (!full.startsWith(prefix)) throw failure('INVALID_RESPONSE', '流式内容和最终回复不一致，请重试。')
        streamed.delete(id)
        completed.add(id)
        if (['commentary', 'partial_answer'].includes(phase)) incomplete = true
        else if (full.trim()) answered = true
        yield* append('text', id, full.slice(prefix.length))
        yield* endBlock()
      } else if (method === 'thread/tokenUsage/updated') {
        const stats = p.tokenUsage
        const stamp = stats?.total && fingerprint(stats.total)
        if (stats?.last && (!stamp || this.usageStamp !== stamp)) {
          this.usageStamp = stamp
          usage = usageOf(stats.last)
          if (usage.totalTokens) this.occupied = usage.totalTokens
          // Several backend completions can be reported after one DSH tool
          // handoff. Keep billed work separate from the live prompt size.
          this.turnTokens += usage.totalTokens
          onUsage?.(usage, this.turnTokens)
        }
        if (Number.isSafeInteger(stats?.modelContextWindow) && stats.modelContextWindow > 0) this.onWindow(stats.modelContextWindow)
      } else if (method === 'item/tool/call') {
        yield* endBlock()
        const callId = 'call_' + randomUUID()
        const name = this.names.get(p.tool)
        const args = JSON.stringify(p.arguments ?? {})
        if (this.replayed?.has(event.operation.signature)) {
          throw failure('INVALID_REQUEST', '恢复后模型请求重复执行已有结果的工具，已停止。请核对上一条工具结果。')
        }
        this.calls.set(callId, event.operation)
        onOutput?.()
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: args }
        yield { type: 'block-end', index: index++, block: { type: 'tool-call', id: callId, name, arguments: args } }
        // Drain concurrent calls already received. Later ones stay queued until
        // DSH has returned every result from this step.
        if (this.queue[0]?.method === 'item/tool/call') continue
        if (usage) yield { type: 'usage', usage }
        return 'tool-calls'
      } else if (method === 'error' && !p.willRetry) {
        throw turnFailure(p.error)
      } else if (method === 'turn/completed' && p.turn.id === this.turnId) {
        this.active = false
        this.operations.clear()
        this.replayed = undefined
        this.turnId = null
        this.queue.length = 0
        yield* endBlock()
        if (p.turn.status === 'interrupted') throw failure('ABORTED', '请求已取消')
        if (p.turn.status !== 'completed') throw turnFailure(p.turn.error)
        if (compact) {
          if (this.compacted) throw failure('CONTEXT_WINDOW_EXCEEDED', 'Codex 已在摘要过程中压缩输入，DSH 保留原上下文。')
          yield* append('text', finalItem?.id, validatedSummary(finalItem))
          yield* endBlock()
        }
        if (streamed.size || (incomplete && !answered)) throw failure('INVALID_RESPONSE', 'ChatGPT 只返回了进度或部分内容，未收到最终回复。')
        if (!text.trim()) throw failure('INVALID_RESPONSE', 'ChatGPT 没有返回有效内容，请重试。')
        if (usage) yield { type: 'usage', usage }
        this.answer = fingerprint(text)
        return 'stop'
      }
    }
  }
}
