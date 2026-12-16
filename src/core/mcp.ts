import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {childEnv,positive,type Schema} from './shared.ts'
import {killTree} from '../tools/shell.ts'

export const mcpLimit=()=>positive(process.env.MAX_MCP_OUTPUT_TOKENS,25000)
export class MCP {
  config:any
  cwd:string
  proc:any
  id=0
  session=''
  pending=new Map<number,Function>()
  constructor(config:any,cwd=process.cwd()){this.config=config;this.cwd=cwd}
  async rpc(method:string,params:any={},notify=false){
    const id=++this.id
    const msg=JSON.stringify({jsonrpc:'2.0',...(notify?{}:{id}),method,params})
    let res:any
    if(this.config.url){
      const headers:any={'content-type':'application/json',accept:'application/json, text/event-stream',...this.config.headers}
      if(this.session)headers['Mcp-Session-Id']=this.session
      if(method!=='initialize')headers['MCP-Protocol-Version']='2025-03-26'
      const response=await fetch(this.config.url,{method:'POST',headers,body:msg,signal:AbortSignal.timeout(30000)})
      if(!response.ok)throw Error('MCP HTTP '+response.status)
      this.session=response.headers.get('Mcp-Session-Id')||this.session
      if(notify){await response.body?.cancel();return}
      if(response.headers.get('content-type')?.includes('text/event-stream')){
        let buf=''
        outer:for await(const b of response.body!.pipeThrough(new TextDecoderStream())){
          const lines=(buf+b).split(/\r?\n/)
          buf=lines.pop()!
          for(const l of lines)if(l.startsWith('data:')){
            const obj=JSON.parse(l.slice(5))
            if(obj.id===id){res=obj;break outer}
          }
        }
      }else res=await response.json()
    }else{
      if(!this.proc){
        const c=this.proc=spawn(this.config.command,this.config.args||[],{cwd:this.cwd,windowsHide:true,
          detached:process.platform!=='win32',env:{...childEnv(),...this.config.env},stdio:['pipe','pipe','ignore']})
        const fail=()=>{for(const done of this.pending.values())done({error:{message:'MCP disconnected'}})}
        c.on('error',fail);c.on('close',fail);c.stdin.on('error',fail)
        createInterface({input:c.stdout}).on('line',line=>{
          try{const m=JSON.parse(line);this.pending.get(m.id)?.(m)}catch{}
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
  async list(server:string){
    await this.rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'claude-code-clone',version:'2.1.347'}})
    await this.rpc('notifications/initialized',{},true)
    const tools:Schema[]=[]
    let cursor
    do{
      const page=await this.rpc('tools/list',{cursor})
      for(const t of page.tools)tools.push({name:'mcp__'+server+'__'+t.name,description:t.description||t.name,input_schema:t.inputSchema,isDeferred:true})
      cursor=page.nextCursor
    }while(cursor)
    return tools
  }
  async call(name:string,args:any){
    const r=await this.rpc('tools/call',{name,arguments:args})
    const body=JSON.stringify(r),limit=mcpLimit()*4
    if(r.isError)throw Error(body.slice(0,limit))
    return Buffer.byteLength(body)>limit?{truncated:true,preview:Buffer.from(body).subarray(0,limit).toString()}:r
  }
  close(){if(this.proc)killTree(this.proc)}
}
