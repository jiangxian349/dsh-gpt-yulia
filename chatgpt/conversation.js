import { randomUUID } from 'node:crypto'
import { fingerprint, historyStamp, isCompactionCheckpointMessage, operationKey, toolCallIdOf, toolResult, turnInput } from './history.js'
import { cancellable, failure, turnFailure } from './rpc.js'
import { validatedSummary } from './summary.js'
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
// Only queue frames consumed by step(). Turn admission and tool waits can both
// pause the consumer while the transport continues to deliver notifications.
function isTurnFrame(method, params) {
  switch (method) {
    case 'item/agentMessage/delta':
    case 'item/reasoning/summaryTextDelta':
    case 'thread/tokenUsage/updated':
    case 'item/tool/call':
    case 'thread/compacted':
    case 'turn/completed':
      return true
    case 'item/started': return params.item?.type === 'contextCompaction'
    case 'item/completed': return params.item?.type === 'contextCompaction' || params.item?.type === 'agentMessage'
    case 'error': return !params.willRetry
    default: return false
  }
}

export class Conversation {
  queue = []
  head = 0
  calls = new Map()
  operations = new Map()
  pendingRpc = new Map()
  turnId = null
  lastUsed = Date.now()

  constructor(rpc, threadId, signature, names, timeout, onWindow) {
    Object.assign(this, { rpc, threadId, signature, names, timeout, onWindow })
  }

  // Reuse a thread only for a strict extension. A reset, compaction, edit or
  // response from another model requires replay from DSH's current history.
  extension(messages, signature, provider) {
    if (this.closed || this.compacted || signature !== this.signature || messages.length <= this.length) return
    const assistant = messages[this.length]
    if (assistant?.role !== 'assistant') return
    if (assistant?.source?.provider && assistant.source.provider !== provider) return
    if (assistant.source?.model && assistant.source.model !== this.windowConfig?.model) return
    const rest = messages.slice(this.length + 1)
    if (rest.some(isCompactionCheckpointMessage)) return
    // The DSH reply may have been edited while a tool was running. Reuse
    // only when its visible text and ordered call IDs are still ours.
    let text = ''
    const ids = []
    for (const block of assistant.content) {
      if (block.type === 'text') text += block.text
      else if (block.type === 'tool-call') ids.push(block.id)
      else if (block.type !== 'reasoning') return
    }
    if (fingerprint([text, ids]) !== this.answer) return
    if (this.calls.size) {
      if (rest.length !== this.calls.size || rest.some(m => m.role !== 'tool' || !this.calls.has(toolCallIdOf(m)))) return
      if (new Set(rest.map(toolCallIdOf)).size !== this.calls.size) return
    } else if (!rest.length || !rest.every(m => ['user', 'system', 'developer'].includes(m.role))) return
    const stamp = historyStamp(messages, this.prefix)
    if (stamp) return { delta: rest, stamp }
  }

