// Local-only measurements. Each sample runs in a fresh Node process.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus, release } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [source, destination, kind, count] = process.argv.slice(2)
if (!source || !destination) throw new Error('node tools/perf/adapter.mjs <source> <output> [sample count]')
const dir = resolve(source, 'chatgpt')
const load = name => import(pathToFileURL(join(dir, name)))
const now = () => performance.now()
const gc = () => { global.gc(); global.gc(); return process.memoryUsage() }
const model = 'gpt-test'
const message = (role, text) => ({ role, content: [{type:'text', text}] })
const toolset = Array.from({length: 16}, (_,i) => ({
  name: 'local_' + i, description: 'Fixture for local offline round trips ' + i,
  parameters: {type:'object', properties:{ path:{type:'string'}, index:{type:'integer'} }},
}))
const config = { proxy: {mode:'inherit'}, timeout: 10000, firstTimeout: 10000, autoRepair: false }
const launch = async () => ({
  file: process.execPath, args: [fileURLToPath(new URL('../../chatgpt/test/mock-codex.mjs',import.meta.url))],
  env: {...process.env, MOCK_MODE:'weekly'},
})

async function stream(r, sessionId, messages, tools, expected='stop') {
  let reason
  const blocks = []
  for await (const chunk of r.stream({provider:'chatgpt-yulia', sessionId, model, messages, tools})) {
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') reason = chunk.reason
  }
  assert.equal(reason?.kind, expected, JSON.stringify(reason))
  messages.push({role:'assistant', content:blocks})
  return blocks.find(b => b.type !== 'reasoning')
}
async function cold() {
  const before = gc()
  const begin = now()
  const { Runtime } = await load('index.js')
  const imported = now()
  const runtime = new Runtime({},config,launch)
  const initialized = now()
  try {
    const status = await runtime.status()
    const ready = now()
    assert.equal(status.models.length, 2)
    assert.equal(status.windows[0].remaining,67)
    assert.equal((await stream(runtime,'first',[message('user','phase:legacy')],toolset)).text,'answer')
    const first = now()
    const after = gc()
    return {
      importMs:imported-begin, initMs:initialized-begin, statusMs:ready-begin, firstReplyMs:first-begin,
      heapDelta:after.heapUsed-before.heapUsed, rss:after.rss, rssDelta:after.rss-before.rss,
    }
  } finally { await runtime.close() }
}
async function workload() {
  const {Runtime} = await load('index.js')
  const runtime = new Runtime({},config,launch)
  const measure = async (n, fn) => {const start=now();for(let i=0;i<n;i++)await fn(i);return (now()-start)/n}
  try {
    await runtime.status()
    const threads=Array.from({length:8},()=>[])
    const tool = async (history,key,i) => {
      history.push(message('user','tool'))
      const call=await stream(runtime,key,history,toolset,'tool-calls')
      assert.equal(call.name,'local_0')
      const answer=key+'-'+i
      history.push({...message('tool',answer),toolCallId:call.id})
      const returned=await stream(runtime,key,history,toolset)
      assert.equal(JSON.parse(returned.text)[0].contentItems[0].text,answer)
    }
    const batch=i=>Promise.all(threads.map((h,k)=>tool(h,'s'+k,i)))
    await measure(5,batch)
    const toolBatchMs=await measure(35,batch)
    const statusMs=await measure(2000, async()=>{assert.equal((await runtime.status()).models.length,2)})
    const one=async (key,h) => {
      h.push(message('user','phase:legacy'))
      assert.equal((await stream(runtime,key,h,toolset)).text,'answer')
    }
    const short=[]
    await one('short',short)
    const shortMs=await measure(80,()=>one('short',short))
    const long=Array.from({length:400},(_,i)=>message(i%2?'assistant':'user',i+' '+('DSH 任务 history event 1234. ').repeat(18)))
    await one('long',long)
    const retained=gc()
    const longMs=await measure(65,()=>one('long',long))
    const stats=process.memoryUsage()
    assert.equal(runtime.sessions.size,10)
    assert.equal(runtime.locks.size+runtime.creating+runtime.waiting.size,0)
    for(const s of runtime.sessions.values()) assert.equal(s.calls.size+s.pendingRpc.size+s.operations.size+s.queue.length,0)
    const sample = {toolBatchMs,shortMs,longMs,statusCachedMs:statusMs,retainedHeap:retained.heapUsed,
      endHeap:stats.heapUsed,peakRss:process.resourceUsage().maxRSS*1024}
    if (kind === 'memory') {
      // Supplemental only. Keep post-GC figures separate from normal trials.
      const settled = gc()
      sample.afterGcHeap = settled.heapUsed
      sample.afterGcRss = settled.rss
      sample.afterGcExternal = settled.external
    }
    return sample
  } finally {await runtime.close()}
}
if(kind==='cold'||kind==='workload'||kind==='memory') {
  const sample=await (kind==='cold'?cold():workload())
  console.log(JSON.stringify(sample))
} else {
  mkdirSync(destination,{recursive:true})
  const repetitions = Number(kind || 15)
  const output={node:process.version,os:release(),cpu:cpus()[0].model,date:new Date(),source:resolve(source),cold:[],workload:[]}
  for(const task of ['cold','workload']) {
    const total=task==='cold'?repetitions:Number(count || Math.ceil(repetitions/2))
    for(let i=0;i<total;i++){
      const job=spawnSync(process.execPath,['--expose-gc',fileURLToPath(import.meta.url),source,destination,task],
        {encoding:'utf8',windowsHide:true,timeout:120000,env:{...process.env,NODE_DISABLE_COMPILE_CACHE:'1'}})
      if(job.status!==0) throw Error(String(job.error||job.stderr||job.stdout))
      output[task].push(JSON.parse(job.stdout.trim()))
      writeFileSync(join(destination,'adapter.json'),JSON.stringify(output,null,2))
    }
    console.log(task,total,Object.fromEntries(Object.keys(output[task][0]).map(k=>{
      const a=output[task].map(o=>o[k]).sort((x,y)=>x-y)
      return [k,(a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2]
    })))
  }
}
