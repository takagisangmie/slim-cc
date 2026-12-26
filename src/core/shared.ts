import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'

// The SEA linker supplies this lexical binding only inside its bundle.
declare const __prompts:Readonly<Record<string,string>>
export function template(name:string){
  if(typeof __prompts!=='undefined'){
    if(!Object.hasOwn(__prompts,name))throw Error('Missing bundled prompt '+name)
    return __prompts[name].trim()
  }
  return fs.readFileSync(new URL('../../prompts/'+name, import.meta.url),'utf8').trim()
}

// Resolve explicit PATH entries only. Windows spawn also searches the cwd.
export function available(p:string|undefined):p is string{
  try{
    if(!p||!path.isAbsolute(p)||!fs.statSync(p).isFile())return false
    if(process.platform!=='win32')fs.accessSync(p,fs.constants.X_OK)
    return true
  }
  catch{return false} // missing tools and inaccessible Windows App aliases
}
export function executable(name:string,env=process.env){
  const filename=process.platform==='win32'?name+'.exe':name
  const dirs=(env.PATH??(process.platform==='win32'?env.Path:undefined)??'').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(d=>path.isAbsolute(d))
  return dirs.map(d=>path.join(d,filename)).find(available)
}
export const labels = JSON.parse(template('reminders.json'))
export const sha = (data:string|Buffer) => createHash('sha256').update(data).digest('hex')
export const positive = (v:any,d:number) => Number.isSafeInteger(+v) && +v>0 ? +v : d
export function modelIdleMs(timeout?:number){
  const fallback=600000
  const ms=positive(timeout??process.env.CLAUDE_HTTP_TIMEOUT_MS,fallback)
  // Larger delays overflow Node's timer range and fire almost immediately.
  return ms<=0x7fffffff?ms:fallback
}
export function modelRequestSignal(timeout?:number,caller?:AbortSignal){
  const ms=modelIdleMs(timeout),idle=new AbortController()
  const signal=caller?AbortSignal.any([caller,idle.signal]):idle.signal
  const timer=setTimeout(()=>idle.abort(new DOMException('Model stream idle for '+ms+' ms','TimeoutError')),ms)
  timer.unref()
  // Refresh one timer per attempt, never one timer per token or heartbeat.
  return {signal,activity:()=>{if(!signal.aborted)timer.refresh()},close:()=>clearTimeout(timer)}
}
export function effortLevel(value:any=process.env.CLAUDE_EFFORT??process.env.CLAUDE_CODE_EFFORT_LEVEL){
  if(value!==undefined&&!['low','medium','high','xhigh','max'].includes(value))throw Error('Invalid --effort / CLAUDE_EFFORT (low, medium, high, xhigh or max)')
  return value
}
export function outputLimit(value:unknown=process.env.CLAUDE_MAX_TOKENS??131072){
  const n=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value
  if(typeof n!=='number'||!Number.isSafeInteger(n)||n<=0)
    throw Error('Invalid --max-tokens / CLAUDE_MAX_TOKENS / maxTokens (expected a positive integer)')
  return n
}
export function omitImage(_field:string,v:any){
  return v?.type==='image'&&v.source?.type==='base64'?{type:'text',text:'[Image omitted: '+v.source.media_type+']'}:v
}
export function tokens(obj:any){
  let images=0
  const raw=JSON.stringify(obj,(key,v)=>{
    const safe=omitImage(key,v)
    if(safe!==v)images++
    return safe
  })
  return Math.ceil(Buffer.byteLength(raw)/4)+images*1600
}
export function canonical(p:string):string {
  p=path.resolve(p)
  try { return fs.realpathSync.native(p) }
  catch(e:any){
    if(path.dirname(p)===p) throw e
    if(e.code==='ENOENT'){
      if(fs.lstatSync(p,{throwIfNoEntry:false})) throw e
      return path.join(canonical(path.dirname(p)),path.basename(p))
    }
    if(e.code==='ENOTDIR') return path.join(canonical(path.dirname(p)),path.basename(p))
    throw e
  }
}
export function inside(root:string,p:string){
  const r=path.relative(root,p)
  return !path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep)
}
export function atomicWrite(file:string,value:string|Buffer,beforeCommit?:()=>void|(()=>void)){
  const temp=path.join(path.dirname(file),'.slim-'+randomUUID()+'.tmp')
  const old=fs.lstatSync(file,{throwIfNoEntry:false})
  if(old&&!old.isFile())throw Error('Expected a regular file: '+file)
  if(old)fs.accessSync(file,fs.constants.W_OK)
  try{
    fs.writeFileSync(temp,value,{flag:'wx',mode:0o600,flush:true})
    if(old&&process.platform!=='win32')fs.chmodSync(temp,old.mode&0o777)
    if(fs.statSync(temp).size!==Buffer.byteLength(value))throw Error('Incomplete save: '+file)
    const committed=beforeCommit?.()
    fs.renameSync(temp,file)
    if(typeof committed==='function')committed()
  }finally{fs.rmSync(temp,{force:true})}
}
export function save(file:string,value:string,append=false){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  if(append)fs.writeFileSync(file,value,{flag:'a',mode:0o600})
  else atomicWrite(file,value)
}
// Keep the last good backup intact. Never replace a damaged file with unvalidated JSON.
export function readConfig(file:string,optional=true,validate:(data:any)=>boolean=()=>true){
  file=path.resolve(file)
  if(optional&&!fs.existsSync(file))return {}
  const parse=(raw:string)=>{
    const data=JSON.parse(raw.replace(/^\uFEFF/,''))
    if(!data||Array.isArray(data)||typeof data!=='object'||!validate(data))throw Error('Invalid configuration')
    return data
  }
  const raw=fs.readFileSync(file,'utf8')
  try{return parse(raw)}catch{
    const backup=file+'.bak'
    if(process.env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP!=='1'||!fs.existsSync(backup)||
        canonical(file)!==file||canonical(backup)!==backup||!fs.lstatSync(backup).isFile()){
      throw Error('Invalid configuration file: '+file)
    }
    const content=fs.readFileSync(backup,'utf8')
    let data
    try{data=parse(content)}catch{throw Error('Invalid configuration backup: '+backup)}
    const temp=file+'.'+randomUUID()
    try{
      fs.writeFileSync(temp,content,{flag:'wx',mode:0o600})
      if(process.platform!=='win32')fs.chmodSync(temp,0o600)
      fs.renameSync(temp,file)
    }finally{fs.rmSync(temp,{force:true})}
    return data
  }
}
export const line = (file:string,obj:any)=> save(file,JSON.stringify(obj)+'\n',true)
export const read = (p:string)=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):''
export const childEnv = ()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|windir|TEMP|TMP|TMPDIR|COMSPEC|LANG|TERM|ProgramFiles|PSModulePath|HOME|USERPROFILE)$/i.test(k)))
export type Message = {role:'user'|'assistant', content:any[]}
export type Schema = {name:string,description:string,input_schema:any,isDeferred?:boolean}
