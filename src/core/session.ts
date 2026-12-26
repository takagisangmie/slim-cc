import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {changeSummary} from './diff.ts'
import {atomicWrite,canonical,inside,omitImage,line,read,save,sha,type Message} from './shared.ts'

function rows(data:string){
  return data.split('\n').filter(Boolean).map(s=>JSON.parse(s))
}
export function projectStateRoot(cwd:string,home=os.homedir(),scope:'projects'|'worktrees'='projects'){
  const root=path.join(canonical(home),'.claude-clone',scope,sha(canonical(cwd)).slice(0,16))
  if(canonical(root)!==root)throw Error('unsafe state path')
  return root
}
function indexedSessions(root:string){
  const index=path.join(root,'resume-head.jsonl')
  if(canonical(index)!==index)throw Error('unsafe session index')
  const latest=new Map<string,any>()
  for(const {id,at,mode,model,parent,name} of rows(read(index))){
    if(!/^[a-f0-9-]{36}$/.test(id)||!Number.isFinite(at))continue
    latest.delete(id)
    latest.set(id,{id,at:new Date(at).toISOString(),mode:mode||'default',model,parent,...(name?{name}:{})})
  }
  return [...latest.values()].reverse().filter(r=>fs.existsSync(path.join(root,r.id,'history.jsonl')))
}

export function sessions(cwd:string){
  const current=indexedSessions(projectStateRoot(cwd))
  const legacy=path.join(canonical(cwd),'.clone')
  if(!fs.existsSync(path.join(legacy,'resume-head.jsonl')))return current
  const known=new Set(current.map(r=>r.id))
  return current.concat(indexedSessions(legacy).filter(r=>!known.has(r.id)))
}

