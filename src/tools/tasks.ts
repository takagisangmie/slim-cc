import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {childEnv,canonical,inside,executable} from '../core/shared.ts'

export const agents=['general-purpose','Explore','Plan','fork']
export class TaskGraph {
  tasks=new Map<string,any>()
  todos:any[]=[]
  run(name:string,i:any){
    if(name==='TodoWrite')return this.todos=i.todos
    if(name==='TaskList')return [...this.tasks.values()]
    const create=name==='TaskCreate'
    const id=create?String(this.tasks.size+1):i.taskId
    const t=create?{id,status:'pending',blocks:[],blockedBy:[]}:this.tasks.get(id)
    if(!t)throw Error('Unknown task')
    if(name==='TaskGet')return t
    const graph=structuredClone(this.tasks)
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
  // The destination is beneath .clone in the original tree. Prune before
  // descending and never follow junctions or symbolic links out of the tree.
  for(const entry of fs.readdirSync(src,{withFileTypes:true})){
    if(entry.isSymbolicLink()||['.git','.clone','.claude-clone'].includes(entry.name.toLowerCase()))continue
    const from=path.join(src,entry.name),to=path.join(dest,entry.name)
    if(entry.isDirectory())copyProject(from,to)
    else if(entry.isFile())fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL)
  }
}
export function worktree(cwd:string,dir:string,options:any={}){
  const id=options.name||'agent-'+randomUUID()
  if(!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/.test(id)||id.endsWith('.'))throw Error('Invalid worktree name')
  const baseRef=options.baseRef||'head'
  if(!['fresh','head'].includes(baseRef))throw Error('Invalid worktree.baseRef')
  const dest=path.resolve(dir,'worktrees',id)
  const root=path.resolve(cwd,'.clone')
  function verify(){
    if(!inside(root,dest)||canonical(dest)!==dest||path.basename(dest)!==id)throw Error('Invalid isolation destination')
  }
  verify()
  if(fs.existsSync(dest))throw Error('Worktree already exists')
  const binary=options.gitCommand||executable('git')
  const git=(...args:string[])=>options.gitCommand?options.gitCommand(...args):execFileSync(binary!,['-C',cwd,...args],{env:childEnv(),stdio:'pipe',windowsHide:true,encoding:'utf8'})
  let repo=false
  if(binary){
    try{repo=git('rev-parse','--is-inside-work-tree').trim()==='true'}
    catch{ /* No usable repository. Copy the current files instead. */ }
  }
  function remove(){
    verify()
    if(repo)git('worktree','remove','--force',dest)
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
