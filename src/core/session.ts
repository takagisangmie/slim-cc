import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {canonical,inside,line,read,save,type Message} from './shared.ts'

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
  snapshots:any[]=[]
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
        if(r.type==='snapshot'&&!opts.forkSession)this.snapshots.push(r)
        if(r.type==='rewind')this.snapshots.pop()
        if(r.tools)this.discoveredTools=new Set(r.tools)
      }
    }
    this.id=id&&!opts.forkSession?id:randomUUID()
    this.dir=path.join(this.root,this.id)
    if(opts.forkSession&&id)this.reset(this.messages)
  }
  record(r:any){
    if(!this.persistent)return
    line(path.join(this.dir,'history.jsonl'),r)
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
  snapshot(file:string){
    const r={type:'snapshot',file,bytes:fs.existsSync(file)?fs.readFileSync(file).toString('base64'):null}
    this.snapshots.push(r)
    this.record(r)
  }
  rewind(roots=[this.cwd]){
    const r=this.snapshots.at(-1)
    if(!r)throw Error('No snapshot')
    if(!roots.some(root=>inside(root,canonical(r.file)))||canonical(r.file)!==r.file||inside(this.root,r.file))throw Error('unsafe rewind')
    if(r.bytes===null)fs.rmSync(r.file,{force:true})
    else fs.writeFileSync(r.file,Buffer.from(r.bytes,'base64'))
    this.snapshots.pop()
    this.readFileState.delete(r.file)
    this.record({type:'rewind'})
    return r.file
  }
  memory(){return read(path.join(this.root,'MEMORY.md'))}
  remember(note:string){
    if(this.persistent&&note)save(path.join(this.root,'MEMORY.md'),'- '+note.replace(/\s+/g,' ')+'\n',true)
  }
}
