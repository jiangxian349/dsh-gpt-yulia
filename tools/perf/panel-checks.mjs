// Runs entirely inside an offline tab created for the local React test fixture.
import assert from 'node:assert/strict'

export async function verifyPanels(withPanel) {
  const table=await withPanel(600,'stress',650,false,async page=>{
    const result=await page.evaluate(async()=>{
      const {expand,button,search,log,waitFor}=window.bench
      const assert=(ok,desc)=>{if (!ok) throw Error(desc)}
      const view=()=>document.querySelector('[data-node-list]')
      const rows=()=>[...document.querySelectorAll('.dsh-gpt-node-row')]
      const row=id=>rows().find(n=>n.textContent.includes(id))
      const settled=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
      const move=async fraction=>{
        const el=view()
        el.scrollTop=Math.round((el.scrollHeight-el.clientHeight)*fraction)
        await settled()
        const rect=el.getBoundingClientRect()
        const shown=rows().filter(node=>{
          const box=node.getBoundingClientRect()
          return box.bottom>rect.top && box.top<rect.bottom
        })
        assert(shown.length>=4, 'empty viewport at '+fraction)
        return shown[0].textContent
      }
      await expand('clash')
      await settled()
      const initial=rows().length
      for(let i=0;i<=32;i++) await move(i/32)
      assert(row('0599'),'last node cannot be reached')
      search('0599')
      await waitFor(()=>rows().length===1 && row('0599'))
      search('not-present')
      await waitFor(()=>!rows().length)
      search('')
      await waitFor(()=>row('东京'))
      await settled()
      assert(view().scrollTop===0,'clearing search did not restore the first entry')
      assert(log.filter(v=>v==='priority').length===0,'search wrote configuration')
      const dispatch=(el,type)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}))
      dispatch(row('香港'),'dragstart')
      await waitFor(()=>row('香港')?.getAttribute('data-dragging')==='true')
      await move(1)
      dispatch(row('0599'),'dragover')
      dispatch(row('0599'),'drop')
      await waitFor(()=>log.includes('priority')&&!document.querySelector('fieldset').disabled)
      await settled()
      assert(rows().at(-1).textContent.includes('香港'),'drag across viewports did not persist')
      await move(0)
      const calls=log.length
      button('按延迟查看').click()
      await waitFor(()=>!!button('取消预览'))
      assert(log.length===calls,'preview wrote configuration')
      assert(!rows().some(n=>n.draggable),'draggable preview')
      button('取消预览').click()
      await waitFor(()=>!button('取消预览'))
      assert(log.length===calls,'cancel wrote configuration')
      assert(rows()[0].textContent.includes('东京'),'cancel did not restore order')
      const middle=await move(0.5)
      return {initial,mid:middle.slice(0,40),saves:log.filter(a=>a==='priority').length}
    })
    assert.equal(result.saves,1)
    for(const width of [380,650,480,650]) {
      await page.setViewportSize({width,height:810})
      const dims=await page.evaluate(async()=>{
        const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
        await frame(); await frame(); await frame()
        const view=document.querySelector('[data-node-list]')
        const {top,bottom}=view.getBoundingClientRect()
        const nodes=[...view.querySelectorAll('.dsh-gpt-node-row')]
        const shown=nodes.filter(node=>{
          const b=node.getBoundingClientRect()
          return b.top<bottom&&b.bottom>top
        })
        return {count:shown.length,overflow:view.scrollWidth-view.clientWidth,
          screenOverflow:document.documentElement.scrollWidth-innerWidth,
          top:shown[0]?.textContent.slice(0,28)}
      })
      assert.ok(dims.count>=4,'visible rows after resizing to '+width+': '+JSON.stringify(dims))
      assert.ok(dims.overflow<=2 && dims.screenOverflow<=2,'overflow '+width+' '+JSON.stringify(dims))
    }
    return result
  })
  console.log('PASS full traversal, filtering, cross-viewport reorder, preview, resize',JSON.stringify(table))
  for(const count of [12,600]){
    const result=await withPanel(count,'cycles',650,true,async (page,memory,base)=>{
      async function cycles(n){
        await page.evaluate(async n=>{
          for(let i=0;i<n;i++){
            const b=window.bench
            await b.expand('models')
            await b.expand('context')
            await b.expand('clash')
            if(!document.querySelector('.dsh-gpt-node-row'))throw Error('missing rows')
            b.unmount()
            if(document.querySelector('#dsh-gpt-quota-badge-style'))throw Error('style not released')
            await b.mount()
          }
        },n)
      }
      await cycles(4)
      const first=await memory()
      await cycles(12)
      const second=await memory()
      await cycles(12)
      const third=await memory()
      return {count,base,first,second,third}
    })
    console.log('PASS 28 mount/unmount cycles without stale styles or subscriptions',JSON.stringify(result))
  }
}
