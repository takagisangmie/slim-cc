import fs from 'node:fs'
import {isUtf8} from 'node:buffer'
import {crc32,inflateSync} from 'node:zlib'
import path from 'node:path'
import {changeSummary} from '../core/diff.ts'
import {sha,canonical,positive,atomicWrite} from '../core/shared.ts'
import type {Session} from '../core/session.ts'

export const target=(cwd:string,input:any)=>canonical(path.resolve(cwd,input.file_path??input.path??input.notebook_path??'.'))
function baseline(file:string,content:string,isPartialView=false){
  const timestamp=Math.floor(fs.statSync(file).mtimeMs)
  return {timestamp,mtimeMs:timestamp,content,contentHash:sha(content),isPartialView}
}
const imageTypes=new Map([['.png','png'],['.jpg','jpeg'],['.jpeg','jpeg'],['.gif','gif'],['.webp','webp']])
const imageLimit=5*1024*1024
function checkPNG(data:Buffer){
  const parts:Buffer[]=[]
  const invalid=()=>Error('Damaged PNG: invalid chunk, checksum or pixel stream')
  for(let p=8;p+12<=data.length;){
    const n=data.readUInt32BE(p),end=p+8+n
    const tag=data.toString('latin1',p+4,p+8)
    if(end+4>data.length||crc32(data.subarray(p+4,end))!==data.readUInt32BE(end))throw invalid()
    if(p===8&&(tag!=='IHDR'||n!==13||!data.readUInt32BE(p+8)||!data.readUInt32BE(p+12)))throw invalid()
    if(tag==='IDAT')parts.push(data.subarray(p+8,end))
    if(tag==='IEND'&&n===0&&parts.length){
      try{if(inflateSync(Buffer.concat(parts),{maxOutputLength:128*1024*1024}).length)return}catch{}
      throw invalid()
    }
    p=end+4
  }
  throw invalid()
}
function imageBlock(bytes:Buffer,format:string){
  if(bytes.length>imageLimit)throw Error('Image exceeds 5 MiB limit')
  const signature=bytes.subarray(0,12).toString('latin1')
  const valid=format==='png'?signature.startsWith('\x89PNG\r\n\x1a\n'):
    format==='jpeg'?signature.startsWith('\xff\xd8\xff'):
    format==='gif'?/^GIF8[79]a/.test(signature):
    signature.startsWith('RIFF')&&signature.slice(8)==='WEBP'
  if(!valid)throw Error('Image signature does not match file extension')
  if(format==='png')checkPNG(bytes)
  return {type:'image',source:{type:'base64',media_type:'image/'+format,data:bytes.toString('base64')}}
}
export function streamImage(block:any){
  const source=block.source
  const format=source.media_type?.split('/')[1]
  if(!['png','jpeg','gif','webp'].includes(format)||source.media_type!=='image/'+format||
    typeof source.data!=='string'||source.data.length>4*Math.ceil(imageLimit/3))throw Error('Invalid image or exceeds 5 MiB')
  const image=imageBlock(Buffer.from(source.data,'base64'),format)
  if(image.source.data!==source.data)throw Error('Invalid base64 image')
  return image
}
function readBaseline(s:Session,file:string){
  const r=s.readFileState.get(file)
  if(!r||r.isPartialView)throw Error('Read it first in full before writing. Use Read without offset or limit, with allow_large=true for a capped file.')
  const old=fs.readFileSync(file,'utf8')
  if(r.contentHash?sha(old)!==r.contentHash:old!==r.content)throw Error('stale_read')
  return old
}
export async function fileTool(s:Session,name:string,i:any){
  const file=target(s.cwd,i)
  if(name==='Read'){
    const before=await fs.promises.stat(file)
    if(!before.isFile())throw Error('Expected a regular file')
    const format=imageTypes.get(path.extname(file).toLowerCase())
    if(format&&before.size>imageLimit)throw Error('Image exceeds 5 MiB limit')
    const bytes=await fs.promises.readFile(file)
    const after=await fs.promises.stat(file)
    if(after.mtimeMs!==before.mtimeMs||after.size!==before.size||after.ino!==before.ino)throw Error('stale_read')
    if(format)return imageBlock(bytes,format)
    if(bytes.includes(0)||!isUtf8(bytes))throw Error('Binary file detected. Read only supports UTF-8 text files.')
    const content=bytes.toString('utf8')
    const lines=content.split(/\r?\n/)
    const start=positive(i.offset,1)-1
    let view=lines.slice(start,start+positive(i.limit,lines.length))
    let truncatedByTokenCap=false
    if(!i.limit&&!i.allow_large){
      let chars=0,cap=0
      while(cap<view.length){
        const lineLen=String(start+cap+1).length+1+view[cap].length+1
        if(cap>0&&chars+lineLen>100000){truncatedByTokenCap=true;break}
        chars+=lineLen;cap++
      }
      if(truncatedByTokenCap)view=view.slice(0,cap)
    }
    const partial=start>0||view.length<lines.length||truncatedByTokenCap
    // A later range check should not invalidate an unchanged full read. A
    // partial read of changed bytes must never grant a new write baseline.
    const previous=s.readFileState.get(file)
    if(partial&&previous&&!previous.isPartialView&&previous.contentHash===sha(bytes)){
      previous.timestamp=previous.mtimeMs=Math.floor(after.mtimeMs)
    }else s.readFileState.set(file,{...baseline(file,partial?view.join('\n'):content,partial),offset:start+1,limit:i.limit})
    return {file,content:view.map((l,j)=>(start+j+1)+'\t'+l).join('\n'),isPartialView:partial,startLine:start+1,numLines:view.length,totalLines:lines.length,
      ...(truncatedByTokenCap?{truncatedByTokenCap:true}:{}) }
  }
  let old=''
  if(fs.existsSync(file)){
    old=readBaseline(s,file)
  }else if(name==='Edit'||s.readFileState.has(file))throw Error('stale_read: file missing')
  let next=i.content,count=1
  if(name==='Edit'){
    if(!i.old_string||i.old_string===i.new_string)throw Error('Expected a nonempty change')
    let parts=old.split(i.old_string),replacement=i.new_string
    const pureCRLF=old.includes('\r\n')&&!/(?<!\r)\n/.test(old)
    // Read displays LF separators. Prefer exact matches in mixed-ending files.
    if(parts.length===1&&old.includes('\r\n')&&i.old_string.includes('\n')){
      parts=old.split(i.old_string.replace(/\r?\n/g,'\r\n'))
      replacement=i.new_string.replace(/\r?\n/g,'\r\n')
    }else if(pureCRLF)replacement=i.new_string.replace(/\r?\n/g,'\r\n')
    count=parts.length-1
    if(!count)throw Error('old_string not found. Read the current file and copy the exact text including whitespace.')
    if(count>1&&!i.replace_all)throw Error('Multiple matches. Include more surrounding context or use replace_all to change every match.')
    next=parts.join(replacement)
  }
  const patch=changeSummary(old,next)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  atomicWrite(file,next,()=>{
    if(s.readFileState.has(file))readBaseline(s,file)
    else if(fs.existsSync(file))throw Error('stale_read')
    return s.snapshot(file,next)
  })
  s.readFileState.set(file,baseline(file,next))
  return {file,count,...patch}
}
export async function notebookEdit(s:Session,i:any){
  const file=target(s.cwd,i)
  if(!fs.existsSync(file))throw Error('stale_read: file missing')
  const old=readBaseline(s,file)
  const nb=JSON.parse(old)
  if(!nb||!Array.isArray(nb.cells))throw Error('Invalid notebook JSON')
  const mode=i.edit_mode||'replace'
  if(!['replace','insert','delete'].includes(mode))throw Error('Invalid edit_mode')
  const cellType=i.cell_type||'code'
  if(!['code','markdown','raw'].includes(cellType))throw Error('Invalid cell_type')
  const toArray=(src:string)=>src.split('\n').map((l,idx,arr)=>idx<arr.length-1?l+'\n':l).filter((l,idx,arr)=>!(idx===arr.length-1&&l===''))
  const idx=i.cell_id?nb.cells.findIndex((c:any)=>c.id===i.cell_id):-1
  if(mode==='replace'){
    const pos=i.cell_id?idx:(nb.cells.length===1?0:-1)
    if(pos<0)throw Error('Cell not found: '+(i.cell_id||''))
    const cell=nb.cells[pos]
    cell.source=typeof cell.source==='string'?i.new_source:toArray(i.new_source)
    if(i.cell_type)cell.cell_type=cellType
  }else if(mode==='insert'){
    if(i.cell_id&&idx<0)throw Error('Cell not found: '+i.cell_id)
    const pos=i.cell_id?idx+1:0
    const cell:any={cell_type:cellType,source:toArray(i.new_source),metadata:{},...(cellType==='code'?{outputs:[],execution_count:null}:{})}
    nb.cells.splice(pos,0,cell)
  }else{
    if(idx<0)throw Error('Cell not found: '+(i.cell_id||''))
    nb.cells.splice(idx,1)
  }
  const next=JSON.stringify(nb,null,1)+'\n'
  const patch=changeSummary(old,next)
  atomicWrite(file,next,()=>{readBaseline(s,file);return s.snapshot(file,next)})
  s.readFileState.set(file,baseline(file,next))
  return {file,edit_mode:mode,cell_id:i.cell_id,...patch}
}
const types:Record<string,string[]>={
  ts:['ts','tsx','cts','mts'],js:['js','jsx','cjs','mjs'],py:['py','pyi'],md:['md','markdown'],
  json:['json','jsonc'],yaml:['yml','yaml'],rust:['rs'],cpp:['cc','cpp','cxx','hpp','h'],c:['c','h'],
  go:['go'],java:['java'],rb:['rb'],php:['php'],sh:['sh','bash','zsh'],html:['html','htm'],css:['css','scss','less'],
  xml:['xml'],toml:['toml'],sql:['sql'],kt:['kt','kts'],swift:['swift']
}
export async function search(cwd:string,name:string,i:any,options:{canRead?:(file:string)=>boolean,signal?:AbortSignal}={}){
  const base=target(cwd,i),started=Date.now(),limit=i.head_limit===0?Infinity:positive(i.head_limit,100),offset=positive(i.offset,0)
  const mode=i.output_mode??'files_with_matches'
  if(!['content','count','files_with_matches'].includes(mode))throw Error('Invalid output_mode')
  const flags=(i['-i']||i.ignore_case?'i':'')+(i.multiline?'gms':i['-o']?'g':'')
  const results:any[]=[],pattern=name==='Grep'?new RegExp(i.pattern,flags):null
  let timedOut=false
  const expired=()=>timedOut||=(!!options.signal?.aborted||Date.now()-started>positive(i.timeout,10000))
  const full=()=>results.length>offset+limit||expired()
  async function walk(file:string){
    if(full())return
    const st=await fs.promises.lstat(file)
    if(st.isSymbolicLink()||options.canRead&&!options.canRead(file))return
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
    if(i.type&&!(types[i.type]??[i.type]).includes(path.extname(file).slice(1).toLowerCase()))return
    const bytes=await fs.promises.readFile(file)
    if(bytes.includes(0)||!isUtf8(bytes))return
    const data=bytes.toString('utf8')
    const lines=data.split(/\r?\n/)
    let count=0
    function hit(n:number,end=n,matched?:string){
      count++
      if(mode==='files_with_matches'){results.push(file);return true}
      if(mode==='content'){
        const c=i.context??i['-C']??0
        results.push({file,...(i['-n']===false?{}:{line:n+1}),text:matched??lines.slice(n,end+1).join('\n'),
          context:lines.slice(Math.max(0,n-(i['-B']??c)),end+1+(i['-A']??c))})
      }
      return full()
    }
    if(i.multiline){
      let cursor=0,n=0
      for(const match of lines.join('\n').matchAll(pattern)){
        while(cursor<match.index!)cursor+=lines[n++].length+1
        const start=cursor>match.index!?n-1:n
        if(hit(start,start+match[0].split('\n').length-1,i['-o']?match[0]:undefined))break
      }
    }else for(let n=0;n<lines.length&&!full();n++){
      if(i['-o']){
        for(const match of lines[n].matchAll(pattern))if(hit(n,n,match[0]))break
      }else if(pattern.test(lines[n])&&hit(n))break
    }
    if(count&&mode==='count')results.push({file,count})
  }
  await walk(base)
  expired()
  return {results:results.slice(offset,offset+limit),truncated:timedOut||results.length>offset+limit,
    ...(options.signal?.aborted?{stoppedByMessage:true}:{}),
    countIsComplete:!timedOut&&results.length<=offset+limit,appliedLimit:Number.isFinite(limit)?limit:0,appliedOffset:offset,timedOut}
}
