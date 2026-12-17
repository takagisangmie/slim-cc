import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {changeSummary} from './diff.ts'
import {canonical,inside,omitImage,line,read,save,sha,type Message} from './shared.ts'

function rows(file:string){
  return read(file).split('\n').filter(Boolean).map(s=>JSON.parse(s))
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
  readFileState=new Map<string,any>()
  constructor(opts:any={}){
    this.cwd=canonical(opts.cwd||process.cwd())
    this.root=path.join(this.cwd,'.clone')
    if(canonical(this.root)!==this.root)throw Error('unsafe state path')
    this.persistent=!opts.noSessionPersistence
    const id=opts.resume||(opts.continue?rows(path.join(this.root,'resume-head.jsonl')).at(-1)?.id:null)
    if(opts.continue&&!id)throw Error('No session to continue')
    if(id){
      if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid session id')
      const history=rows(path.join(this.root,id,'history.jsonl'))
      if(!history.length)throw Error('unknown session')
      for(const r of history){
        if(r.type==='reset')this.messages=r.messages
        if(r.type==='append')this.messages.push(...r.messages)
        if(!opts.forkSession){
          if(r.type==='turn')this.capture()
          if(r.type==='snapshot'){
            if(!r.grouped||!this.checkpoints.length)this.capture()
            this.checkpoints.at(-1).files.push(r)
          }
          if(r.type==='rewind')this.checkpoints.splice(-(r.count||1))
          if(r.type==='clear')this.checkpoints=[]
        }
        if(r.tools)this.discoveredTools=new Set(r.tools)
      }
    }
    this.id=id&&!opts.forkSession?id:randomUUID()
    this.dir=path.join(this.root,this.id)
    if(opts.forkSession&&id)this.reset(this.messages)
  }
  record(r:any){
    if(!this.persistent)return
    save(path.join(this.dir,'history.jsonl'),JSON.stringify(r,omitImage)+'\n',true)
    line(path.join(this.root,'resume-head.jsonl'),{id:this.id,at:Date.now()})
  }
  append(...messages:Message[]){
    this.messages.push(...messages)
    this.record({type:'append',messages,tools:[...this.discoveredTools]})
  }
  reset(messages:Message[]){
    this.messages=messages
    this.record({type:'reset',messages,tools:[...this.discoveredTools]})
  }
  capture(){
    this.checkpoints.push({history:this.messages,length:this.messages.length,files:[],tools:[...this.discoveredTools]})
  }
  beginTurn(){
    this.capture()
    this.active=true
    this.record({type:'turn'})
  }
  snapshot(file:string,next:string){
    if(!this.active)this.capture()
    const r={type:'snapshot',grouped:this.active,file,after:sha(next),
      bytes:fs.existsSync(file)?fs.readFileSync(file).toString('base64'):null}
    this.checkpoints.at(-1).files.push(r)
    this.record(r)
  }
  changes(roots:string[],count:number){
    const changes=new Map<string,any>()
    for(const point of this.checkpoints.slice(-count))for(const r of point.files){
      if(canonical(r.file)!==r.file||!roots.some(root=>inside(root,r.file))||inside(this.root,r.file))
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
      else fs.writeFileSync(r.file,Buffer.from(r.bytes,'base64'))
    }
    this.checkpoints.splice(-count)
    this.discoveredTools=new Set(point.tools)
    this.readFileState.clear()
    this.record({type:'rewind',count})
    this.reset(point.history.slice(0,point.length))
    return {turns:count,files:changes.map(r=>r.file)}
  }
  clear(){
    this.checkpoints=[]
    this.readFileState.clear()
    this.discoveredTools.clear()
    this.record({type:'clear'})
    this.reset([])
  }
  memory(){return read(path.join(this.root,'MEMORY.md'))}
  remember(note:string){
    if(this.persistent&&note)save(path.join(this.root,'MEMORY.md'),'- '+note.replace(/\s+/g,' ')+'\n',true)
  }
}
