import fs from 'node:fs'
import path from 'node:path'
import {sha,canonical,positive} from '../core/shared.ts'
import type {Session} from '../core/session.ts'

export const target=(cwd:string,input:any)=>canonical(path.resolve(cwd,input.file_path??input.path??'.'))
function baseline(file:string,content:string,isPartialView=false){
  const timestamp=Math.floor(fs.statSync(file).mtimeMs)
  return {timestamp,mtimeMs:timestamp,content,contentHash:sha(content),isPartialView}
}
export async function fileTool(s:Session,name:string,i:any){
  const file=target(s.cwd,i)
  if(name==='Read'){
    const before=await fs.promises.stat(file)
    if(!before.isFile())throw Error('Expected a regular file')
    const content=await fs.promises.readFile(file,'utf8')
    const after=await fs.promises.stat(file)
    if(after.mtimeMs!==before.mtimeMs||after.size!==before.size||after.ino!==before.ino)throw Error('stale_read')
    const lines=content.split(/\r?\n/)
    const start=positive(i.offset,1)-1
    const view=lines.slice(start,start+positive(i.limit,lines.length))
    const partial=start>0||view.length<lines.length
    s.readFileState.set(file,{...baseline(file,partial?view.join('\n'):content,partial),offset:start+1,limit:i.limit})
    return {file,content:view.map((l,j)=>(start+j+1)+'\t'+l).join('\n'),isPartialView:partial,totalLines:lines.length}
  }
  let old=''
  if(fs.existsSync(file)){
    const r=s.readFileState.get(file)
    if(!r||r.isPartialView)throw Error('Read it first before writing to it.')
    const newer=Math.floor(fs.statSync(file).mtimeMs)>r.timestamp
    old=fs.readFileSync(file,'utf8')
    if(newer&&(r.contentHash?sha(old)!==r.contentHash:old!==r.content))throw Error('stale_read')
  }else if(name==='Edit'||s.readFileState.has(file))throw Error('stale_read: file missing')
  let next=i.content,count=1
  if(name==='Edit'){
    if(!i.old_string||i.old_string===i.new_string)throw Error('Expected a nonempty change')
    const parts=old.split(i.old_string)
    count=parts.length-1
    if(!count)throw Error('old_string not found')
    if(count>1&&!i.replace_all)throw Error('Multiple matches, set replace_all or narrow the selection')
    next=parts.join(i.new_string)
  }
  const a=old.split('\n'),b=next.split('\n')
  let start=0,end=0
  while(start<a.length&&a[start]===b[start])start++
  while(end<Math.min(a.length,b.length)-start&&a.at(-end-1)===b.at(-end-1))end++
  const structuredPatch=[{oldStart:start+1,newStart:start+1,oldLines:a.length-end-start,newLines:b.length-end-start,
    lines:[...a.slice(start,a.length-end).map(l=>'-'+l),...b.slice(start,b.length-end).map(l=>'+'+l)]}]
  s.snapshot(file)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,next)
  s.readFileState.set(file,baseline(file,next))
  return {file,count,structuredPatch}
}
export async function search(cwd:string,name:string,i:any){
  const base=target(cwd,i),started=Date.now(),limit=positive(i.head_limit,100),offset=positive(i.offset,0)
  const results:any[]=[],pattern=name==='Grep'?new RegExp(i.pattern,i['-i']||i.ignore_case?'i':''):null
  let timedOut=false
  const expired=()=>timedOut||=(Date.now()-started>positive(i.timeout,10000))
  const full=()=>results.length>offset+limit||expired()
  async function walk(file:string){
    if(full())return
    const st=await fs.promises.lstat(file)
    if(st.isSymbolicLink())return
    if(st.isDirectory()){
      for(const f of (await fs.promises.readdir(file)).sort()){
        if(full())break
        if(!['.git','.clone','.claude-clone','node_modules'].includes(f.toLowerCase()))await walk(path.join(file,f))
      }
      return
    }
    if(!st.isFile())return
    const rel=path.relative(base,file)||path.basename(file)
    const glob=name==='Glob'?i.pattern:i.glob
    if(glob&&!path.matchesGlob(rel,glob)&&!path.matchesGlob(file,glob))return
    if(!pattern){results.push(file);return}
    const data=await fs.promises.readFile(file,'utf8')
    if(data.includes('\0'))return
    const lines=data.split(/\r?\n/)
    for(let n=0;n<lines.length&&!full();n++){
      if(!pattern.test(lines[n]))continue
      const c=i.context??i['-C']??0
      results.push({file,line:n+1,text:lines[n],context:lines.slice(Math.max(0,n-(i['-B']??c)),n+1+(i['-A']??c))})
    }
  }
  await walk(base)
  return {results:results.slice(offset,offset+limit),truncated:results.length>offset+limit,timedOut}
}
