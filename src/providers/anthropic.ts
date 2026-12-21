import {protectKey} from '../core/guardrails.ts'
import {modelRequestSignal,outputLimit,effortLevel} from '../core/shared.ts'
import {setTimeout as wait} from 'node:timers/promises'

const terminal = /dlp_request_denied|safety_monitor_blocked|tool_history_mismatch/
export const noReplay=(e:any)=>terminal.test(String(e))
export function failure(data:any,status=0){
  const body=JSON.stringify(data)
  const code=body.match(terminal)?.[0] || body.match(/model_blocked/)?.[0] || data?.error?.type || 'http_'+status
  return Object.assign(new Error(String(code)),{retry:[429,529,500,502,503,504].includes(status)||['overloaded_error','rate_limit_error'].includes(code)})
}
export class Incomplete extends Error {}

// A complete call before a cutoff is still usable. Never run partial arguments.
export function toolBlock(block:any,limited:boolean,last=true){
  if(!block.id||!block.name){
    if(limited)return
    throw new Incomplete('Incomplete tool call')
  }
  let input=block.input
  if(typeof input==='string'){
    try{input=JSON.parse(input)}catch{input=null}
  }
  if(!input||typeof input!=='object'||Array.isArray(input)||limited&&last&&!Object.keys(input).length){
    if(limited)return {...block,input:{},truncated:true}
    throw new Incomplete('Invalid tool input')
  }
  return {...block,input}
}
function finishMessage(msg:any){
  const limited=msg.stop_reason==='max_tokens'
  const blocks=msg.content??[]
  const content=blocks.map((b:any,i:number)=>b.type==='tool_use'?toolBlock(b,limited,i===blocks.length-1):b).filter(Boolean)
  if(!content.length&&!limited)throw new Incomplete('empty_response')
  return {...msg,content}
}

