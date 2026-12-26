import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {projectStateRoot} from '../core/session.ts'
import {childEnv,canonical,inside,executable,save,line} from '../core/shared.ts'

export const agents=['general-purpose','Explore','Plan','fork']
const reservedTeammates=new Set(['main','team-lead','user','system'])
export class TeamStore {
  root:string
  teams=new Map<string,any>()
  activeTeam?:string
  constructor(root:string){this.root=root}
  configPath(teamName:string){
    if(!/^[a-zA-Z0-9_-]{1,64}$/.test(teamName))throw Error('Invalid team_name')
    return path.join(this.root,'teams',teamName,'config.json')
  }
  inboxPath(teamName:string,recipient:string){
    const safe=recipient.replace(/[^a-zA-Z0-9_.-]/g,'_')
    return path.join(this.root,'teams',teamName,'inboxes',safe+'.jsonl')
  }
  create(i:any){
    const name=i.team_name
    const cfgPath=this.configPath(name)
    if(this.teams.has(name))return this.teams.get(name)
    const team={name,team_name:name,description:i.description||'',leadAgentId:'team-lead',createdAt:new Date().toISOString(),members:[] as any[]}
    this.teams.set(name,team)
    this.activeTeam=name
    save(cfgPath,JSON.stringify(team,null,2)+'\n')
    return team
  }
  ensure(name:string){
    return this.teams.get(name)||this.create({team_name:name})
  }
  addMember(teamName:string,requestedName:string,info:any){
    if(reservedTeammates.has(requestedName.toLowerCase()))
      throw Error('That teammate name is a reserved name ("main", "team-lead", "user" or "system")')
    const team=this.ensure(teamName)
    let finalName=requestedName.replaceAll('@','-')
    if(team.members.some((m:any)=>m.name===finalName)){
      let n=2
      while(team.members.some((m:any)=>m.name===finalName+'-'+n))n++
      finalName=finalName+'-'+n
    }
    const member={name:finalName,teammate_id:finalName+'@'+teamName,...info}
    team.members.push(member)
    save(this.configPath(teamName),JSON.stringify(team,null,2)+'\n')
    return member
  }
  updateMember(teamName:string,name:string,patch:any){
    const team=this.teams.get(teamName)
    if(!team)return
    const m=team.members.find((x:any)=>x.name===name)
    if(m){Object.assign(m,patch);save(this.configPath(teamName),JSON.stringify(team,null,2)+'\n')}
  }
  writeInbox(teamName:string,recipient:string,msg:any){
    line(this.inboxPath(teamName,recipient),{...msg,at:new Date().toISOString()})
  }
  delete(teamName?:string){
    const name=teamName||this.activeTeam
    if(!name||!this.teams.has(name))throw Error('No active team to delete')
    this.teams.delete(name)
    if(this.activeTeam===name)this.activeTeam=undefined
    const dir=path.join(this.root,'teams',name)
    if(fs.existsSync(dir))fs.rmSync(dir,{recursive:true,force:true,maxRetries:4})
    return {deleted:true,team_name:name}
  }
}
export class TaskGraph {
  tasks=new Map<string,any>()
  todos:any[]=[]
  run(name:string,i:any){
    if(name==='TodoWrite'){
      const oldTodos=this.todos
      this.todos=i.todos
      return {oldTodos,newTodos:this.todos}
    }
    if(name==='TaskList')return [...this.tasks.values()]
    const create=name==='TaskCreate'
    const id=create?String(this.tasks.size+1):i.taskId
    const t=create?{id,status:'pending',blocks:[],blockedBy:[]}:this.tasks.get(id)
    if(!t)throw Error('Unknown task')
    if(name==='TaskGet')return t
    const graph=structuredClone(this.tasks)
    if(name==='TaskUpdate'&&i.status==='deleted'){
      for(const ref of t.blocks)if(graph.has(ref))graph.get(ref).blockedBy=graph.get(ref).blockedBy.filter((x:string)=>x!==id)
      for(const ref of t.blockedBy)if(graph.has(ref))graph.get(ref).blocks=graph.get(ref).blocks.filter((x:string)=>x!==id)
      graph.delete(id)
      this.tasks=graph
      return {...t,status:'deleted'}
    }
    const next={...t,...i,id}
    graph.set(id,next)
    for(const [key,other,add] of [['blocks','blockedBy','addBlocks'],['blockedBy','blocks','addBlockedBy']]){
      next[key]=[...new Set([...(i[key]??t[key]),...(i[add]||[])])]
      for(const ref of t[key])graph.get(ref)[other]=graph.get(ref)[other].filter((x:string)=>x!==id)
      for(const ref of next[key]){
        if(!graph.has(ref))throw Error('Unknown dependency')
        graph.get(ref)[other].push(id)
      }
    }
    const seen=new Set(),visiting=new Set()
    function check(n:string){
      if(visiting.has(n))throw Error('Cyclic dependency')
      if(seen.has(n))return
      visiting.add(n)
      for(const ref of graph.get(n).blockedBy)check(ref)
      visiting.delete(n);seen.add(n)
    }
    check(id)
    if(['in_progress','completed'].includes(next.status)&&next.blockedBy.some((ref:string)=>graph.get(ref).status!=='completed'))throw Error('Task blocked')
    this.tasks=graph
    return next
  }
}
function copyProject(src:string,dest:string){
  fs.mkdirSync(dest,{recursive:true})
  // Skip private state and never follow links out of the tree.
  for(const entry of fs.readdirSync(src,{withFileTypes:true})){
    if(entry.isSymbolicLink()||['.git','.clone','.claude-clone'].includes(entry.name.toLowerCase()))continue
    const from=path.join(src,entry.name),to=path.join(dest,entry.name)
    if(entry.isDirectory())copyProject(from,to)
    else if(entry.isFile())fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL)
  }
}
export function worktree(cwd:string,options:any={}){
  const id=options.name||'agent-'+randomUUID()
  if(!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/.test(id)||id.endsWith('.'))throw Error('Invalid worktree name')
  const baseRef=options.baseRef||'head'
  if(!['fresh','head'].includes(baseRef))throw Error('Invalid worktree.baseRef')
  // A kept worktree may contain user changes, so keep it outside the session purge target.
  const root=projectStateRoot(cwd,undefined,'worktrees')
  const dest=path.resolve(root,id)
  function verify(){
    if(!inside(root,dest)||canonical(dest)!==dest||path.basename(dest)!==id)throw Error('Invalid isolation destination')
  }
  verify()
  if(fs.existsSync(dest))throw Error('Worktree already exists')
  const binary=options.gitCommand||executable('git')
  const git=(...args:string[])=>options.gitCommand?options.gitCommand(...args):execFileSync(binary!,['-C',cwd,...args],{env:childEnv(),stdio:'pipe',windowsHide:true,encoding:'utf8',timeout:60000})
  let repo=false
  if(binary){
    try{repo=git('rev-parse','--is-inside-work-tree').trim()==='true'}
    catch(e:any){
      if(e.code==='ETIMEDOUT'||e.code==='EMFILE')repo=git('rev-parse','--is-inside-work-tree').trim()==='true'
      else if(fs.existsSync(path.join(cwd,'.git')))throw Error('Cannot check repository at '+cwd+'. Check Git configuration and retry.')
    }
  }
  function remove(){
    verify()
    if(repo){
      for(let n=0;;n++){
        try{git('worktree','remove','--force',dest);break}
        catch(e:any){
          if(n>=3||!/(?:lock|busy|temporarily unavailable)/i.test(String(e.stderr||e.message)))throw e
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50*2**n)
        }
      }
    }
    else fs.rmSync(dest,{recursive:true,force:true,maxRetries:4})
  }
  if(repo){
    let head=true
    try{git('rev-parse','--verify','HEAD')}catch{head=false}
    if(head){
      let ref='HEAD'
      if(baseRef==='fresh'){
        git('fetch','origin','HEAD')
        ref=git('rev-parse','--verify','FETCH_HEAD').trim()
        if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref))throw Error('Cannot determine fresh base')
      }
      git('worktree','add','--detach',dest,ref)
    }
    else git('worktree','add','--orphan','-b',id,dest)
  }else{
    try{copyProject(cwd,dest)}catch(e){remove();throw e}
  }
  return {path:dest,backend:repo?'git':'dircopy',remove}
}
