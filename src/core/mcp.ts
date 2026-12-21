import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {childEnv,positive,type Schema} from './shared.ts'
import {safeJSON,redact} from './guardrails.ts'
import {killTree} from '../tools/shell.ts'

export const mcpLimit=()=>positive(process.env.MAX_MCP_OUTPUT_TOKENS,25000)
const record=(v:any)=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const kinds=new Set(['object','array','string','integer','number','boolean','null'])
function schema(value:any,depth=0):boolean{
  if(depth>32||!record(value))return false
  if(value.type!==undefined){
    const types=Array.isArray(value.type)?value.type:[value.type]
    if(!types.length||types.some((v:any)=>!kinds.has(v)))return false
  }
  if(value.required!==undefined&&(!Array.isArray(value.required)||value.required.some((s:any)=>typeof s!=='string')))return false
  if(value.enum!==undefined&&(!Array.isArray(value.enum)||!value.enum.length))return false
  if(value.properties!==undefined&&(!record(value.properties)||Object.values(value.properties).some(v=>!schema(v,depth+1))))return false
  for(const field of ['items','additionalProperties']){
    const v=value[field]
    if(v!==undefined&&typeof v!=='boolean'&&!schema(v,depth+1))return false
  }
  for(const field of ['oneOf','allOf','anyOf']){
    const v=value[field]
    if(v!==undefined&&(!Array.isArray(v)||!v.length||v.some((item:any)=>!schema(item,depth+1))))return false
  }
  return true
}
function validTool(t:any){
  return record(t)&&typeof t.name==='string'&&/^[\w.-]+$/.test(t.name)&&
    (t.description===undefined||typeof t.description==='string')&&t.inputSchema?.type==='object'&&schema(t.inputSchema)
}
export class MCP {
  config:any
  cwd:string
  proc:any
  id=0
  session=''
  pending=new Map<number,Function>()
  server=''
  connected=false
  connecting?:Promise<Schema[]>
  tools:Schema[]=[]
  onTools?:(tools:Schema[])=>void
  capabilities:any={}
  events:any[]=[]
  onEvent?:(event:any)=>void
  controller=new AbortController()
  constructor(config:any,cwd=process.cwd(),onEvent?:(event:any)=>void){
    this.config=config;this.cwd=cwd;this.onEvent=onEvent
  }
  record(event:any){
    const safe=JSON.parse(safeJSON({server:this.server,...event}))
    if(this.events.length>=64)this.events.shift()
    this.events.push(safe)
    this.onEvent?.(safe)
    if(!this.onEvent&&safe.type==='mcp_warning')console.warn(safe.message)
  }
  warn(message:string){this.record({type:'mcp_warning',message:'MCP '+this.server+': '+message})}
  notification(message:any){
    if(!record(message)||'id' in message||typeof message.method!=='string'||!message.method.startsWith('notifications/'))return false
    const raw=safeJSON(message.params??{})
    this.record({type:'mcp_notification',method:message.method.slice(0,256),
      params:raw.length>4096?{truncated:true,preview:raw.slice(0,4000)}:JSON.parse(raw)})
    return true
  }
  headers(){
    return {...this.config.headers,...(this.session?{'Mcp-Session-Id':this.session}:{})}
  }
  async stream(response:Response,id?:number){
    let buffer='',result:any
    const frame=(piece:string)=>{
      const data=piece.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
      if(!data||data==='[DONE]')return
      let obj
      try{obj=JSON.parse(data)}catch{this.warn('Invalid SSE message');return}
      if(!this.notification(obj)&&id!==undefined&&obj?.id===id)result=obj
    }
    for await(const chunk of response.body!.pipeThrough(new TextDecoderStream())){
      const pieces=(buffer+chunk).split(/\r?\n\r?\n/)
      buffer=pieces.pop()!
      for(const piece of pieces)frame(piece)
      if(result)return result
      if(buffer.length>4*1024*1024)throw Error('MCP SSE frame too large')
    }
    if(buffer)frame(buffer)
    return result
  }
  async subscribe(){
    const signal=this.controller.signal
    try{
      const response=await fetch(this.config.url,{headers:{...this.headers(),accept:'text/event-stream','MCP-Protocol-Version':'2025-03-26'},
        signal,redirect:'error'})
      if(!response.ok||!response.headers.get('content-type')?.includes('text/event-stream')){
        await response.body?.cancel()
        if(![404,405].includes(response.status))this.warn('Event subscription unavailable ('+response.status+')')
        return
      }
      await this.stream(response)
    }catch(e:any){if(!signal.aborted)this.warn('Event stream stopped: '+redact(e.message))}
  }
  async rpc(method:string,params:any={},notify=false){
    this.controller.signal.throwIfAborted()
    const id=++this.id
    const msg=JSON.stringify({jsonrpc:'2.0',...(notify?{}:{id}),method,params})
    let res:any
    if(this.config.url){
      const headers:any={'content-type':'application/json',accept:'application/json, text/event-stream',...this.headers()}
      if(method!=='initialize')headers['MCP-Protocol-Version']='2025-03-26'
      const response=await fetch(this.config.url,{method:'POST',headers,body:msg,redirect:'error',signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(30000)])})
      if(!response.ok)throw Error('MCP HTTP '+response.status)
      this.session=response.headers.get('Mcp-Session-Id')||this.session
      const sse=response.headers.get('content-type')?.includes('text/event-stream')
      if(notify){
        if(sse)void this.stream(response).catch(()=>{})
        else await response.body?.cancel()
        return
      }
      res=sse?await this.stream(response,id):await response.json()
    }else{
      if(!this.proc){
        if(method!=='initialize')throw Error('MCP disconnected')
        const c=this.proc=spawn(this.config.command,this.config.args||[],{cwd:this.cwd,windowsHide:true,
          detached:process.platform!=='win32',env:{...childEnv(),...this.config.env},stdio:['pipe','pipe','ignore']})
        const fail=()=>{
          // An old child's close event must not invalidate a replacement channel.
          if(this.proc!==c)return
          this.proc=undefined
          this.connected=false
          for(const done of this.pending.values())done({error:{message:'MCP disconnected. Request not replayed.'}})
          killTree(c)
          if(c.exitCode===null&&!c.signalCode)c.kill()
        }
        c.on('error',fail);c.on('exit',fail);c.on('close',fail);c.stdin.on('error',fail)
        c.stdout.on('end',fail).on('close',fail).on('error',fail)
        createInterface({input:c.stdout}).on('error',fail).on('line',line=>{
          if(this.proc!==c)return
          try{const m=JSON.parse(line);if(!this.notification(m))this.pending.get(m.id)?.(m)}catch{this.warn('Invalid stdio message')}
        })
      }
      res=await new Promise(resolve=>{
        if(!notify){
          const timer=setTimeout(()=>this.pending.get(id)?.({error:{message:'MCP timeout'}}),30000)
          this.pending.set(id,(r:any)=>{clearTimeout(timer);this.pending.delete(id);resolve(r)})
        }
        this.proc.stdin.write(msg+'\n')
        if(notify)resolve(null)
      })
      if(notify)return
    }
    if(res?.error||res?.id!==id)throw Error(res?.error?.message||'Invalid MCP response')
    return res.result
  }
  async list(server=this.server){
    this.controller.signal.throwIfAborted()
    if(this.connected)return this.tools
    if(this.connecting)return this.connecting
    this.server=server
    this.connecting=this.initialize()
    try{return await this.connecting}
    catch(e){if(this.proc){killTree(this.proc);this.proc=undefined}throw e}
    finally{this.connecting=undefined}
  }
  async pages(field:string){
    const items:any[]=[],seen=new Set()
    let cursor
    do{
      const page=await this.rpc(field+'/list',{cursor})
      if(!Array.isArray(page?.[field]))throw Error('Invalid MCP '+field+' list')
      items.push(...page[field])
      cursor=page.nextCursor
      if(cursor&&(typeof cursor!=='string'||seen.has(cursor)||seen.size>=100))throw Error('Invalid MCP cursor')
      seen.add(cursor)
    }while(cursor)
    return items
  }
  async initialize(){
    const server=this.server
    const init=await this.rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'slim-cc',version:'2.1.351-slim.10'}})
    this.capabilities=init?.capabilities||{}
    await this.rpc('notifications/initialized',{},true)
    const tools:Schema[]=[]
    const supports=Object.keys(this.capabilities)
    // Older servers omit capabilities altogether. Resource-only servers may omit tools.
    if(!supports.length||this.capabilities.tools){
      for(const [index,t] of (await this.pages('tools')).entries()){
        if(!validTool(t)){
          this.warn('Skipped malformed tool schema at index '+index)
          continue
        }
        tools.push({name:'mcp__'+server+'__'+t.name,description:t.description||t.name,input_schema:t.inputSchema,isDeferred:true})
      }
    }
    if(!this.config.url&&!this.proc)throw Error('MCP disconnected')
    this.tools=tools
    this.onTools?.(tools)
    this.connected=true
    if(this.config.url&&this.config.subscribe!==false)void this.subscribe()
    return tools
  }
  async resources(){await this.list();return this.pages('resources')}
  async prompts(){await this.list();return this.pages('prompts')}
  async read(uri:string){await this.list();return this.limit(await this.rpc('resources/read',{uri}))}
  async call(name:string,args:any,validate?:(schema:Schema,args:any)=>void){
    const tools=await this.list()
    const tool=tools.find(t=>t.name==='mcp__'+this.server+'__'+name)
    if(!tool)throw Error('MCP tool unavailable after discovery: '+name)
    validate?.(tool,args)
    return this.limit(await this.rpc('tools/call',{name,arguments:args}))
  }
  limit(r:any){
    const body=JSON.stringify(r),limit=mcpLimit()*4
    if(r.isError)throw Error(body.slice(0,limit))
    return Buffer.byteLength(body)>limit?{truncated:true,preview:Buffer.from(body).subarray(0,limit).toString()}:r
  }
  close(){this.connected=false;this.controller.abort();if(this.proc){killTree(this.proc);this.proc.kill()}}
}
