import {setTimeout as wait} from 'node:timers/promises'
import {randomUUID} from 'node:crypto'
import {modelRequestSignal} from '../core/shared.ts'
import {modelName} from '../core/models.ts'

// Direct SDK-style calls may not have a Loop. Keep one fallback for the run.
const runId=randomUUID()
function conversationId(value:unknown){
  const id=typeof value==='string'?value.replace(/[^\x20-\x7e]/g,'').trim().slice(0,256).trimEnd():''
  return !id||/^(null|undefined)$/i.test(id)?runId:id
}

const terminal=/dlp_request_denied|safety_monitor_blocked|tool_history_mismatch|content_filter(?:ed)?/
const transient=new Set(['overloaded_error','rate_limit_error','api_error','server_error','internal_error','stream_error','empty_response'])
const network=/^(?:ERR_STREAM_PREMATURE_CLOSE|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+)$/
export function noReplay(error:any){
  for(let e=error,depth=0;e!=null&&depth<8;e=e.cause,depth++){
    if(terminal.test(String(e))||terminal.test(e.code))return true
  }
  return false
}
export function failure(data:any,status=0){
  const body=JSON.stringify(data)??''
  const detail=data?.error??data
  const codes=[detail?.type,detail?.code,data?.code]
  // Preserve the context signal for Loop's one compact-and-retry path, even
  // when a gateway wraps it in invalid_request_error. Never echo raw bodies.
  const code=body.match(terminal)?.[0]||(/does not support (?:image|vision)|images? (?:are )?not supported|unsupported image input/i.test(body)?'image_input_unsupported':undefined)||
    (/invalid (?:base64 )?image|corrupt(?:ed)? (?:png|image)|could not process image/i.test(body)?'invalid_image':undefined)||
    body.match(/model_blocked/)?.[0]||
    (/prompt is too long|context_length_exceeded|maximum context length/i.test(body)?'context_length_exceeded':undefined)||
    codes.find(c=>transient.has(c))||codes.find(c=>c&&c!=='error')||'http_'+status
  const imagePath=code==='invalid_image'?body.match(/(?:messages|input)[.\[](\d+)\]?[.]content[.\[](\d+)\]?(?:[.]content[.\[](\d+))?/)?.slice(1).filter(Boolean).map(Number):undefined
  return Object.assign(Error(String(code)),{imagePath,retry:code!=='context_length_exceeded'&&
    ([429,529,500,502,503,504].includes(status)||transient.has(code))})
}
export class Incomplete extends Error {
  constructor(message='Incomplete model stream'){super(message)}
}
function retryable(error:any){
  if(error instanceof Incomplete||error?.retry||error?.name==='TimeoutError')return true
  for(let e=error,depth=0;e!=null&&depth<8;e=e.cause,depth++){
    if(network.test(e.code)||network.test(e.message)||transient.has(e.code))return true
  }
  return error instanceof TypeError&&/fetch failed|terminated|network error/i.test(error.message)
}

export async function modelJSON(res:Response){
  const raw=await res.text()
  if(!raw.trim())throw new Incomplete('empty_response')
  try{return JSON.parse(raw)}
  catch{if(terminal.test(raw))throw failure(raw);throw new Incomplete('Invalid model JSON')}
}

type Parser=(res:Response,event:(x:any)=>void,activity:()=>void)=>Promise<any>

// The response reader belongs to the attempt. Discard partial parser state on
// retry and keep the requested wire format, including for large generations.
export async function sendModel(opts:any,ctx:any,defaultModel:string,url:string,headers:Record<string,string>,request:any,parse:Parser){
  const id=conversationId(ctx.sessionId??ctx.session?.id??opts.session?.id??opts.sessionId)
  headers={...headers,'X-Claude-Code-Session-Id':id}
  const fallbacks=[opts.fallbackModel].flat().filter(m=>typeof m==='string'&&m.trim()).map(m=>modelName(m,opts))
  const attempted=new Set<string>()
  const retries=Number.isSafeInteger(opts.retries)&&opts.retries>=0?opts.retries:3
  for(let attempt=0;;){
    ctx.signal?.throwIfAborted()
    const model=ctx.model||defaultModel
    attempted.add(model)
    const body=JSON.stringify({...request,model,stream:opts.stream!==false})
    const idle=modelRequestSignal(opts.timeout,ctx.signal)
    let error:any
    try{
      const res=await fetch(url,{method:'POST',redirect:'error',headers,body,signal:idle.signal})
      if(!res.ok){
        const raw=await res.text()
        let data
        try{data=JSON.parse(raw)}catch{data=raw}
        throw failure(data,res.status)
      }
      if(!res.body)throw new Incomplete('empty_response')
      const result=await parse(res,ctx.event??(()=>{}),idle.activity)
      idle.signal.throwIfAborted()
      return result
    }catch(e:any){
      if(noReplay(e))throw e
      ctx.signal?.throwIfAborted()
      // Some fetch implementations surface body cancellation as AbortError.
      error=idle.signal.aborted?idle.signal.reason:e
    }finally{idle.close()}
    const next=fallbacks.find(m=>!attempted.has(m))
    if(['model_blocked','model_not_found'].includes(error?.message)&&next){
      ctx.model=next
      ctx.onRetry?.({model:ctx.model,reason:'fallback_model'})
      continue
    }
    if(attempt>=retries||!retryable(error))throw error
    const delay=Math.min(30000,(opts.backoffMs??250)*2**attempt++)
    ctx.onRetry?.({attempt,delay,reason:error instanceof Incomplete?'incomplete':error.name})
    await wait(delay,undefined,{signal:ctx.signal})
  }
}
