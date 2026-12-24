import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

const rejectedLogin = /\b(?:401|unauthorized|unauthenticated)\b|not logged in|not authenticated|(?:invalid|expired) (?:access )?token|token (?:has )?expired/i

export function turnFailure(error) {
  const info = error?.codexErrorInfo ?? error?.data?.codexErrorInfo
  const kind = typeof info === 'string' ? info : Object.keys(info || {})[0]
  const status = info?.[kind]?.httpStatusCode ?? error?.httpStatusCode ?? error?.data?.httpStatusCode
  const message = error?.message || 'Codex 请求失败'
  if (kind === 'contextWindowExceeded') return failure('CONTEXT_WINDOW_EXCEEDED', message)
  if (status === 429 || ['rateLimitExceeded', 'usageLimitExceeded', 'sessionBudgetExceeded',
    'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded',
    'gatewaySpendLimitExceeded'].includes(kind)) return failure('RATE_LIMIT', message)
  if (status === 401 || kind === 'unauthorized' || (status === 403 && rejectedLogin.test(message))) {
    return failure('INVALID_CREDENTIAL', message)
  }
  if (error?.code === -32601) return failure('METHOD_NOT_FOUND', message)
  if (kind === 'modelNotFound') return failure('UNKNOWN_MODEL', message)
  if ((status >= 400 && status < 500 && status !== 408) ||
    ['invalidRequest', 'badRequest', 'cyberPolicy', 'bioPolicy', 'inferenceHookDenied', 'misalignmentPolicyViolation',
      'tooManyDenials', 'responseTooManyFailedAttempts', 'sandboxError'].includes(kind)) {
    return failure('INVALID_REQUEST', message)
  }
  if (status === 408) return failure('TIMEOUT', message)
  if ([502, 503, 504].includes(status)) return failure('TRANSPORT', message)
  return new Error(message)
}

export function describe(error) {
  if (error?.code === 'ENOENT') return { code: 'TRANSPORT', message: '未找到 Codex。请检查 DSH_GPT_CODEX_BIN。' }
  if (error?.name === 'AbortError' || error?.code === 'ABORTED') return { code: 'ABORTED', message: '请求已取消' }
  const message = String(error?.message || 'Codex 请求失败')
    .replace(/((?:https?|socks5h?):\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/(Bearer\s+|sk-)[^\s"]+/gi, '$1***').slice(0, 600)
  let code = 'SERVER'
  if (/context window|context.length|contextWindowExceeded/i.test(message)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (/\b429\b|too many requests|(?:rate.?limit|usage.?limit|quota).{0,24}(?:exceeded|exhausted|reached)|rate.limited/i.test(message)) code = 'RATE_LIMIT'
  // Only an actual rejection should tear down authenticated sessions. A
  // login endpoint can time out, and a local port can contain "401".
  else if (rejectedLogin.test(message)) code = 'INVALID_CREDENTIAL'
  else if (/\b(?:403|forbidden)\b/i.test(message)) code = 'INVALID_REQUEST'
  else if (/timed out|timeout/i.test(message)) code = 'TIMEOUT'
  else if (/network|connection|disconnect|socket|stream closed|fetch failed|error sending request|EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|thread not found|unknown thread|\b50[234]\b/i.test(message)) code = 'TRANSPORT'
  else if (/(?:login|authentication) (?:is )?(?:failed|required|expired)|codex login/i.test(message)) code = 'INVALID_CREDENTIAL'
  else if (/rate.limit|usage.limit|quota/i.test(message)) code = 'RATE_LIMIT'
  else if (/model.*(?:unknown|not found|not supported)/i.test(message)) code = 'UNKNOWN_MODEL'
  else if (/invalid param|invalid request/i.test(message)) code = 'INVALID_REQUEST'
  if (['TRANSPORT','TIMEOUT','INVALID_CREDENTIAL','INVALID_REQUEST','INVALID_RESPONSE','UNKNOWN_MODEL','RATE_LIMIT','CONTEXT_WINDOW_EXCEEDED'].includes(error?.code)) code = error.code
  return { code, message }
}

// Race a shared operation without cancelling other sessions using the same connection.
export function cancellable(task, signal) {
  if (!signal) return task
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('ABORTED', '请求已取消'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class AppServer {
  pending = new Map()
  lateReplies = new Map()
  nextId = 1
  closed = false

  constructor({ file, args, env, cleanup }, onEvent, onClose) {
    this.onEvent = onEvent
    this.onClose = onClose
    let child
    try {
      child = this.child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) {
      cleanup?.()
      throw error
    }
    if (cleanup) {
      this.disposed = new Promise(resolve => child.once('close', () => {
        cleanup()
        resolve()
      }))
    }
    child.on('error', e => this.close(e))
    child.stdin.on('error', e => this.close(e))
    child.on('exit', () => this.close())
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('error', e => this.close(e))
    lines.on('close', () => this.close())
    lines.on('line', line => {
      if (this.closed || !line.trim()) return
      try {
        this.receive(JSON.parse(line))
      } catch (error) {
        this.close(error instanceof SyntaxError ? failure('TRANSPORT', 'Codex 返回了无效的 JSON') : error)
      }
    })
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'dsh-gpt-yulia', title: 'ChatGPT (Yulia)', version: '1.3.0' },
      capabilities: { experimentalApi: true },
    }, 8000)
    this.send({ method: 'initialized' })
  }

  send(message) {
    if (this.closed) throw failure('TRANSPORT', 'Codex 连接已关闭')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  request(method, params = {}, timeout = 25_000, onLateReply) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.send({ id, method, params })
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (onLateReply) {
          // Keep a bounded cleanup window if the child never replies.
          if (this.lateReplies.size >= 64) this.lateReplies.delete(this.lateReplies.keys().next().value)
          this.lateReplies.set(id, onLateReply)
        }
        const error = failure('TIMEOUT', '等待 Codex ' + method + ' 超时')
        reject(error)
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  receive(message) {
    const { id, method, result, error } = message
    if (method) {
      if (!this.onEvent(message) && id != null) {
        this.send({ id, error: { code: -32601, message: 'Unsupported server request' } })
      }
      return
    }
    const call = this.pending.get(id)
    if (!call) {
      // Unsolicited or duplicate frames do not own any thread.
      const cleanup = this.lateReplies.get(id)
      this.lateReplies.delete(id)
      if (!error) cleanup?.(result)
      return
    }
    clearTimeout(call.timer)
    this.pending.delete(id)
    if (error) call.reject(turnFailure(error))
    else call.resolve(result)
  }

  unsubscribe(threadId) {
    void this.request('thread/unsubscribe', { threadId }, 5000).catch(() => {})
  }

  async waitForDisposal() {
    if (!this.disposed) return
    let timer
    try {
      await Promise.race([this.disposed, new Promise(resolve => { timer = setTimeout(resolve, 1500) })])
    } finally { clearTimeout(timer) }
  }

  close(error = failure('TRANSPORT', 'Codex 进程已退出，下次请求将重新连接。')) {
    if (this.closed) return
    this.closed = true
    for (const call of this.pending.values()) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
    this.lateReplies.clear()
    this.child.stdin.end()
    if (this.child.exitCode === null) this.child.kill()
    this.onClose(error)
  }
}
