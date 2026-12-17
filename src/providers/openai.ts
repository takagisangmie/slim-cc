import {setTimeout as wait} from 'node:timers/promises'
import {failure,Incomplete,noReplay,toolBlock} from './anthropic.ts'
import {modelRequestSignal,outputLimit,effortLevel} from '../core/shared.ts'
import {resolveAuth} from '../core/auth.ts'

function textOf(value:any):string{
  if(typeof value==='string')return value
  if(Array.isArray(value))return value.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  return value==null?'':JSON.stringify(value)
}
export function chatRequest(body:any,maxTokens?:number,level?:string){
  const effort=effortLevel(body.output_config?.effort??level)
  const messages:any[]=[]
  if(body.system)messages.push({role:'system',content:textOf(body.system)})
  for(const m of body.messages||[]){
    const blocks=m.content
    if(!Array.isArray(blocks)){messages.push(m);continue}
    const content=textOf(blocks)
    if(m.role==='assistant'){
      const tool_calls=blocks.filter(b=>b.type==='tool_use').map(b=>({
        id:b.id,type:'function',function:{name:b.name,arguments:JSON.stringify(b.input)}
      }))
      const reasoning_content=blocks.filter(b=>b.type==='thinking').map(b=>b.thinking).join('\n')
      messages.push({role:'assistant',content:content||null,...(tool_calls.length?{tool_calls}:{}),
        ...(reasoning_content?{reasoning_content}:{})})
    }else{
      // Tool replies must immediately follow all calls. Chat accepts images on user turns.
      const parts:any[]=[]
      for(const b of blocks){
        if(b.type==='tool_result'){
          const images=Array.isArray(b.content)?b.content.filter((v:any)=>v.type==='image'):[]
          const note=images.length?'Image for tool call '+b.tool_use_id+' follows.':''
          messages.push({role:'tool',tool_call_id:b.tool_use_id,content:[textOf(b.content),note].filter(Boolean).join('\n')})
          if(images.length)parts.push({type:'text',text:'Tool '+b.tool_use_id},...images)
        }else if(b.type==='text'||b.type==='image')parts.push(b)
      }
      if(parts.some(b=>b.type==='image')){
        messages.push({role:'user',content:parts.map(b=>b.type==='image'?
          {type:'image_url',image_url:{url:'data:'+b.source.media_type+';base64,'+b.source.data}}:{type:'text',text:b.text})})
      }else if(content)messages.push({role:m.role,content})
    }
  }
  const tools=body.tools?.map((t:any)=>({type:'function',function:{name:t.name,description:t.description,parameters:t.input_schema}}))
  return {messages,...(effort?{reasoning_effort:effort}:{}),
    max_tokens:outputLimit(body.max_tokens===undefined?maxTokens:body.max_tokens),...(tools?.length?{tools}:{})}
}
async function completion(response:Response,event?:Function){
  const calls=new Map<number,any>()
  let id,model,finish,usage:any={},text='',thinking='',done=false
  function accept(data:any){
    if(data.error||noReplay(data.choices?.[0]?.finish_reason))throw failure(data)
    id??=data.id
    model??=data.model
    if(data.usage)usage=data.usage
    const choice=data.choices?.[0]
    if(!choice)return
    finish=choice.finish_reason??finish
    const d=choice.delta||choice.message||{}
    text+=textOf(d.content)
    thinking+=d.reasoning_content||''
    for(const [n,c] of (d.tool_calls||[]).entries()){
      const index=c.index??n
      const entry=calls.get(index)||{id:'',name:'',args:''}
      entry.id+=c.id||''
      entry.name+=c.function?.name||''
      entry.args+=c.function?.arguments||''
      calls.set(index,entry)
    }
  }
  if(response.headers.get('content-type')?.includes('text/event-stream')){
    let buffer=''
    function line(raw:string){
      if(!raw.startsWith('data:'))return
      const value=raw.slice(5).trim()
      if(!value)return
      if(value==='[DONE]'){done=true;return}
      let data
      try{data=JSON.parse(value)}catch{throw new Incomplete('Invalid SSE data')}
      accept(data)
      event?.(data)
    }
    for await(const chunk of response.body!.pipeThrough(new TextDecoderStream())){
      const lines=(buffer+chunk).split('\n')
      buffer=lines.pop()!
      for(const raw of lines){line(raw);if(done)break}
      if(done)break
    }
    if(!done)line(buffer)
    if(!done&&!finish)throw new Incomplete('Incomplete stream')
  }else accept(await response.json())
  const content:any[]=[]
  const limited=finish==='length'||finish==='max_tokens'
  if(thinking)content.push({type:'thinking',thinking})
  if(text)content.push({type:'text',text})
  const ordered=[...calls].sort(([a],[b])=>a-b)
  for(const [,call] of ordered){
    const block=toolBlock({type:'tool_use',name:call.name,id:call.id,input:call.args||'{}'},limited,call===ordered.at(-1)?.[1])
    if(block)content.push(block)
  }
  if(!content.length&&!limited)throw new Incomplete('empty_response')
  const cached=usage.prompt_tokens_details?.cached_tokens??usage.prompt_cache_hit_tokens??0
  return {id,model,type:'message',role:'assistant',content,
    stop_reason:limited?'max_tokens':calls.size?'tool_use':'end_turn',
    usage:{input_tokens:Math.max(0,(usage.prompt_tokens??0)-cached),output_tokens:usage.completion_tokens??0,
      ...(cached?{cache_read_input_tokens:cached}:{})}}
}
export class OpenAICompat {
  baseURL:string
  model:string
  #key:string
  #options:any
  constructor(opts:any={}){
    const auth=opts.auth||resolveAuth({...opts,provider:'openai'})
    this.baseURL=auth.baseURL
    this.model=auth.model
    this.#key=auth.apiKey
    this.#options=opts
  }
  async send(body:any,ctx:any={}){
    if(!this.#key)throw Error('Missing OPENAI_API_KEY or DEEPSEEK_API_KEY')
    const url=this.baseURL+(/\/chat\/completions$/.test(this.baseURL)?'':/\/v1$/.test(this.baseURL)?'/chat/completions':'/v1/chat/completions')
    const opts=this.#options,request=chatRequest(body,opts.maxTokens,opts.effort)
    let stream=opts.stream!==false,attempt=0
    for(;;){
      const model=ctx.model||this.model
      try{
        const res=await fetch(url,{method:'POST',redirect:'error',
          headers:{Authorization:'Bearer '+this.#key,'Content-Type':'application/json'},
          signal:modelRequestSignal(opts.timeout,ctx.signal),
          body:JSON.stringify({...request,model,stream,...(stream?{stream_options:{include_usage:true}}:{})})})
        if(!res.ok){
          const raw=await res.text()
          let data
          try{data=JSON.parse(raw)}catch{data=raw}
          throw failure(data,res.status)
        }
        return await completion(res,ctx.event)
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