  receive(event) {
    if (this.closed) return false
    const { id, method, params } = event
    if (id != null && method !== 'item/tool/call') return false
    if (!isTurnFrame(method, params)) return true
    // stdout may deliver start, tool and compaction frames in one read.
    // Bind the turn before any frame can change state or reserve a call ID.
    if (this.starting) {
      this.starting.push(event)
      return true
    }
    if (this.turnId && params.turnId && this.turnId !== params.turnId) {
      if (id != null) this.rpc.send({ id, result: { success: false, contentItems: [] } })
      return true
    }
    if (method === 'thread/compacted' ||
        ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'contextCompaction')) {
      this.compacted = true
      // DSH must decide what to compact. Do not publish a response (or
      // dispatch a tool) against a silently substituted transcript.
      if (this.active) this.close(failure('CONTEXT_WINDOW_EXCEEDED', 'Codex 发生内部压缩，已停止本轮，交由 DSH 处理原始上下文。'))
      return true
    }
    if (!this.active) return false
    // A notification cannot be answered. Neither it nor an ambiguous RPC
    // request may be converted to a side-effecting DSH tool call.
    if (method === 'item/tool/call' && (
      !(Number.isSafeInteger(id) || (typeof id === 'string' && id.length)) ||
      !params.turnId || typeof params.callId !== 'string' || !params.callId ||
      (this.pendingRpc.has(id) && this.pendingRpc.get(id) !== params.callId)
    )) {
      this.close(failure('INVALID_RESPONSE', 'Codex 工具调用的会话或请求 ID 缺失或冲突，已停止执行。'))
      return true
    }
    if (method === 'item/tool/call' && this.compacting) {
      // Keep the host's definitions for prefix reuse, never dispatch a tool
      // during DSH summarization, even if a model ignores the directive.
      this.rpc.send({ id, result: { success: false, contentItems: [] } })
      this.close(failure('INVALID_RESPONSE', '摘要期间收到工具调用，已停止压缩，未执行工具。'))
      return true
    }
    if (method === 'item/tool/call' && (!this.names.has(params.tool) || params.namespace)) {
      this.rpc.send({ id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Unknown DSH tool' }] } })
      return true
    }
    if (method === 'item/tool/call') {
      const key = params.callId
      const signature = operationKey(this.names.get(params.tool), params.arguments)
      const existing = this.operations.get(key)
      if (existing && existing.signature !== signature) {
        this.close(failure('INVALID_REQUEST', '同一工具调用 ID 的参数发生变化，已停止执行。'))
        return true
      }
      if (existing?.result) {
        this.rpc.send({ id, result: existing.result })
        return true
      }
      this.pendingRpc.set(id, key)
      if (existing) {
        existing.ids.add(id)
        return true
      }
      event.operation = { signature, ids: new Set([id]) }
      this.operations.set(key, event.operation)
    }
    this.queue.push({ event, receivedAt: Date.now() })
    this.wake?.()
    return true
  }

  async next(signal, deadline) {
    // A slow consumer can suspend this generator at any yield. Judge
    // buffered frames by arrival time, not by when DSH reads them.
    if (!this.queue.length && !this.closed) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw failure('TIMEOUT', '等待 ChatGPT 有效输出超时。')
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
    // A blocked consumer can have thousands of ready deltas. Release each
    // frame immediately and compact at most half a backing array at a time.
    const frame = this.queue[this.head]
    this.queue[this.head++] = undefined
    if (this.head === this.queue.length) this.resetQueue()
    else if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
    if (frame.receivedAt > deadline) throw failure('TIMEOUT', '等待 ChatGPT 有效输出超时。')
    return frame
  }

  resetQueue() {
    this.queue.length = 0
    this.head = 0
  }

  close(error = failure('ABORTED', '会话已结束')) {
    if (this.closed) return
    this.closed = error
    this.starting = null
    this.wake?.()
    if (!this.rpc.closed) {
      if (this.turnId) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000).catch(() => {})
      this.rpc.unsubscribe(this.threadId)
    }
    this.calls.clear()
    this.operations.clear()
    this.pendingRpc.clear()
    this.resetQueue()
  }