export class Session {
  id:string
  root:string
  dir:string
  cwd:string
  persistent:boolean
  messages:Message[]=[]
  discoveredTools=new Set<string>()
  checkpoints:any[]=[]
  active=false
  state:{mode?:string,model?:string,parent?:string,name?:string}={}
  resumed=false
  child=false
  live=false
  saveWarning=''
  goal?:string
  private lease=''
  attach(){
    if(!this.persistent||this.child||this.live)return
    this.live=true
    try{
      if(!fs.existsSync(this.dir))return
      for(const file of fs.readdirSync(this.dir)){
        const pid=file.match(/^active-(\d+)$/)?.[1]
        if(!pid||Number(pid)===process.pid)continue
        try{process.kill(Number(pid),0)}catch{continue}
        console.error('Warning: session '+this.id+' is open in another terminal. Live changes are not shared.')
        break
      }
      this.markActive()
    }catch(e){this.failedSave(e)}
  }
  private markActive(){
    if(!this.live||this.lease)return
    this.lease=path.join(this.dir,'active-'+process.pid)
    save(this.lease,'')
  }
  detach(){
    if(this.lease)try{fs.rmSync(this.lease,{force:true})}catch{}
    this.lease=''
    this.live=false
  }
  claim(){
    if(!this.live||!this.persistent||this.child)return
    try{this.markActive();save(path.join(this.dir,'scheduler-owner'),String(process.pid))}
    catch(e){this.failedSave(e)}
  }
  ownsTimers(){
    if(!this.live||!this.persistent)return true
    try{return read(path.join(this.dir,'scheduler-owner'))===String(process.pid)}
    catch(e){this.failedSave(e);return false}
  }
  failedSave(e:any){
    if(this.saveWarning)return
    this.saveWarning='Could not save session in '+this.dir+' ('+(e.code||'storage error')+'). Check folder permissions and links. Continuing in memory.'
    console.error('Warning: '+this.saveWarning)
    this.persistent=false
  }
  setGoal(goal?:string){
    if(goal&&[...goal].length>8000)throw Error('Goal exceeds 8000 characters')
    this.goal=goal
    this.record({type:'goal',goal})
  }
  readFileState=new Map<string,any>()
  constructor(opts:any={}){
    this.cwd=canonical(opts.cwd||process.cwd())
    this.persistent=!opts.noSessionPersistence
    try{this.root=projectStateRoot(this.cwd)}
    catch(e:any){
      // Never follow a substituted state directory or migrate a resume into it.
      if(opts.resume||opts.continue||opts.forkSession)throw e
      this.dir=path.join(os.homedir(),'.claude-clone','projects',sha(this.cwd).slice(0,16))
      if(this.persistent)this.failedSave(e)
      this.root=path.join(os.tmpdir(),'slim-cc-unsaved-'+randomUUID())
    }
    this.child=!!opts.depth
    const rawResume=opts.resume
    const resolvedResume=rawResume&&!/^[a-f0-9-]{36}$/.test(rawResume)?sessions(this.cwd).find(r=>r.name===rawResume)?.id:rawResume
    if(rawResume&&!resolvedResume)throw Error('unknown session')
    const id=resolvedResume||(opts.continue||opts.forkSession?sessions(this.cwd)[0]?.id:null)
    if((opts.continue||opts.forkSession)&&!id)throw Error('No session to continue')
    if(id){
      if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid session id')
      const file=path.join(this.root,id,'history.jsonl')
      if(canonical(file)!==file)throw Error('unsafe history path')
      this.resumed=true
      // Read older projects in place. Only a persistent resume migrates the selected log.
      const source=fs.existsSync(file)?file:path.join(this.cwd,'.clone',id,'history.jsonl')
      if(canonical(source)!==source)throw Error('unsafe history path')
      const data=read(source),history=rows(data)
      if(!history.length)throw Error('unknown session')
      for(const r of history){
        if(r.type==='goal')this.goal=r.goal
        if(r.type==='state')this.state={mode:r.mode,model:r.model,parent:r.parent,...(r.name?{name:r.name}:{})}
        if(r.type==='reset')this.messages=r.messages
        if(r.type==='append')this.messages.push(...r.messages)
        if(!opts.forkSession){
          if(r.type==='turn')this.capture(r.mode)
          if(r.type==='snapshot'){
            if(!r.grouped||!this.checkpoints.length)this.capture()
            this.checkpoints.at(-1).files.push(r)
          }
          if(r.type==='rewind')this.checkpoints.splice(-(r.count||1))
          if(r.type==='clear')this.checkpoints=[]
        }
        if(r.tools)this.discoveredTools=new Set(r.tools)
      }
      if(source!==file&&this.persistent&&!opts.forkSession){
        fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
        fs.writeFileSync(file,data.trimEnd()+'\n',{flag:'wx',mode:0o600})
        line(path.join(this.root,'resume-head.jsonl'),{id,at:Date.now(),...this.state})
      }
    }
    if(!id&&opts.sessionId&&!/^[a-f0-9-]{36}$/.test(opts.sessionId))throw Error('invalid session id')
    this.id=id||opts.sessionId||randomUUID()
    this.dir=path.join(this.root,this.id)
    if(!id&&opts.sessionName)this.state.name=opts.sessionName
    if(opts.forkSession&&id)this.branch(id,opts.sessionName)
  }
  branch(parent=this.id,name?:string){
    this.startSession({...this.state,parent,...(name?{name}:{})},this.messages.slice())
  }
  private startSession(state:Session['state'],messages:Message[]){
    const live=this.live
    this.detach()
    this.id=randomUUID()
    this.dir=path.join(this.root,this.id)
    this.state=state
    this.active=false
    this.checkpoints=[]
    this.readFileState.clear()
    this.record({type:'state',...this.state})
    if(this.goal)this.record({type:'goal',goal:this.goal})
    this.reset(messages)
    if(live){this.attach();this.claim()}
  }
  saveState(mode:string,model:string,name=this.state.name){
    if(mode===this.state.mode&&model===this.state.model&&name===this.state.name)return
    this.state={...this.state,mode,model,...(name?{name}:{})}
    this.record({type:'state',...this.state})
  }
  record(r:any){
    if(!this.persistent)return
    try{
      const history=path.join(this.dir,'history.jsonl'),index=path.join(this.root,'resume-head.jsonl')
      if(canonical(history)!==history||canonical(index)!==index)throw Error('unsafe session path')
      save(history,JSON.stringify(r,omitImage)+'\n',true)
      if(!this.child)line(index,{id:this.id,at:Date.now(),...this.state})
      this.markActive()
    }catch(e){this.failedSave(e)}
  }
  append(...messages:Message[]){
    this.messages.push(...messages)
    this.record({type:'append',messages,tools:[...this.discoveredTools]})
  }
  reset(messages:Message[]){
    this.messages=messages
    this.record({type:'reset',messages,tools:[...this.discoveredTools]})
  }
  capture(mode=this.state.mode){
    this.checkpoints.push({history:this.messages,length:this.messages.length,files:[],mode,tools:[...this.discoveredTools]})
  }
  beginTurn(){
    this.capture()
    this.active=true
    this.record({type:'turn',mode:this.state.mode})
    this.claim()
  }
  snapshot(file:string,next:string){
    const files=this.active?this.checkpoints.at(-1).files:[]
    // Rewind needs one pre-turn image per file and the latest post-write hash.
    const seen=files.some((entry:any)=>entry.file===file)
    const r={type:'snapshot',grouped:this.active,file,after:sha(next),
      bytes:seen?undefined:fs.existsSync(file)?fs.readFileSync(file).toString('base64'):null}
    // Publish the preimage only after the staged rename succeeds.
    return ()=>{
      if(!this.active)this.capture()
      this.checkpoints.at(-1).files.push(r)
      this.record(r)
    }
  }
  changes(roots:string[],count:number){
    const changes=new Map<string,any>()
    for(const point of this.checkpoints.slice(-count))for(const r of point.files){
      if(canonical(r.file)!==r.file||!roots.some(root=>inside(root,r.file))||inside(this.root,r.file)||inside(path.join(this.cwd,'.clone'),r.file))
        throw Error('unsafe rewind')
      const first=changes.get(r.file)??{file:r.file,bytes:r.bytes}
      first.after=r.grouped?r.after:undefined
      changes.set(r.file,first)
    }
    return [...changes.values()]
  }
  diff(roots=[this.cwd]){
    return this.changes(roots,this.checkpoints.length).flatMap(r=>{
      const before=r.bytes===null?'':Buffer.from(r.bytes,'base64').toString()
      const after=read(r.file)
      if(before===after&&(r.bytes!==null||!fs.existsSync(r.file)))return []
      const patch=changeSummary(before,after)
      return [path.relative(this.cwd,r.file)+' '+patch.summary+'\n'+patch.diff]
    }).join('\n')
  }
  rewind(roots:string[]|number=[this.cwd],count=1){
    if(typeof roots==='number'){count=roots;roots=[this.cwd]}
    if(!Number.isSafeInteger(count)||count<1||count>this.checkpoints.length)throw Error('No checkpoint for that turn count')
    const point=this.checkpoints.at(-count)
    const changes=this.changes(roots,count)
    for(const r of changes){
      if(r.after&&(!fs.existsSync(r.file)||sha(fs.readFileSync(r.file))!==r.after))throw Error('stale_read: external change to '+r.file)
    }
    for(const r of changes){
      if(r.bytes===null)fs.rmSync(r.file,{force:true})
      else atomicWrite(r.file,Buffer.from(r.bytes,'base64'))
    }
    this.checkpoints.splice(-count)
    this.discoveredTools=new Set(point.tools)
    this.readFileState.clear()
    this.record({type:'rewind',count})
    this.reset(point.history.slice(0,point.length))
    return {turns:count,files:changes.map(r=>r.file)}
  }
  clear(){
    this.goal=undefined
    this.resumed=false
    this.discoveredTools.clear()
    const {mode,model}=this.state
    this.startSession({mode,model},[])
  }
  memory(){return read(path.join(this.root,'MEMORY.md'))}
  remember(note:string){
    if(this.persistent&&note)try{save(path.join(this.root,'MEMORY.md'),'- '+note.replace(/\s+/g,' ')+'\n',true)}catch(e){this.failedSave(e)}
  }
}
