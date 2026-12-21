import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {childEnv,canonical} from '../core/shared.ts'
import {killTree} from './shell.ts'

class LspClient {
  name:string
  config:any
  cwd:string
  proc:any
  id=0
  pending=new Map<number,any>()
  opened=new Set<string>()
  buffer=Buffer.alloc(0)
  ready?:Promise<void>
  constructor(name:string,config:any,cwd:string){this.name=name;this.config=config;this.cwd=cwd}
  send(msg:any){
    const body=Buffer.from(JSON.stringify(msg),'utf8')
    const head=Buffer.from('Content-Length: '+body.length+'\r\n\r\n','ascii')
    this.proc.stdin.write(Buffer.concat([head,body]))
  }
  request(method:string,params:any){
    const id=++this.id
    return new Promise<any>((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('LSP timeout: '+method))},15000)
      timer.unref?.()
      this.pending.set(id,{resolve:(v:any)=>{clearTimeout(timer);resolve(v)},reject:(e:any)=>{clearTimeout(timer);reject(e)}})
      this.send({jsonrpc:'2.0',id,method,params})
    })
  }
  notify(method:string,params:any){
    this.send({jsonrpc:'2.0',method,params})
  }
  onData(chunk:Buffer){
    this.buffer=Buffer.concat([this.buffer,chunk])
    while(true){
      const sep=this.buffer.indexOf('\r\n\r\n')
      if(sep<0)return
      const header=this.buffer.subarray(0,sep).toString('ascii')
      const lenMatch=header.match(/Content-Length:\s*(\d+)/i)
      if(!lenMatch){this.buffer=this.buffer.subarray(sep+4);continue}
      const len=Number(lenMatch[1]),start=sep+4
      if(this.buffer.length<start+len)return
      const payload=this.buffer.subarray(start,start+len).toString('utf8')
      this.buffer=this.buffer.subarray(start+len)
      try{
        const msg=JSON.parse(payload)
        if(msg.id!==undefined&&this.pending.has(msg.id)){
          const p=this.pending.get(msg.id)!
          this.pending.delete(msg.id)
          if(msg.error)p.reject(Error(msg.error.message||'LSP error'))
          else p.resolve(msg.result)
        }
      }catch{}
    }
  }
  async start(){
    if(this.ready)return this.ready
    this.ready=(async()=>{
      const proc=this.proc=spawn(this.config.command,this.config.args||[],{
        cwd:this.cwd,windowsHide:true,detached:process.platform!=='win32',
        env:{...childEnv(),...this.config.env},stdio:['pipe','pipe','ignore']
      })
      const fail=(err?:any)=>{
        for(const p of this.pending.values())p.reject(err||Error('LSP disconnected'))
        this.pending.clear();this.ready=undefined;this.proc=undefined
      }
      proc.on('error',fail);proc.on('exit',()=>fail());proc.stdout.on('data',(d:Buffer)=>this.onData(d))
      await this.request('initialize',{processId:process.pid,rootUri:pathToFileURL(this.cwd).href,capabilities:{}})
      this.notify('initialized',{})
    })()
    return this.ready
  }
  async ensureOpen(filePath:string){
    const uri=pathToFileURL(filePath).href
    if(this.opened.has(uri))return uri
    const ext=path.extname(filePath).toLowerCase()
    const languageId=this.config.extensionToLanguage?.[ext]||ext.slice(1)||'plaintext'
    const text=fs.readFileSync(filePath,'utf8')
    this.notify('textDocument/didOpen',{textDocument:{uri,languageId,version:1,text}})
    this.opened.add(uri)
    return uri
  }
  async close(){
    if(!this.proc)return
    const p=this.proc
    try{this.notify('exit',{})}catch{}
    this.proc=undefined;this.ready=undefined
    for(const q of this.pending.values())q.reject(Error('LSP closed'))
    this.pending.clear()
    try{p.stdin?.destroy();p.stdout?.destroy();p.stderr?.destroy()}catch{}
    killTree(p)
    p.unref?.()
  }
}

export class LSPManager {
  cwd:string
  configs:Record<string,any>
  clients=new Map<string,LspClient>()
  constructor(cwd:string,configs:Record<string,any>={}){this.cwd=cwd;this.configs=configs}
  serverFor(filePath:string){
    const ext=path.extname(filePath).toLowerCase()
    for(const [name,cfg] of Object.entries(this.configs)){
      if(!cfg?.command)continue
      if(!cfg.extensionToLanguage||Object.hasOwn(cfg.extensionToLanguage,ext))return {name,cfg}
    }
    throw Error('No LSP server configured for '+(ext||filePath))
  }
  async run(i:any){
    const filePath=canonical(path.resolve(this.cwd,i.filePath))
    const {name,cfg}=this.serverFor(filePath)
    let client=this.clients.get(name)
    if(!client){client=new LspClient(name,cfg,this.cwd);this.clients.set(name,client)}
    await client.start()
    const uri=await client.ensureOpen(filePath)
    const pos={textDocument:{uri},position:{line:Math.max(0,i.line-1),character:Math.max(0,i.character-1)}}
    let raw:any
    switch(i.operation){
      case 'goToDefinition': raw=await client.request('textDocument/definition',pos);break
      case 'findReferences': raw=await client.request('textDocument/references',{...pos,context:{includeDeclaration:true}});break
      case 'hover': raw=await client.request('textDocument/hover',pos);break
      case 'documentSymbol': raw=await client.request('textDocument/documentSymbol',{textDocument:{uri}});break
      case 'workspaceSymbol': raw=await client.request('workspace/symbol',{query:i.query||''});break
      case 'goToImplementation': raw=await client.request('textDocument/implementation',pos);break
      case 'prepareCallHierarchy': raw=await client.request('textDocument/prepareCallHierarchy',pos);break
      case 'incomingCalls':{
        const items=await client.request('textDocument/prepareCallHierarchy',pos)
        raw=Array.isArray(items)&&items[0]?await client.request('callHierarchy/incomingCalls',{item:items[0]}):[]
        break
      }
      case 'outgoingCalls':{
        const items=await client.request('textDocument/prepareCallHierarchy',pos)
        raw=Array.isArray(items)&&items[0]?await client.request('callHierarchy/outgoingCalls',{item:items[0]}):[]
        break
      }
      default: throw Error('Unknown LSP operation '+i.operation)
    }
    const items=Array.isArray(raw)?raw:raw?[raw]:[]
    return {operation:i.operation,filePath,result:JSON.stringify(raw??null),resultCount:items.length}
  }
  async close(){await Promise.allSettled([...this.clients.values()].map(c=>c.close()))}
}
