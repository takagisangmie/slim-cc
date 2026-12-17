import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {read,template,labels} from './shared.ts'
import {discoverSkills,skillList,extraDirectories} from './skills.ts'
import type {Session} from './session.ts'

export const breakpoint='__SYSTEM_PROMPT_STATIC_BREAKPOINT__'
export function instructions(cwd:string,globalDir=path.join(os.homedir(),'.claude-code-clone')){
  const dirs=[]
  for(let d=cwd;;d=path.dirname(d)){
    dirs.unshift(d)
    if(path.dirname(d)===d)break
  }
  const files=[]
  for(const dir of [globalDir,...dirs]){
    const main=path.join(dir,'CLAUDE.md')
    files.push(fs.existsSync(main)?main:path.join(dir,'AGENTS.md'),path.join(dir,'CLAUDE.local.md'))
    const rules=dir===globalDir?path.join(dir,'rules'):path.join(dir,'.claude','rules')
    if(fs.existsSync(rules))files.push(...fs.readdirSync(rules).sort().filter(n=>n.endsWith('.md')).map(n=>path.join(rules,n)))
  }
  return files.filter(p=>fs.existsSync(p)&&!fs.lstatSync(p).isSymbolicLink()).map(f=>f+'\n'+read(f)).join('\n')
}
export const reminder=(text:string)=>'<system-reminder>\n'+text+'\n</system-reminder>'
export function assemble(session:Session,opts:any,names:string[],running:string[]=[]){
  const fixed=opts.systemPrompt??template('system.md')
  const env=labels.context+'\n'+session.cwd+'\n'+session.memory()
  const move=opts.moveContext&&!opts.systemPrompt
  const deferred=opts.deferredNames?.filter((name:string)=>!names.includes(name))||[]
  const skills=skillList(opts.skills??discoverSkills(session.cwd,extraDirectories(session.cwd,opts)))
  const agents=Array.from(opts.agentDefinitions?.values()||[],({name,description}:any)=>({name,description}))
  const dynamic=[!opts.systemPrompt&&instructions(session.cwd,opts.globalDir),!move&&!opts.systemPrompt&&env,
    labels.tools+' '+names.join(', '),
    skills.length&&names.includes('Skill')&&'Skills: '+JSON.stringify(skills),
    agents.length&&names.includes('Agent')&&'Custom agents: '+JSON.stringify(agents),deferred.length&&labels.deferred+' '+deferred.join(', '),opts.appendSystemPrompt,opts.mode==='plan'&&template('plan.md')].filter(Boolean)
  const sections=[fixed,breakpoint,...dynamic]
  const changed=[...session.readFileState].filter(([f,r])=>Math.floor(fs.statSync(f,{throwIfNoEntry:false})?.mtimeMs??-1)!==r.timestamp).map(([f])=>f)
  const notes=[changed.length&&labels.files+' '+changed.join(', '),running.length&&labels.running+' '+running.join(', '),
    opts.mode==='plan'&&template('plan.md')].filter(Boolean)
  return {sections,system:[{type:'text',text:fixed,cache_control:{type:'ephemeral'}},{type:'text',text:dynamic.join('\n')}],
    first:move?reminder(env):'',last:notes.length?reminder(notes.join('\n')):''}
}