// Only copy protocol containers. Tool inputs and JSON schemas are user data.
function unmarked({cache_control,...block}:any){
  if(block.type==='tool_result'&&Array.isArray(block.content))block.content=block.content.map(unmarked)
  return block
}
const cacheable=(b:any)=>b.type!=='thinking'&&b.type!=='redacted_thinking'
function mark(block:any){
  if(block)block.cache_control={type:'ephemeral'}
}
function cachedBody(body:any){
  const payload=unmarked(body)
  if(body.system){
    const system=typeof body.system==='string'?[{type:'text',text:body.system}]:body.system
    payload.system=system.map(unmarked)
    const fixed=system.findIndex((b:any)=>b.cache_control&&cacheable(b))
    mark(fixed<0?payload.system.find(cacheable):payload.system[fixed])
  }
  if(body.tools){
    payload.tools=body.tools.map(unmarked)
    mark(payload.tools.at(-1))
  }
  if(body.messages){
    const last=body.messages.findLastIndex((m:any)=>m.role==='user')
    payload.messages=body.messages.map((m:any,i:number)=>{
      const message=unmarked(m)
      if(Array.isArray(m.content))message.content=m.content.map(unmarked)
      if(i===last){
        if(typeof m.content==='string')message.content=[{type:'text',text:m.content}]
        mark(message.content.findLast(cacheable))
      }
      return message
    })
  }
  return payload
}
async function streamMessage(response:Response,event:Function){
  const blocks=new Map<number,any>(),args=new Map<number,string>(),done=new Map<number,any>()
  let msg:any,stop=false,buffer=''
  function frame(raw:string){
    const data=raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
    if(!data||data==='[DONE]')return
    let x
    try{x=JSON.parse(data)}catch{throw new Incomplete()}
    const i=x.index,d=x.delta
    if(x.type==='error'||x.error||terminal.test(x.delta?.stop_reason))throw failure(x)
    event(x)
    switch(x.type){
      case 'message_start': msg={...x.message,usage:{...x.message.usage}};break
      case 'content_block_start': blocks.set(i,{...x.content_block});break
      case 'content_block_delta': {
        const b=blocks.get(i)
        if(!b) throw new Incomplete()
        if(d.type==='input_json_delta')args.set(i,(args.get(i)??'')+d.partial_json)
        for(const key of ['text','thinking','signature']) if(d.type===key+'_delta')b[key]=(b[key]||'')+d[key]
        break
      }
      case 'content_block_stop': {
        const b=blocks.get(i)
        if(!b)throw new Incomplete()
        done.set(i,b);blocks.delete(i);break
      }
      case 'message_delta':
        if(msg)Object.assign(msg,d,{usage:{...msg.usage,...x.usage}})
        // A terminal cutoff is authoritative even if the connection closes
        // before message_stop. Do not wait for or retry a missing trailer.
        if(d?.stop_reason==='max_tokens')stop=true
        break
      case 'message_stop': stop=true;break
    }
  }
  for await(const chunk of response.body!.pipeThrough(new TextDecoderStream())){
    buffer+=chunk
    const pieces=buffer.split(/\r?\n\r?\n/)
    buffer=pieces.pop()!
    for(const piece of pieces)frame(piece)
    if(stop)break
  }
  if(!stop&&buffer)frame(buffer)
  if(!msg)throw new Incomplete()
  if(terminal.test(msg.stop_reason))throw failure(msg)
  // message_delta follows content_block_stop. Parsing earlier can replay an
  // entire generation when only the final JSON fragment was cut off.
  if(msg.stop_reason!=='max_tokens'&&(blocks.size||!stop))throw new Incomplete()
  msg.content=[...done,...blocks].sort(([a],[b])=>a-b).map(([i,b])=>
    args.has(i)?{...b,input:args.get(i)}:b)
  return finishMessage(msg)
}
export class Anthropic {
  baseURL:string
  #key:string
  model:string
  options:any
  constructor(opts:any={}){
    this.options=opts
    this.baseURL=(opts.baseURL||process.env.ANTHROPIC_BASE_URL||'https://api.anthropic.com').replace(/\/+$/,'')
    this.#key=opts.apiKey||process.env.ANTHROPIC_API_KEY||''
    protectKey(this.#key)
    this.model=opts.model||process.env.ANTHROPIC_MODEL||'claude-sonnet-4-6'
  }
  async send(body:any,ctx:any={}){
    if(!this.#key)throw Error('Missing ANTHROPIC_API_KEY')
    const request=cachedBody(body)
    const effort=effortLevel(body.output_config?.effort??this.options.effort)
    if(effort)request.output_config={...body.output_config,effort}
    request.max_tokens=outputLimit(body.max_tokens===undefined?this.options.maxTokens:body.max_tokens)
    let stream=this.options.stream!==false,attempt=0
    for(;;){
      const model=ctx.model||this.model
      const payload={...request,model,stream}
      const headers:Record<string,string>={'x-api-key':this.#key,'anthropic-version':'2023-06-01','content-type':'application/json'}
      if(this.options.betas?.length)headers['anthropic-beta']=this.options.betas.join(',')
      try{
        const res=await fetch(this.baseURL+'/v1/messages',{method:'POST',redirect:'error',
          headers,
          body:JSON.stringify(payload),signal:modelRequestSignal(this.options.timeout,ctx.signal)})
        if(!res.ok){
          const data=await res.text()
          let parsed
          try{parsed=JSON.parse(data)}catch{parsed=data}
          throw failure(parsed,res.status)
        }
        if(res.headers.get('content-type')?.includes('text/event-stream'))return await streamMessage(res,ctx.event||(()=>{}))
        const msg=await res.json()
        if(msg.error||msg.type==='error'||terminal.test(msg.stop_reason))throw failure(msg)
        return finishMessage(msg)
      }catch(e:any){
        if(ctx.signal?.aborted||noReplay(e))throw e
        if(e.message==='model_blocked'&&this.options.fallbackModel&&model!==this.options.fallbackModel){
          ctx.model=this.options.fallbackModel;continue
        }
        if(e instanceof Incomplete&&stream){stream=false;continue}
        if(!(e.retry||e instanceof TypeError||e.name==='TimeoutError')||attempt>= (this.options.retries??2))throw e
        await wait((this.options.backoffMs??250)*2**attempt++,undefined,{signal:ctx.signal})
      }
    }
  }
}
