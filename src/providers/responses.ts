import {setTimeout as wait} from 'node:timers/promises'
import {failure,Incomplete,noReplay,toolBlock} from './anthropic.ts'
import {modelRequestSignal,outputLimit,effortLevel} from '../core/shared.ts'
import {resolveAuth} from '../core/auth.ts'

function textOf(value:any):string{
  if(typeof value==='string')return value
  if(Array.isArray(value))return value.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  return value==null?'':JSON.stringify(value)
}
export function responsesRequest(body:any,maxTokens?:number,level?:string){
  const effort=effortLevel(body.output_config?.effort??level)
  const input:any[]=[]
  for(const m of body.messages||[]){
    const blocks=m.content
    if(!Array.isArray(blocks)){input.push({role:m.role,content:textOf(blocks)});continue}
    if(m.role==='assistant'){
      const txt=textOf(blocks)
      if(txt)input.push({role:'assistant',content:txt})
      for(const b of blocks){
        if(b.type==='tool_use')input.push({type:'function_call',call_id:b.id,name:b.name,arguments:JSON.stringify(b.input)})
      }
    }else{
      const parts:any[]=[]
      for(const b of blocks){
        if(b.type==='tool_result'){
          const images=Array.isArray(b.content)?b.content.filter((v:any)=>v.type==='image'):[]
          const note=images.length?'Image for tool call '+b.tool_use_id+' follows.':''
          input.push({type:'function_call_output',call_id:b.tool_use_id,output:[textOf(b.content),note].filter(Boolean).join('\n')})
          if(images.length)parts.push({type:'text',text:'Tool '+b.tool_use_id},...images)
        }else if(b.type==='text'||b.type==='image')parts.push(b)
      }
      if(parts.length){
        input.push({role:'user',content:parts.map(b=>b.type==='image'?
          {type:'input_image',image_url:'data:'+b.source.media_type+';base64,'+b.source.data}:{type:'input_text',text:b.text})})
      }
    }
  }
  const tools=body.tools?.map((t:any)=>({type:'function',name:t.name,description:t.description,parameters:t.input_schema}))
  return {
    ...(body.system?{instructions:textOf(body.system)}:{}),
    input,
    ...(effort?{reasoning:{effort}}:{}),
    max_output_tokens:outputLimit(body.max_tokens===undefined?maxTokens:body.max_tokens),
    ...(tools?.length?{tools}:{})
  }
}
function finishResponse(r:any){
  if(!r||r.error||noReplay(r.incomplete_details?.reason))throw failure(r||{error:{type:'empty_response'}})
  const limited=r.status==='incomplete'&&(r.incomplete_details?.reason==='max_output_tokens'||!r.incomplete_details?.reason)
  const content:any[]=[]
  const output=Array.isArray(r.output)?r.output:[]
  for(let i=0;i<output.length;i++){
    const item=output[i]
    if(item.type==='reasoning'){
      const summary=Array.isArray(item.summary)?item.summary.map((s:any)=>s.text).filter(Boolean).join('\n'):''
      if(summary)content.push({type:'thinking',thinking:summary})
    }else if(item.type==='message'){
      const txt=(item.content||[]).filter((c:any)=>c.type==='output_text'||typeof c.text==='string').map((c:any)=>c.text).join('\n')
      if(txt)content.push({type:'text',text:txt})
    }else if(item.type==='function_call'){
      const block=toolBlock({type:'tool_use',id:item.call_id||item.id,name:item.name,input:item.arguments||'{}'},limited,i===output.length-1)
      if(block)content.push(block)
    }
  }
  if(!content.length&&!limited)throw new Incomplete('empty_response')
  const u=r.usage||{}
  const cached=u.input_tokens_details?.cached_tokens??0
  return {id:r.id,model:r.model,type:'message',role:'assistant',content,
    stop_reason:limited?'max_tokens':content.some(b=>b.type==='tool_use')?'tool_use':'end_turn',
    usage:{input_tokens:Math.max(0,(u.input_tokens??0)-cached),output_tokens:u.output_tokens??0,
      ...(cached?{cache_read_input_tokens:cached}:{})}}
}
async function parseResponse(response:Response,event?:Function){
  if(!response.headers.get('content-type')?.includes('text/event-stream'))return finishResponse(await response.json())
  let buffer='',completed:any,done=false
  const items=new Map<string,any>(),order:string[]=[]
  const ensure=(id:string,init:any)=>{
    if(!items.has(id)){items.set(id,init);order.push(id)}
    return items.get(id)
  }
  function frame(raw:string){
    const data=raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
    if(!data)return
    if(data==='[DONE]'){done=true;return}
    let x:any
    try{x=JSON.parse(data)}catch{throw new Incomplete('Invalid SSE data')}
    if(x.type==='error'||x.type==='response.failed'||x.error)throw failure(x.response||x)
    event?.(x)
    if(x.type==='response.output_item.added'&&x.item){
      const id=x.item.id||String(x.output_index??order.length)
      ensure(id,{...x.item})
    }else if(x.type==='response.output_text.delta'){
      const id=x.item_id||String(x.output_index??0)
      const item=ensure(id,{type:'message',content:[{type:'output_text',text:''}]})
      item.content??=[{type:'output_text',text:''}]
      item.content[0].text+=x.delta||''
    }else if(x.type==='response.reasoning_summary_text.delta'){
      const id=x.item_id||String(x.output_index??0)
      const item=ensure(id,{type:'reasoning',summary:[{text:''}]})
      item.summary??=[{text:''}]
      item.summary[0].text+=x.delta||''
    }else if(x.type==='response.function_call_arguments.delta'){
      const id=x.item_id||String(x.output_index??0)
      const item=ensure(id,{type:'function_call',arguments:''})
      item.arguments=(item.arguments||'')+(x.delta||'')
    }else if(x.type==='response.output_item.done'&&x.item){
      const id=x.item.id||String(x.output_index??0)
      items.set(id,x.item)
      if(!order.includes(id))order.push(id)
    }else if(x.type==='response.completed'||x.type==='response.incomplete'){
      completed=x.response;done=true
    }
  }
  for await(const chunk of response.body!.pipeThrough(new TextDecoderStream())){
    buffer+=chunk
    const pieces=buffer.split(/\r?\n\r?\n/)
    buffer=pieces.pop()!
    for(const piece of pieces){frame(piece);if(done)break}
    if(done)break
  }
  if(!done&&buffer)frame(buffer)
  if(completed)return finishResponse(completed)
  if(!done&&!order.length)throw new Incomplete('Incomplete stream')
  return finishResponse({status:done?'completed':'incomplete',output:order.map(id=>items.get(id))})
}
export class OpenAIResponses {
  baseURL:string
  model:string
  #key:string
  #options:any
  constructor(opts:any={}){
    const auth=opts.auth||resolveAuth({...opts,provider:'responses'})
    this.baseURL=auth.baseURL
    this.model=auth.model
    this.#key=auth.apiKey
    this.#options=opts
  }
  async send(body:any,ctx:any={}){
    if(!this.#key)throw Error('Missing OPENAI_API_KEY')
    const url=this.baseURL+(/\/responses$/.test(this.baseURL)?'':/\/v1$/.test(this.baseURL)?'/responses':'/v1/responses')
    const opts=this.#options,request=responsesRequest(body,opts.maxTokens,opts.effort)
    let stream=opts.stream!==false,attempt=0
    for(;;){
      const model=ctx.model||this.model
      try{
        const res=await fetch(url,{method:'POST',redirect:'error',
          headers:{Authorization:'Bearer '+this.#key,'Content-Type':'application/json'},
          signal:modelRequestSignal(opts.timeout,ctx.signal),
          body:JSON.stringify({...request,model,stream})})
        if(!res.ok){
          const raw=await res.text()
          let data
          try{data=JSON.parse(raw)}catch{data=raw}
          throw failure(data,res.status)
        }
        return await parseResponse(res,ctx.event)
      }catch(e:any){
        if(ctx.signal?.aborted||noReplay(e))throw e
        if(e.message==='model_blocked'&&opts.fallbackModel&&model!==opts.fallbackModel){ctx.model=opts.fallbackModel;continue}
        if(e instanceof Incomplete&&stream){stream=false;continue}
        if(!(e.retry||e instanceof TypeError||e.name==='TimeoutError')||attempt>=(opts.retries??2))throw e
        await wait((opts.backoffMs??250)*2**attempt++,undefined,{signal:ctx.signal})
      }
    }
  }
}
