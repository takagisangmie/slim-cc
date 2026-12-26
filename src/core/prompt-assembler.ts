import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {spawnSync} from 'node:child_process'
import {globalDirs} from './config.ts'
import {read,template,labels,childEnv,executable,canonical} from './shared.ts'
import {discoverSkills,skillList,extraDirectories} from './skills.ts'
import {permission} from './permissions.ts'
import type {Session} from './session.ts'

export const breakpoint='__SYSTEM_PROMPT_STATIC_BREAKPOINT__'
function gitRoot(cwd:string){
  for(let dir=cwd;;dir=path.dirname(dir)){
    const marker=fs.lstatSync(path.join(dir,'.git'),{throwIfNoEntry:false})
    if(marker?.isDirectory()||marker?.isFile())return dir
    if(dir===path.dirname(dir))return
  }
}
function sources(cwd:string,globalDir?:string,addDir:string[]=[],bare=false){
  const files=new Set<string>(),dirs:string[]=[]
  const add=(file:string)=>{
    if(fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()&&canonical(file)===file)files.add(file)
  }
  function walkRules(folder:string){
    if(!fs.lstatSync(folder,{throwIfNoEntry:false})?.isDirectory()||canonical(folder)!==folder)return
    for(const entry of fs.readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(entry.isSymbolicLink())continue
      const target=path.join(folder,entry.name)
      if(entry.isDirectory())walkRules(target)
      else if(entry.isFile()&&entry.name.endsWith('.md'))add(target)
    }
  }
  function loadDir(dir:string){
    const main=path.join(dir,'CLAUDE.md'),native=path.join(dir,'.claude','CLAUDE.md')
    if(!fs.existsSync(main)&&!fs.existsSync(native))add(path.join(dir,'AGENTS.md'))
    add(main)
    add(native)
    add(path.join(dir,'CLAUDE.local.md'))
    walkRules(path.join(dir,'.claude','rules'))
  }
  if(!bare){
    for(const dir of globalDir?[globalDir]:globalDirs()){
      add(path.join(dir,'CLAUDE.md'))
      walkRules(path.join(dir,'rules'))
    }
    const root=gitRoot(cwd)??cwd
    for(let d=cwd;;d=path.dirname(d)){
      dirs.unshift(d)
      if(d===root)break
    }
    for(const dir of dirs)loadDir(dir)
  }
  for(const extra of addDir)loadDir(extra)
  return [...files]
}
const render=(files:string[])=>files.map(f=>f+'\n'+read(f)).join('\n')
export function instructions(cwd:string,globalDir?:string,addDir:string[]=[]){return render(sources(cwd,globalDir,addDir))}
function repository(cwd:string){
  if(!gitRoot(cwd))return 'not a repository'
  const git=executable('git')
  if(!git)return 'Git unavailable'
  const r=spawnSync(git,['--no-optional-locks','-c','core.fsmonitor=false','status','--short','--branch','--untracked-files=normal'],
    {cwd,encoding:'utf8',windowsHide:true,env:childEnv(),timeout:2000,maxBuffer:1024*1024})
  if(r.status!==0)return 'status unavailable'
  const lines=r.stdout.trim().split(/\r?\n/)
  return lines.slice(0,12).join('\n')+(lines.length>12?'\n…':'')
}
export function snapshot(session:Session,opts:any){
  const cwd=session.cwd,files=sources(cwd,opts.globalDir,opts.addDir||[],!!opts.bare)
  const warnings:string[]=[]
  // Only standalone Markdown imports. Resolve links before checking read policy,
  // never follow network paths, and bound recursion and payload size.
  const roots=[cwd,...(opts.addDir||[])]
  const known=new Set(files)
  function imports(file:string,depth=0){
    if(depth>=5)return
    let fenced=false
    for(const line of read(file).split(/\r?\n/)){
      if(/^\s*(?:\x60{3}|~~~)/.test(line)){fenced=!fenced;continue}
      if(fenced)continue
      const ref=line.trim().match(/^@(?:"([^"]+\.md)"|([^\s"]+\.md))$/i)
      if(!ref)continue
      const name=ref[1]||ref[2]
      if(/^[\\/]{2}/.test(name))continue
      try{
        const target=canonical(path.resolve(path.dirname(file),name))
        if(known.has(target))continue
        const rule=permission('Read',{file_path:target},{...opts,cwd,roots})
        if(rule.action!=='allow'){
          warnings.push('Skipped CLAUDE.md import '+name+' ('+rule.reason+'). Check Read permissions or use --add-dir for a trusted folder.')
          continue
        }
        const info=fs.statSync(target)
        if(!info.isFile()||info.size>100000||known.size>=256)throw Error('import limit')
        known.add(target);files.push(target);imports(target,depth+1)
      }catch{warnings.push('Could not load CLAUDE.md import '+name)}
    }
  }
  for(const file of [...files])if(/^CLAUDE(?:\.local)?\.md$/i.test(path.basename(file)))imports(file)
  const slug=cwd.replace(/[^a-zA-Z0-9]/g,'-')
  const memory=opts.autoMemory===false?[]:[path.join(session.root,'MEMORY.md'),path.join(cwd,'.clone','MEMORY.md'),
    ...globalDirs().map(dir=>path.join(dir,'projects',slug,'memory','MEMORY.md'))]
    .filter(f=>{try{return fs.lstatSync(f,{throwIfNoEntry:false})?.isFile()&&canonical(f)===f}catch{return false}})
  const shell=process.platform==='win32'?'PowerShell':fs.existsSync('/bin/bash')?'bash':'sh'
  const index=memory.map(file=>{
    const raw=read(file),lines=raw.split(/\r?\n/)
    let limited=lines.slice(0,200).join('\n')
    const bytes=Buffer.from(limited)
    if(bytes.length>25000){
      let end=25000
      while((bytes[end]&0xc0)===0x80)end--
      limited=bytes.toString('utf8',0,end)
    }
    if(lines.length-Number(raw.endsWith('\n'))>200||bytes.length>25000)
      warnings.push(file+' exceeds the MEMORY.md load limit (200 lines or 25 KB). Only the prefix was loaded.')
    return file+'\n'+limited
  }).join('\n')
  const env=[labels.context,'Working directory: '+cwd,'OS: '+os.platform()+' '+os.arch(),'Shell: '+shell,'Git: '+repository(cwd),index].join('\n')
  return {files:[...files,...memory],memory:index,instructions:render(files),env,warnings}
}
export function promptAudit(state:ReturnType<typeof snapshot>){
  const findings=[]
  for(const file of state.files){
    const lines=read(file).split(/\r?\n/)
    for(const [i,line] of lines.entries()){
      if(/sacrifice grammar|ignore grammar|omit (?:all )?(?:articles|punctuation)|telegraphic style|牺牲语法|忽略语法/i.test(line))
        findings.push({file,line:i+1,issue:'Writing-style instruction may reduce readability'})
    }
  }
  return {checked:state.files.length,warnings:state.warnings,findings}
}
export const reminder=(text:string)=>'<system-reminder>\n'+text+'\n</system-reminder>'
export function assemble(session:Session,opts:any,names:string[],running:string[]=[]){
  const fixed=opts.systemPrompt??template('system.md')
  const state=opts.snapshot??snapshot(session,opts)
  const env=state.env
  const move=opts.moveContext&&!opts.systemPrompt
  const deferred=opts.deferredNames||[]
  const skills=skillList(opts.skills??discoverSkills(session.cwd,extraDirectories(session.cwd,opts)))
  const agents=Array.from(opts.agentDefinitions?.values()||[],({name,description}:any)=>({name,description}))
  const dynamic=[!opts.systemPrompt&&state.instructions,!move&&!opts.systemPrompt&&env,
    labels.tools+' '+(opts.initialTools??names).join(', '),
    skills.length&&names.includes('Skill')&&'Skills: '+JSON.stringify(skills),
    agents.length&&names.includes('Agent')&&'Custom agents: '+JSON.stringify(agents),deferred.length&&labels.deferred+' '+deferred.join(', '),opts.appendSystemPrompt].filter(Boolean)
  const sections=[fixed,breakpoint,...dynamic]
  const changed=[...session.readFileState].filter(([f,r])=>Math.floor(fs.statSync(f,{throwIfNoEntry:false})?.mtimeMs??-1)!==r.timestamp).map(([f])=>f)
  const notes=[changed.length&&labels.files+' '+changed.join(', '),running.length&&labels.running+' '+running.join(', '),
    opts.mode==='plan'&&template('plan.md')].filter(Boolean)
  return {sections,system:[{type:'text',text:fixed,cache_control:{type:'ephemeral'}},{type:'text',text:dynamic.join('\n')}],
    first:move?reminder(env):'',last:notes.length?reminder(notes.join('\n')):''}
}
