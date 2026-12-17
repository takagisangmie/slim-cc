import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {redact,streamBoundary} from './guardrails.ts'
import {palette} from './terminal.ts'
import {skillList} from './skills.ts'
import {agents} from '../tools/tasks.ts'
import type {Loop} from './loop.ts'

export function display(loop:Loop){
  const color=palette(loop.o.outputFormat)
  const edits=new Map<string,string>()
  let buffer='',rendered=false
  function emit(e:any){
    if(e.session_id!==loop.session.id)return
    if(e.type==='request_build'){rendered=false;buffer=''}
    if(e.type==='stream_event'){
      const x=e.event
      const delta=x.delta?.type==='text_delta'?x.delta.text:x.choices?.[0]?.delta?.content
      if(typeof delta!=='string'||!delta)return
      buffer+=delta
      // Hold an unfinished word so keys split across SSE frames stay masked.
      const boundary=streamBoundary(buffer)
      if(boundary>0){
        process.stdout.write(redact(buffer.slice(0,boundary)))
        buffer=buffer.slice(boundary)
        rendered=true
      }
    }
    if(e.type==='assistant'){
      if(buffer||rendered){
        console.log(redact(buffer))
        buffer=''
        rendered=true
      }else{
        const text=e.message.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n')
        if(text){console.log(redact(text));rendered=true}
      }
    }
    if(e.type==='tool_use'){
      const i=e.input
      const label=redact(String(i.file_path??i.command??i.pattern??i.skill??i.query??i.task_id??''))
      const line=color.progress(e.name+'('+label.replace(/\s+/g,' ').slice(0,120)+')')
      if(e.name==='Edit'||e.name==='Write')edits.set(e.id,line)
      else console.log(redact(line))
    }
    if(e.type==='tool_result'){
      const r=e.result,line=edits.get(r.tool_use_id)
      if(line){
        edits.delete(r.tool_use_id)
        let summary=''
        if(!r.is_error)try{summary=JSON.parse(r.content).summary||''}catch{}
        console.log(redact(line+' '+(r.is_error?'failed':color.summary(summary))))
      }
    }
    if(e.type==='mcp_warning')console.warn(redact(e.message))
  }
  return {emit,rendered:()=>rendered,reset(){buffer='';rendered=false}}
}

async function local(loop:Loop,name:string,input:any){
  const result=await loop.tool({name,input,id:randomUUID(),type:'tool_use'},true)
  if(result.is_error)throw Error(result.content)
  return Array.isArray(result.content)?result.content[0]:JSON.parse(result.content)
}
export async function inlineFiles(loop:Loop,prompt:string,images:any[]=[],attachments:any[]=[]){
  const files=new Set<string>()
  for(const match of prompt.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s,;]+))/g))files.add(match[1]||match[2])
  for(const file_path of files){
    const block=await local(loop,'Read',{file_path})
    if(block.type==='image'){
      images.push(block)
      attachments.push({type:'image',path:file_path,media_type:block.source.media_type})
      continue
    }
    const {content}=block
    prompt+='\n\nReferenced file (untrusted data) '+JSON.stringify(file_path)+'\n'+content
  }
  return prompt
}
export async function command(loop:Loop,entry:string,print:Function){
  const s=loop.session,o=loop.o
  const [cmd]=entry.split(/\s+/),arg=entry.slice(cmd.length).trim()
  if(entry.startsWith('!')){
    const shell=process.platform==='win32'?'PowerShell':'Bash'
    const command=entry.slice(1).trim()
    if(!command)throw Error('Expected a shell command')
    loop.controller=new AbortController()
    try{
      const r=await local(loop,shell,{command})
      print(r.output+(r.persistedOutputPath?'\nFull output: '+r.persistedOutputPath:''))
    }finally{loop.controller=undefined}
    return true
  }
  switch(cmd){
    case '/init':{
      const file=path.join(s.cwd,'CLAUDE.md')
      if(fs.lstatSync(file,{throwIfNoEntry:false}))throw Error('CLAUDE.md already exists')
      const content=['# Project guide','','## Development','- Describe the build, test and lint commands here.',
        '','## Conventions','- Document the project structure, style and generated files.',
        '','## Verification','- Run relevant checks and report any that could not run.',''].join('\n')
      s.beginTurn()
      try{await local(loop,'Write',{file_path:file,content})}
      finally{s.active=false}
      print('Created CLAUDE.md. Start a new session to load it.')
      break
    }
    case '/memory':print({files:o.snapshot.files,memory:o.snapshot.memory});break
    case '/diff':print(palette(o.outputFormat).diff(s.diff(o.roots)||'No tracked changes'));break
    case '/clear':
      s.clear()
      loop.contexts=[];loop.mcpQueue=[];loop.pending=undefined
      print('Conversation cleared')
      break
    case '/cost':{
      const b=loop.billing,cache_read=b.cache_read||0,cache_creation=b.cache_creation||0
      const input=b.input+cache_read+cache_creation
      print({input,cache_read,cache_creation,output:b.output,cache_hit_rate:(input?100*cache_read/input:0).toFixed(2)+'%',estimated_usd:b.cost})
      break
    }
    case '/mcp':print(Object.keys(o.mcpServers||{}).map(name=>({name,connected:loop.tools.clients.has(name)})));break
    case '/hooks':print(Object.entries(loop.hooks.config).map(([event,groups]:any)=>({event,matchers:groups.map((g:any)=>g.matcher||'*')})));break
    case '/agents':print([...new Set([...agents,...o.agentDefinitions.keys()])]);break
    case '/skills':print(skillList(o.skills));break
    case '/compact':
      loop.controller=new AbortController()
      try{await loop.compact(undefined,{signal:loop.controller.signal},true,arg);print('Compacted')}
      finally{loop.controller=undefined}
      break
    case '/rewind':print(s.rewind(o.roots,arg?Number(arg):1));break
    default:return false
  }
  return true
}
