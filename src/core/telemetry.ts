import {line} from './shared.ts'
import {safeJSON} from './guardrails.ts'

export const truth=(v:any)=>/^(1|on|yes|true)$/i.test(String(v))
export function logging(e:any=process.env){
  const raw=e.OTEL_LOG_RAW_API_BODIES||''
  return {disabled:['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC','DISABLE_TELEMETRY','DO_NOT_TRACK'].find(k=>truth(e[k])),
    user:truth(e.OTEL_LOG_USER_PROMPTS),assistant:truth(e.OTEL_LOG_ASSISTANT_RESPONSES||e.OTEL_LOG_USER_PROMPTS),
    system:truth(e.OTEL_LOG_SYSTEM_PROMPTS),details:truth(e.OTEL_LOG_TOOL_DETAILS),content:truth(e.OTEL_LOG_TOOL_CONTENT),
    raw:raw.startsWith('file:')?'file':truth(raw)||raw==='inline'?'inline':'disabled',file:raw.slice(5)}
}
export class Telemetry {
  events:any[]=[]
  opt:any
  config:ReturnType<typeof logging>
  constructor(opt:any={},env:any=process.env){this.opt=opt;this.config=logging(env)}
  async log(name:string,fields:any={}){
    const c=this.config
    if(c.disabled)return
    const record:any={name,time:Date.now()}
    for(const [k,v] of Object.entries(fields)){
      if(k==='raw'){
        if(c.raw==='file'&&c.file)line(c.file,JSON.parse(safeJSON(v)))
        if(c.raw!=='inline')continue
      }
      if(['system','details','content'].includes(k)&&!c[k])continue
      record[k]=['user','assistant'].includes(k)&&!c[k]?'<REDACTED>':v
    }
    const safe=JSON.parse(safeJSON(record))
    this.events.push(safe)
    if(this.events.length>(this.opt.maxEvents??1000))this.events.shift()
    if(this.opt.file)line(this.opt.file,safe)
    if(this.opt.otlp){
      const logs=[{timeUnixNano:String(BigInt(record.time)*1000000n),body:{stringValue:JSON.stringify(safe)}}]
      await fetch(this.opt.otlp,{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(3000),
        body:JSON.stringify({resourceLogs:[{scopeLogs:[{logRecords:logs}]}]})})
    }
  }
}