  async *step(messages, delta, attachments, effort, signal, { purpose, budget, firstTimeout, replayed, onUsage, onOutput, hostTokens, stamp } = {}) {
    const compact = purpose === 'compaction'
    this.compacting = compact
    this.prefix = stamp ?? historyStamp(messages)
    this.length = messages.length
    if (this.calls.size) {
      const replies = []
      for (const msg of delta) {
        const key = toolCallIdOf(msg)
        const result = await cancellable(toolResult(msg, attachments, signal), signal)
        if (this.closed) throw this.closed
        replies.push({ key, result })
      }
      this.occupied = checkBudget(replies.flatMap(r => r.result.contentItems), budget, this.occupied, hostTokens)
      for (const { key, result } of replies) {
        const op = this.calls.get(key)
        op.result = result
        if (result.success) this.replayed?.add(op.signature)
        for (const id of op.ids) {
          this.pendingRpc.delete(id)
          this.rpc.send({ id, result })
        }
        this.calls.delete(key)
      }
    } else {
      const { items, input } = await cancellable(turnInput(delta, this.names, attachments, signal), signal)
      if (this.closed) throw this.closed
      signal?.throwIfAborted()
      // Keep the recovery guard across tool handoffs within this Codex turn.
      this.replayed = replayed
      this.occupied = checkBudget([...items, ...input], budget, this.occupied, hostTokens)
      if (items.length) {
        try {
          await cancellable(this.rpc.request('thread/inject_items', { threadId: this.threadId, items }), signal)
        } catch (error) {
          if (error.code === 'METHOD_NOT_FOUND' || /method not found|unknown method|unsupported method|-32601/i.test(error.message)) {
            throw failure('INVALID_REQUEST', '当前 Codex 不支持按角色恢复 DSH 历史，请更新 Codex。')
          }
          throw error
        }
        if (this.closed) throw this.closed
        signal?.throwIfAborted()
      }
      this.turnTokens = 0
      this.starting = []
      this.active = true
      const start = this.rpc.request('turn/start', {
        threadId: this.threadId, input, effort,
      })
      const started = await cancellable(start, signal).catch(error => {
        if (signal?.aborted) {
          void start.then(({ turn }) => this.rpc.request('turn/interrupt', {
            threadId: this.threadId, turnId: turn.id,
          }, 5000)).catch(() => {})
        }
        throw error
      })
      const turnId = started?.turn?.id
      if (typeof turnId !== 'string' || !turnId) throw failure('INVALID_RESPONSE', 'Codex 未返回本轮会话 ID。')
      if (this.closed) {
        if (!this.rpc.closed) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }, 5000).catch(() => {})
        throw this.closed
      }
      this.turnId = turnId
      const early = this.starting
      this.starting = null
      for (const event of early) {
        this.receive(event)
        if (this.closed) throw this.closed
      }
    }

    let index = 0
    let block
    let text = ''
    let incomplete = false
    let usage
    const streamed = new Map()
    const completed = new Map()
    // DSH may pause after any chunk. A cancellation, logout or internal
    // compaction during that pause must stop even a half-written tool call.
    const session = this
    function* publish(chunk) {
      yield chunk
      if (session.closed) throw session.closed
      signal?.throwIfAborted()
    }
    function* endBlock() {
      if (!block) return
      yield* publish({ type: 'block-end', index: index++, block: { type: block.type, text: block.text } })
      block = null
    }
    function* append(type, itemId, part) {
      if (!part) return
      onOutput?.()
      if (block?.type !== type || block.itemId !== itemId) {
        yield* endBlock()
        block = { type, itemId, text: '' }
        yield* publish({ type: 'block-start', index, blockType: type })
      }
      block.text += part
      if (type === 'text') text += part
      yield* publish({ type: type + '-delta', index, text: part })
    }

    const resumedAt = Date.now()
    let deadline = resumedAt + Math.min(this.timeout, firstTimeout ?? this.timeout)
    while (true) {
      const { event, receivedAt } = await this.next(signal, deadline)
      const { method, params: p } = event
      if (p.turnId && p.turnId !== this.turnId) continue
      if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
        const reasoning = method === 'item/reasoning/summaryTextDelta'
        if (!p.delta || completed.has(p.itemId)) continue
        if (typeof p.delta !== 'string') throw failure('INVALID_RESPONSE', 'Codex 返回了无效的文本增量。')
        deadline = Math.max(resumedAt, receivedAt) + this.timeout
        if (!reasoning) streamed.set(p.itemId, (streamed.get(p.itemId) || '') + p.delta)
        if (!compact) yield* append(reasoning ? 'reasoning' : 'text', p.itemId, p.delta)
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        const { id, phase } = p.item
        if (typeof id !== 'string' || !id) throw failure('INVALID_RESPONSE', 'Codex 消息缺少 ID。')
        const previous = completed.get(id)
        if (previous) {
          if (previous.phase !== phase || previous.text !== p.item.text) {
            throw failure('INVALID_RESPONSE', '同一消息 ID 收到了不一致的回复，已停止本轮。')
          }
          continue
        }
        const prefix = streamed.get(id) || ''
        const full = p.item.text ?? (compact ? undefined : prefix)
        if (typeof full !== 'string' || !full.startsWith(prefix)) {
          throw failure('INVALID_RESPONSE', compact ? '压缩流与最终摘要不一致，已保留原历史。' : '流式内容和最终回复不一致，请重试。')
        }
        streamed.delete(id)
        completed.set(id, p.item)
        if (full) deadline = Math.max(resumedAt, receivedAt) + this.timeout
        if (compact) continue
        if (['commentary', 'partial_answer'].includes(phase)) incomplete = true
        else if (full.trim()) incomplete = false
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
        yield* publish({ type: 'block-start', index, blockType: 'tool-call' })
        yield* publish({ type: 'tool-call-delta', index, id: callId, name, argumentsDelta: args })
        yield* publish({ type: 'block-end', index: index++, block: { type: 'tool-call', id: callId, name, arguments: args } })
        // Drain concurrent calls already received. Later ones stay queued until
        // DSH has returned every result from this step.
        if (this.queue[this.head]?.event.method === 'item/tool/call') continue
        this.answer = fingerprint([text, [...this.calls.keys()]])
        if (usage) yield* publish({ type: 'usage', usage })
        return 'tool-calls'
      } else if (method === 'error' && !p.willRetry) {
        throw turnFailure(p.error)
      } else if (method === 'turn/completed' && p.turn.id === this.turnId) {
        this.active = false
        this.operations.clear()
        this.pendingRpc.clear()
        this.replayed = undefined
        this.turnId = null
        this.resetQueue()
        yield* endBlock()
        if (p.turn.status === 'interrupted') throw failure('ABORTED', '请求已取消')
        if (p.turn.status !== 'completed') throw turnFailure(p.turn.error)
        if (compact) {
          if (streamed.size) throw failure('INVALID_RESPONSE', '摘要流未完整结束，已保留原历史。')
          yield* append('text', 'summary', validatedSummary(completed.values()))
          yield* endBlock()
        }
        if (streamed.size || incomplete) throw failure('INVALID_RESPONSE', 'ChatGPT 只返回了进度或部分内容，未收到最终回复。')
        if (!text.trim()) throw failure('INVALID_RESPONSE', 'ChatGPT 没有返回有效内容，请重试。')
        if (usage) yield* publish({ type: 'usage', usage })
        this.answer = fingerprint([text, []])
        return 'stop'
      }
    }
  }
}
