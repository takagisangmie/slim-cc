import {protectKey} from '../core/guardrails.ts'
import {setTimeout as wait} from 'node:timers/promises'

const terminal = /dlp_request_denied|safety_monitor_blocked|tool_history_mismatch/
export const noReplay=(e:any)=>terminal.test(String(e))
export function failure(data:any,status=0){
  const body=JSON.stringify(data)
  const code=body.match(terminal)?.[0] || body.match(/model_blocked/)?.[0] || data?.error?.type || 'http_'+status
  return Object.assign(new Error(String(code)),{retry:[429,529,500,502,503,504].includes(status)||['overloaded_error','rate_limit_error'].includes(code)})
}
export class Incomplete extends Error {}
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
        if(args.get(i))try{b.input=JSON.parse(args.get(i)!)}catch{throw new Incomplete()}
        done.set(i,b);blocks.delete(i);break
      }
      case 'message_delta': if(msg)Object.assign(msg,d,{usage:{...msg.usage,...x.usage}});break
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
  if(!msg||!done.size||blocks.size||!stop)throw new Incomplete()
  if(terminal.test(msg.stop_reason))throw failure(msg)
  msg.content=[...done].sort(([a],[b])=>a-b).map(([,b])=>b)
  return msg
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
    let stream=this.options.stream!==false,attempt=0
    for(;;){
      const model=ctx.model||this.model
      const payload={max_tokens:8192,...body,model,stream}
      try{
        const res=await fetch(this.baseURL+'/v1/messages',{method:'POST',redirect:'error',
          headers:{'x-api-key':this.#key,'anthropic-version':'2023-06-01','content-type':'application/json'},
          body:JSON.stringify(payload),signal:AbortSignal.any([AbortSignal.timeout(this.options.timeout||120000),...(ctx.signal?[ctx.signal]:[])])})
        if(!res.ok){
          const data=await res.text()
          let parsed
          try{parsed=JSON.parse(data)}catch{parsed=data}
          throw failure(parsed,res.status)
        }
        if(res.headers.get('content-type')?.includes('text/event-stream'))return await streamMessage(res,ctx.event||(()=>{}))
        const msg=await res.json()
        if(msg.error||msg.type==='error'||terminal.test(msg.stop_reason))throw failure(msg)
        if(!msg.content?.length)throw new Incomplete('empty_response')
        return msg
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
