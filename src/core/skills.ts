import fs from 'node:fs'
import {globalDirs} from './config.ts'
import path from 'node:path'
import {canonical,read} from './shared.ts'

function scalar(s:string){
  const value=s.trim()
  if(/^".*"$/.test(value))try{return JSON.parse(value)}catch{}
  return value.replace(/^'(.*)'$/,'$1').replace(/\s+#.*$/,'')
}
export function frontmatter(raw:string){
  const header=raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m)
  if(!header||header.index!==0)return {meta:{} as any,body:raw}
  const meta:any=Object.create(null)
  const lines=header[1].split(/\r?\n/)
  for(let i=0;i<lines.length;i++){
    const pair=lines[i].match(/^([\w-]+):\s*(.*)$/)
    if(!pair)continue
    const [,key,rawValue]=pair
    let value=rawValue.trim()
    if(/^[>|][-+]?$/.test(value)||!value){
      const items=[]
      while(i+1<lines.length&&/^(?:\s|-\s|$)/.test(lines[i+1]))items.push(lines[++i].trim().replace(/^-\s+/,''))
      value=items.join(value.startsWith('|')?'\n':value?' ':', ')
    }
    if(['tools','allowed-tools'].includes(key)){
      meta[key]=String(scalar(value)).replace(/^\[|\]$/g,'').split(/,\s*|\s+/).filter(Boolean).map(scalar)
    }else if(key==='background')meta[key]=scalar(value)==='true'
    else if(key==='autoCompactWindow')meta[key]=Number(scalar(value))
    else meta[key]=scalar(value)
  }
  return {meta,body:raw.slice(header[0].length)}
}
function entries(dir:string){
  if(!fs.existsSync(dir)||canonical(dir)!==dir||!fs.statSync(dir).isDirectory())return []
  return fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))
}
function valid(file:string){
  return fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()&&canonical(file)===file
}
// Linked worktrees point at <main>/.git/worktrees/<name>. Validate the reciprocal pointer.
function mainProject(cwd:string){
  for(let dir=cwd;;dir=path.dirname(dir)){
    const file=path.join(dir,'.git')
    if(fs.existsSync(file)){
      if(!valid(file))return
      const ref=read(file).trim().match(/^gitdir: (.+)$/)?.[1]
      if(!ref)return
      const admin=path.resolve(dir,ref),git=path.dirname(path.dirname(admin))
      const link=path.join(admin,'gitdir')
      if(path.basename(git)==='.git'&&path.basename(path.dirname(admin))==='worktrees'&&valid(link)&&
        path.relative(file,path.resolve(admin,read(link).trim()))==='')return path.dirname(git)
      return
    }
    if(dir===path.dirname(dir))return
  }
}
function skillHeader(file:string){
  const fd=fs.openSync(file,'r')
  try{
    const buf=Buffer.alloc(65536)
    let size=0
    while(size<buf.length){
      const n=fs.readSync(fd,buf,size,Math.min(1024,buf.length-size),null)
      if(!n)break
      size+=n
      const value=buf.toString('utf8',0,size)
      if(!/^\uFEFF?---/.test(value))break
      if(/\n---[ \t]*\r?\n/.test(value))return frontmatter(value).meta
    }
    return frontmatter(buf.toString('utf8',0,size)).meta
  }finally{fs.closeSync(fd)}
}
const validName=(name:any)=>typeof name==='string'&&/^[\p{L}\p{N}_.:-]+$/u.test(name)
export function extraDirectories(cwd:string,opts:any){
  const values=[opts.addDir??[],opts.permissions?.additionalDirectories??[]]
  if(values.some(list=>!Array.isArray(list)||list.some(v=>typeof v!=='string'||!v.trim())))throw Error('Invalid additional directories')
  return [...new Set<string>(values.flat().map(v=>canonical(path.resolve(cwd,v))))].filter(dir=>dir!==cwd)
}
export function discoverSkills(cwd:string,extra:string[]=[],pluginRoots:string[]=[],safeMode=false){
  if(safeMode)return new Map<string,any>()
  const found=new Map<string,any>()
  const main=mainProject(cwd)
  const override=process.env.CLAUDE_SKILLS_DIR
  const globals=globalDirs()
  const projects=main?[main,...extra,cwd]:[...extra,cwd]
  const roots=[...pluginRoots,...globals,...projects.map(base=>path.join(base,'.claude'))]
  function add(file:string,fallback:string){
    if(!valid(file))return
    const meta=skillHeader(file),name=meta.name||fallback
    if(validName(name))found.set(name,{...meta,name,description:meta.description||'',path:file})
  }
  for(const dir of new Set(roots)){
    const commands=path.join(dir,'commands')
    for(const e of entries(commands))if(e.isFile()&&e.name.endsWith('.md'))add(path.join(commands,e.name),e.name.slice(0,-3))
    const root=override&&globals.includes(dir)?path.resolve(cwd,override):path.join(dir,'skills')
    for(const e of entries(root))if(e.isDirectory())add(path.join(root,e.name,'SKILL.md'),e.name)
  }
  return found
}
export function skillList(skills:Map<string,any>){
  return [...skills.values()].map(({name,description,path})=>({name,description,path}))
}
export function loadSkill(skills:Map<string,any>,name:string,args=''){
  const skill=skills.get(name)
  if(!skill||!valid(skill.path))throw Error('Unknown skill '+name)
  const {body}=frontmatter(read(skill.path))
  return body.trim().replace(/\$\{CLAUDE_SKILL_DIR\}|\$ARGUMENTS/g,token=>token==='$ARGUMENTS'?args:path.dirname(skill.path))
}

export function discoverAgents(cwd:string,inline:any={},extra:string[]=[],pluginAgentRoots:string[]=[],safeMode=false){
  const found=new Map<string,any>()
  if(safeMode)return found
  function add(name:string,data:any){
    if(!validName(name)||!data||typeof data!=='object')throw Error('Invalid agent definition')
    const tools=typeof data.tools==='string'?data.tools.split(/[,\s]+/).filter(Boolean):data.tools
    if(tools!==undefined&&(!Array.isArray(tools)||tools.some((n:any)=>typeof n!=='string')))throw Error('Invalid agent tools')
    if(data.autoCompactWindow!==undefined&&(!Number.isSafeInteger(data.autoCompactWindow)||data.autoCompactWindow<=0))throw Error('Invalid autoCompactWindow')
    if(data.isolation&&data.isolation!=='worktree')throw Error('Invalid agent isolation')
    found.set(name,{...data,name,tools})
  }
  for(const dir of pluginAgentRoots){
    for(const e of entries(dir)){
      if(!e.isFile()||!e.name.endsWith('.md'))continue
      const {meta,body}=frontmatter(read(path.join(dir,e.name)))
      add(meta.name||e.name.slice(0,-3),{...meta,prompt:body.trim()})
    }
  }
  for(const root of [...globalDirs(),...[...extra,cwd].map(base=>path.join(base,'.claude'))]){
    const dir=path.join(root,'agents')
    for(const e of entries(dir)){
      if(!e.isFile()||!e.name.endsWith('.md'))continue
      const {meta,body}=frontmatter(read(path.join(dir,e.name)))
      add(meta.name||e.name.slice(0,-3),{...meta,prompt:body.trim()})
    }
  }
  if(!inline||typeof inline!=='object'||Array.isArray(inline))throw Error('Expected an agent map')
  for(const [name,data] of Object.entries(inline))add(name,data)
  return found
}
