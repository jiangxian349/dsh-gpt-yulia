// Kept independent of the plugin implementation. This is a local slot host,
// not a copy of the DSH app. There are no credentials, live URLs or real nodes.
export const shell = '<!doctype html><meta charset=utf-8><style>' + [
  '* {box-sizing:border-box}',
  'body{color-scheme:dark;margin:0;padding:20px;background:#191a1d;color:#f0f0f2;font:14px/1.45 "Segoe UI","Microsoft YaHei UI",sans-serif}',
  'body.light{color-scheme:light;background:#e6e8ec;color:#1e2025}',
  'main{background:#2b2b2e;padding:20px;border-radius:18px;border:1px solid #ffffff12;max-width:610px;margin:auto;min-width:0}',
  'body.light main{background:#fff;border-color:#10121812}',
  'button,input,select{font:inherit;color:inherit}',
  'button{cursor:pointer}',
  'button:disabled{cursor:default}',
  'html{scrollbar-width:none}',
  'input[type=checkbox]{accent-color:#93c3fa}',
].join('\n') + '</style><main></main>'

export function fixture({count, scene, fixed}) {
  const {react:React, 'react-dom':dom, 'react-dom/client':renderer} = window.lib
  const el = document.querySelector('main')
  if(scene==='light') document.body.classList.add('light')
  // Only deterministic screenshots freeze the clock. Benchmark time is untouched.
  if(fixed) Date.now = () => Date.UTC(2026,11,25,2,30,0)
  const stamp=Date.now()
  const active = '东京 · 01'
  const cities = ['东京','香港','新加坡','首尔','悉尼','洛杉矶','大阪','法兰克福','伦敦','多伦多','巴黎','圣何塞']
  const nodes=Array.from({length:count},(_,i)=>({
    name: i<cities.length ? cities[i]+' · '+String(i+1).padStart(2,'0') : '区域 '+String(i).padStart(4,'0')+' · 节点',
    active:i===0,disabled:i===8 || i===11, delay:i===8?null:[68,42,95,136,224,241,71,294,0,302,260,189][i%12]||112,
    failed:i===8, type:i%2?'Vless':'Hysteria2',
  }))
  const modelDetails=['GPT-6.3 Astra','GPT-6.2 Astra','GPT-6.2 Sol','GPT-6.1 Terra','GPT-6.1 Sol','GPT-6 Astra','GPT-6 Sol','GPT-6 Luna','GPT-5.6 Luna']
    .map((name,i)=>({name,id:name.toLowerCase().replaceAll(' ','-'),efforts:i%2?['low','medium','high']:['low','medium','high','xhigh'],defaultEffort:i%2?'medium':'high'}))
  const report={at:stamp-60000,ok:true,summary:'全部 4 层链路检测通过（代理、额度、登录、Codex 进程均正常）',
    layers:['插件代理','ChatGPT 额度接口','ChatGPT 登录状态','Codex 进程与模型'].map((label,i)=>({label,status:'ok',
      detail:['独享节点 · 东京 · 01','已读取 1 个窗口 · 查询共 326 ms','已通过 Codex 登录','运行正常 · 9 个模型'][i]}))}
  let activeNode=active,contextWindow=512000, priority=[],selected=0, lastReport=report, call=0
  let error=scene==='failure', quota=scene!=='quota'
  let enabled = true
  const listeners=new Set()
  const dir={getSnapshot:()=>({current:{provider:'chatgpt-yulia',model:modelDetails[selected].id}}),
    subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn)}}
  function snapshot(){
    const byModel=Object.fromEntries(modelDetails.map(({id},i)=>{
      const maximum=i%2 ? 828400 : 380000
      const advertised=Math.min(contextWindow??256000,maximum)
      return [id,{model:id,advertised,maximum,measured:advertised,source:'reported'}]
    }))
    return {
      ok:true,mode:'clash_isolated',accountEpoch:1,sampledAt:stamp+(++call),
      route:{actual:'插件独享节点',activeNode,fallbackUsed:false,core:{version:'v1.19.35',port:54871}},
      runtime:{engine:scene==='compat'?'js':'rust',connected:true,active:0,waiting:0,pendingTools:0,threads:1,stats:{completed:3,failed:0,tokens:3120}},
      contextSettings:{contextWindow,mode:contextWindow?'manual':'auto',catalogMaximum:828400,byModel,...byModel[modelDetails[0].id]},
      report:lastReport,history:lastReport?[lastReport]:[],
    }
  }
  const status = () => error ? {ok:false,error:'连接检查超时，可切换节点或点击「诊断并修复」。',retryRoute:true} : {
    ...snapshot(),modelVisibility:{revision:0,selected:{}},planType:scene==='light'?'plus':'pro',modelDetails,models:modelDetails.map(m=>m.name),
    network:'插件独享节点',warning:quota?'':'暂时无法获取订阅额度。',windows:!quota?[]:[
      ...(scene==='light'?[{remaining:34,minutes:300,resetsAt:stamp/1000+3840}]:[]),
      {remaining:73,minutes:10080,resetsAt:stamp/1000+367200},
    ],
  }
  const log=[]
  const mock=async (url,options)=>{
    const req=JSON.parse(options.body), action=req.action || 'status'
    log.push(action)
    const ok=value=>Response.json(value)
    if(url==='/api/dsh-gpt-yulia/status'){
      if(req.force)quota=true
      return ok(status())
    }
    if(url!=='/api/dsh-gpt-yulia/network')throw Error('Unexpected network call')
    let notice='',checked
    if(action==='select'){
      if(error && req.node===nodes[1].name)return ok({ok:false,error:'节点暂时不可达。'})
      activeNode=req.node;error=false;lastReport=undefined
      for(const node of nodes)node.active=node.name===activeNode
    }
    if(action==='priority'){
      priority=req.order;notice='已保存'
      for(const node of nodes)node.disabled=req.disabled.includes(node.name)
    }
    if(action==='context'){contextWindow=req.contextWindow;notice='已保存，下次发送消息时更新 DSH 上下文窗口。'}
    if(action==='diagnose'||action==='repair'){
      if(action==='repair')error=false
      lastReport={...report,at:stamp}
      if(!error)checked=status()
    }
    if(action==='policy'){enabled=req.autoRepair??enabled;notice='已保存'}
    return ok({...snapshot(),notice,nodes,systemProxy:false,nodePriority:priority,
      autoRepair:enabled,autoFailover:true,firstTimeout:45000,status:checked})
  }
  window.fetch=(...args)=>(window.bench.interceptor||mock)(...args)
  const $=q=>el.querySelector(q)
  const button=label=>[...el.querySelectorAll('button')].find(n=>n.textContent===label)
  const toggle=id=>$('[data-collapsible="'+id+'"] button[aria-expanded]')
  function waitFor(predicate){
    const start=performance.now()
    return new Promise((resolve,reject)=>{
      let observer,expired
      const check=()=>{
        if(!predicate())return
        observer?.disconnect();clearTimeout(expired)
        void el.offsetHeight
        resolve(performance.now()-start)
      }
      observer=new MutationObserver(check)
      observer.observe(el,{childList:true,subtree:true,attributes:true,characterData:true})
      expired=setTimeout(()=>{observer.disconnect();reject(Error('Panel timeout '+predicate+' '+el.textContent.slice(0,240)))},6000)
      check()
    })
  }
  let plugin, Panel, root, cleanup
  window.__ModuleLoader__={load(p){plugin=p}}
  const after=async (op,done)=>{
    const start=performance.now()
    op()
    await waitFor(done)
    return performance.now()-start
  }
  async function mount(){
    plugin.factory(()=>React).apply({
      effect:fn=>{cleanup=fn()},
      get(key) {
        if (key === 'modelDirectories') return {directoryFor:()=>({store:dir})}
        if (scene === 'models-current' && key === 'remote:session') return {}
        if (scene === 'models-legacy' && key === 'remote:session') throw Error('legacy service key')
        if (scene === 'models-legacy' && key === 'remote.session') return {}
      },
      inject([key], install) { window.bench.injected = key; install(this) },
      slots:{inject:(_id,fn)=>fn(),register:(meta,value)=>{if(meta.name==='settings.section')Panel=value}},
    })
    root=renderer.createRoot(el)
    const start=performance.now()
    dom.flushSync(()=>root.render(React.createElement(Panel,{useSessions:()=> 'fixture'})))
    void el.offsetHeight
    const initial=performance.now()-start
    await waitFor(()=>log.includes('read') && log.includes('status') && button('刷新') && !button('刷新').disabled && ($('[data-quota-windows]')||$('[data-quota-error]')))
    return initial
  }
  async function expand(id){
    const trigger=toggle(id)
    if(trigger.getAttribute('aria-expanded')==='true')return 0
    return after(()=>trigger.click(),()=>toggle(id).getAttribute('aria-expanded')==='true')
  }
  function search(value) {
    const box=$('[data-input=node-search]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(box,value)
    box.dispatchEvent(new Event('input',{bubbles:true}))
  }
  async function exercise(){
    const searchMs=[],modelMs=[]
    for(let j=0;j<12;j++){
      const query=j%2?'':'香港'
      searchMs.push(await after(()=>search(query),()=>{
        const first=$('.dsh-gpt-node-row')
        return first?.textContent.includes(query||'东京')
      }))
    }
    for(let j=0;j<12;j++){
      selected=1-selected
      const window=selected?'512,000':'380,000'
      modelMs.push(await after(()=>listeners.forEach(f=>f()),()=>toggle('context').textContent.includes(window)))
    }
    return {searchMs,modelMs}
  }
  window.bench={models:modelDetails,mount,exercise,expand,after,log,button,search,toggle,waitFor,mock,
    unmount(){dom.flushSync(()=>root.unmount());cleanup?.();if(listeners.size)throw Error('store subscription leak')}}
}
