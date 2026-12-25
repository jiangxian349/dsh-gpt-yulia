import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const metric = (name, key, unit = 'ms') => ({ name, key, unit })
const panelMetrics = [
  metric('脚本求值', 'compileMs'),
  metric('首次挂载与布局', 'initialMs'),
  metric('设置页就绪', 'readyMs'),
  metric('展开节点列表', 'openMs'),
  metric('搜索与清空', 'searchMs'),
  metric('切换当前模型', 'modelMs'),
  metric('初始 JS 堆增量', 'idleHeap', 'MiB'),
  metric('展开后 JS 堆增量', 'openHeap', 'MiB'),
  metric('连续操作后 JS 堆增量', 'updateHeap', 'MiB'),
  metric('展开后 DOM 元素', 'dom', '个'),
  metric('同时挂载的节点行', 'rows', '行'),
]
export const groups = [
  ['cold', 'adapter', '冷启动', [
    metric('加载入口模块', 'importMs'),
    metric('模块加载与插件初始化', 'initMs'),
    metric('首次状态就绪', 'statusMs'),
    metric('首条模拟回复完成', 'firstReplyMs'),
    metric('首轮 Node 堆增量', 'heapDelta', 'MiB'),
    metric('首轮进程 RSS', 'rss', 'MiB'),
    metric('首轮进程 RSS 增量', 'rssDelta', 'MiB'),
  ]],
  ['workload', 'adapter', '适配器', [
    metric('8 路工具往返一批', 'toolBatchMs'),
    metric('短对话每轮', 'shortMs'),
    metric('400 条历史后每轮', 'longMs'),
    metric('读取缓存状态', 'statusCachedMs', 'µs'),
    metric('长对话预热后总堆', 'retainedHeap', 'MiB'),
    metric('工作负载结束时总堆', 'endHeap', 'MiB'),
    metric('工作进程峰值 RSS', 'peakRss', 'MiB'),
  ]],
  ['normal', 'panel', '12 节点', panelMetrics],
  ['large', 'panel', '600 节点', panelMetrics],
  ['paced', 'frames', '补充压力', [metric('32,768 条增量，每批 8 条', 'elapsed')]],
  ['bursts', 'frames', '补充压力', [metric('32,768 条增量，一次积压', 'elapsed')]],
  ['idle', 'frames', '补充压力', [
    metric('2 万条无关通知的排队量', 'queued', '条'),
    metric('无关通知的额外堆占用', 'delta', 'KiB'),
  ]],
]

const scale = { MiB: 1 / 1048576, KiB: 1 / 1024, 'µs': 1000 }
export function median(values) {
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}
export function readJSON(file) { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }

export function readRun(dir, supplemental = dir) {
  const runs = {}
  const metrics = {}
  for (const [category, source, label, fields] of groups) {
    const path = join(source === 'frames' ? supplemental : dir, source + '.json')
    if (source === 'frames' && !existsSync(path)) continue
    const input = runs[source] ??= readJSON(path)
    const samples = input[category]
    assert.ok(samples?.length, path + ' missing ' + category)
    for (const { name, key, unit } of fields) {
      const id = category + '.' + key
      const values = samples.map(s => s[key] * (scale[unit] ?? 1)).sort((a,b) => a-b)
      assert.ok(values.every(Number.isFinite), path + ' invalid ' + id)
      metrics[id] = { id, label, name, unit, n: values.length, median: median(values),
        p95: values[Math.ceil(.95 * values.length) - 1], min: values[0], max: values.at(-1) }
    }
  }
  return { runs, metrics }
}

export function compare(a, b) {
  for (const source of ['panel', 'adapter', 'frames']) {
    if (!a.runs[source] || !b.runs[source]) continue
    for (const field of ['node', 'os', 'cpu', 'react', 'chromium']) {
      assert.equal(a.runs[source][field], b.runs[source][field], source + ' environment changed ' + field)
    }
  }
  return Object.values(a.metrics).filter(m => b.metrics[m.id]).map(before => {
    const after = b.metrics[before.id]
    const speed = before.unit === 'ms' || before.unit === 'µs'
    return { ...before, before, after,
      change: before.median > 0 ? (after.median / before.median - 1) * 100 : null,
      ratio: speed && after.median > 0 ? before.median / after.median : null }
  })
}

const fixed = (n, digits = 6) => Number.isFinite(n) ? String(Number(n.toFixed(digits))) : ''
const quote = s => '"' + String(s).replaceAll('"','""') + '"'
export function csv(tables) {
  const lines = [['对照组', '场景', '指标', '单位', '前样本数', '后样本数', '优化前中位数', '优化后中位数',
    '中位数变化 %', '耗时比 前/后', '前 P95', '后 P95', '前最小值', '前最大值', '后最小值', '后最大值']]
  for (const [name, rows] of Object.entries(tables)) {
    for (const { label, name: title, unit, before: a, after: b, change, ratio } of rows) {
      lines.push([name, label, title, unit, a.n, b.n, ...[a.median, b.median, change, ratio,
        a.p95, b.p95, a.min, a.max, b.min, b.max].map(v => fixed(v))])
    }
  }
  return '\ufeff' + lines.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n'
}
