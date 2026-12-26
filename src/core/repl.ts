import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {repositoryDiff} from './repositories.ts'
import {sessions} from './session.ts'
import {canonical,effortLevel,inside} from './shared.ts'
import {redact,safeJSON,streamBoundary} from './guardrails.ts'
import {palette} from './terminal.ts'
import {skillList} from './skills.ts'
import {managePlugin} from './plugins.ts'
import {modelDefaults,modelName} from './models.ts'
import {ruleWarnings} from './config.ts'
import {agents} from '../tools/tasks.ts'
import type {Loop} from './loop.ts'

export function display(loop:Loop){
  const color=palette(loop.o.outputFormat)
  const edits=new Map<string,string>()
  const tty=process.stdin.isTTY&&process.stdout.isTTY&&process.env.NO_COLOR===undefined
  let buffer='',rendered=false,waiting=false,partial=false
  function ready(){
    if(waiting){process.stdout.write('\r\x1b[2K');waiting=false}
  }
  function emit(e:any){
    if(e.session_id!==loop.session.id)return
    if(e.subtype==='model_retry'){
      ready()
      if(rendered)console.log()
      buffer='';rendered=false
      if(tty)console.warn('Retrying model request…')
    }
    if(e.type==='request_build'){
      rendered=false;buffer=''
      if(tty){process.stdout.write('Waiting… Ctrl+C to interrupt');waiting=true}
    }
    if(e.type==='assistant')ready()
    if(e.subtype==='repeat_warning')console.warn(redact(e.message))
    if(e.type==='stream_event'){
      const x=e.event
      const delta=x.delta?.type==='text_delta'?x.delta.text:x.choices?.[0]?.delta?.content??(x.type==='response.output_text.delta'?x.delta:undefined)
      if(typeof delta!=='string'||!delta)return
      ready()
      buffer+=delta
      // Hold an unfinished word so keys split across SSE frames stay masked.
      const boundary=streamBoundary(buffer)
      if(boundary>0){
        process.stdout.write(redact(buffer.slice(0,boundary)))
        buffer=buffer.slice(boundary)
        rendered=partial=true
      }
    }
    if(e.type==='assistant'){
      partial=false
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
      if(tty&&typeof r.content==='string'&&r.content.length>1000){
        const preview=r.content.replace(/\s+/g,' ').slice(0,140)
        console.log('  ↳ '+redact(preview)+'… ('+r.content.length+' chars)')
      }
      if(line){
        edits.delete(r.tool_use_id)
        let summary=''
        if(!r.is_error)try{summary=JSON.parse(r.content).summary||''}catch{}
        console.log(redact(line+' '+(r.is_error?'failed':color.summary(summary))))
      }
    }
    if(e.type==='mcp_warning')console.warn(redact(e.message))
  }
  return {emit,ready,rendered:()=>rendered,
    interrupted(){ready();if(partial)console.log();partial=false;buffer=''},
    reset(){buffer='';rendered=partial=false}}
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
    let block
    try{block=await local(loop,'Read',{file_path})}
    catch(e:any){
      if(!/Damaged PNG|Image signature/.test(e.message))throw e
      prompt+='\n[Skipped invalid image: '+file_path+']'
      continue
    }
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
function transcript(loop:Loop){
  // Export visible prose only. Tool arguments, file contents, image bytes and
  // internal reasoning do not belong in a shareable conversation transcript.
  return loop.session.messages.flatMap(m=>{
    const text=m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
      .split('\n\nReferenced file (untrusted data) ')[0]
    return text?[{role:m.role,text:redact(text).replace(/(\/login|--api-key)\s+\S+/gi,'$1 [REDACTED]')}]:[]
  })
}
function exportChat(loop:Loop,arg:string){
  const s=loop.session
  const file=path.resolve(s.cwd,arg||'conversation-'+s.id+'.md')
  if(!inside(s.cwd,file)||canonical(file)!==file||!/\.(md|json)$/i.test(file)||
      /(^|[\\/])(?:\.clone|\.git|\.claude|\.mcp\.json|CLAUDE(?:\.local)?\.md)(?:[\\/]|$)/i.test(path.relative(s.cwd,file)))
    throw Error('Choose a new .md or .json file in the project')
  const messages=transcript(loop)
  const data=/\.json$/i.test(file)?safeJSON({session:s.id,messages}):
    '# Conversation '+s.id+'\n\n'+messages.map(m=>'## '+m.role+'\n\n'+m.text).join('\n\n')
  fs.writeFileSync(file,data+'\n',{flag:'wx',mode:0o600})
  return 'Exported '+messages.length+' messages to '+file
}
async function browse(loop:Loop,arg:string){
  const servers=Object.keys(loop.o.mcpServers||{})
  if(!arg)return servers.length?servers.map(name=>{
    const c=loop.tools.clients.get(name)
    return {name,connected:!!c?.connected,capabilities:Object.keys(c?.capabilities||{})}
  }):'No MCP servers configured'
  const [op,server,uri]=arg.split(/\s+/)
  if(op==='read'&&server&&uri)return (await loop.tools.client(server)).read(uri)
  if(!['resources','prompts','tools'].includes(op))throw Error('Use /mcp resources|prompts|tools [server] or /mcp read server URI')
  const results=[]
  for(const name of server?[server]:servers){
    const client=await loop.tools.client(name)
    const items=op==='resources'?await client.resources():op==='prompts'?await client.prompts():client.tools.map(t=>({name:t.name,description:t.description}))
    results.push({name,[op]:items})
  }
  return results.length?results:'No MCP servers configured'
}
export async function approval(question:Function,cwd:string,name:string,input:any,reason:string,grantable=true){
  const menu='[y] once / '+(grantable?'[s] allow session (same input) / ':'')+'[e] edit input / [n] deny (or type reason) '
  const answer=(await question(redact(name+' '+safeJSON(input)+' in '+cwd+' ('+reason+') '+menu),false,true)).trim()
  if(/^\x18[dD]$/.test(answer))return {action:'deny',reason:'User declined. Continue without this action.'}
  if(/^y(es)?$/i.test(answer))return {action:'once'}
  if(grantable&&/^s$/i.test(answer))return {action:'session'}
  if(/^e$/i.test(answer)){
    const edited=await question('Replacement input (JSON): ')
    try{return {action:'edit',input:JSON.parse(edited)}}catch{throw Error('Invalid edited JSON. Tool not executed.')}
  }
  return {action:'deny',reason:answer.replace(/^n(?:o)?(?:\s+|$)/i,'')||'User declined'}
}

// Some clip.exe versions retain the encoding marker as a literal U+FEFF.
// Only repair our exact write. Clipboard content may have changed meanwhile.
const fixClipboardBOM=[
  "$ErrorActionPreference='Stop'",
  '$text=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::Unicode).ReadToEnd()',
  '$actual=Get-Clipboard -Raw',
  '$marked=[string][char]0xfeff+$text',
  '$crlf=$marked -replace "\\r?\\n",[Environment]::NewLine',
  'if([string]::Equals($actual,$marked) -or [string]::Equals($actual,$crlf)){Set-Clipboard -Value $text}'
].join(';')
function copyClipboard(text:string){
  try{
    const write=(exe:string,args:string[],input:string|Buffer)=>spawnSync(exe,args,
      {input,stdio:['pipe','ignore','ignore'],windowsHide:true,timeout:5000}).status===0
    if(process.platform==='darwin')return write('pbcopy',[],text)
    if(process.platform!=='win32'){
      if(process.env.WAYLAND_DISPLAY&&write('wl-copy',['--type','text/plain;charset=utf-8'],text))return true
      return write('xclip',['-selection','clipboard'],text)
    }
    // clip.exe otherwise decodes piped bytes using the console code page.
    const input=Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(text,'utf16le')])
    const system=path.join(process.env.SystemRoot||'C:\\Windows','System32')
    if(!write(path.join(system,'clip.exe'),[],input))return false
    const ps=path.join(system,'WindowsPowerShell','v1.0','powershell.exe')
    return !fs.existsSync(ps)||write(ps,['-NoProfile','-NonInteractive','-STA','-Command',fixClipboardBOM],input)
  }catch{return false}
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
    }catch(e){
      if(!loop.controller.signal.aborted)throw e
      print('Interrupted')
    }finally{loop.controller=undefined}
    return true
  }
  switch(cmd){
    case '/history':{
      const recent=transcript(loop).filter(m=>m.role==='user').slice(-10).map(m=>m.text.slice(0,240))
      print({session:s.id,messages:s.messages.length,recent:recent.length?recent:'No user prompts yet'})
      break
    }
    case '/branches':print({worktree:s.cwd,current:s.id,parent:s.state.parent,sessions:sessions(s.cwd)});break
    case '/fork':{
      loop.persist()
      loop.resetScheduled()
      s.branch(s.id,arg||undefined)
      o.sessionId=s.id
      loop.grants.clear()
      print({session:s.id,parent:s.state.parent,...(s.state.name?{name:s.state.name}:{}),mode:o.mode,model:loop.provider.model})
      break
    }
    case '/export':print(exportChat(loop,arg));break
    case '/init':{
      loop.persist()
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
    case '/diff':print(palette(o.outputFormat).diff(repositoryDiff(s,o.roots)));break
    case '/new':
    case '/clear':
      loop.persist()
      loop.resetScheduled()
      s.clear()
      o.sessionId=s.id
      loop.grants.clear()
      loop.contexts=[];loop.mcpQueue=[];loop.pending=undefined
      print('Conversation cleared')
      break
    case '/cost':{
      const b=loop.billing,cache_read=b.cache_read||0,cache_creation=b.cache_creation||0
      const input=b.input+cache_read+cache_creation
      print({input,cache_read,cache_creation,output:b.output,cache_hit_rate:(input?100*cache_read/input:0).toFixed(2)+'%',estimated_usd:b.cost})
      break
    }
    case '/stats':{
      const b=loop.billing,cache_read=b.cache_read||0,cache_creation=b.cache_creation||0
      const input=b.input+cache_read+cache_creation
      print({session:s.id,model:loop.provider.model,turns:s.messages.filter(m=>m.role==='assistant').length,messages:s.messages.length,
        input,cache_read,cache_creation,output:b.output,cache_hit_rate:(input?100*cache_read/input:0).toFixed(2)+'%',estimated_usd:b.cost})
      break
    }
    case '/effort':{
      if(!arg)print({effort:o.effort||modelDefaults(modelName(loop.provider.model,o)).effort||'auto'})
      else if(arg==='auto'||arg==='unset'){delete o.effort;loop.hooks.effort=undefined;print({effort:'auto'})}
      else{const lvl=effortLevel(arg);if(!lvl)throw Error('Expected low|medium|high|xhigh|max|auto|unset');o.effort=lvl;loop.hooks.effort=lvl;print({effort:lvl})}
      break
    }
    case '/fast':{
      if(!arg)print({fastMode:!!o.fastMode})
      else if(arg==='on'||arg==='true'){o.fastMode=true;print({fastMode:true})}
      else if(arg==='off'||arg==='false'){o.fastMode=false;print({fastMode:false})}
      else throw Error('Use /fast [on|off]')
      break
    }
    case '/theme':{
      if(!arg)print({theme:o.theme||'dark'})
      else{o.theme=arg;print({theme:o.theme})}
      break
    }
    case '/vim':{
      if(!arg)print({vimMode:!!o.vimMode})
      else if(arg==='on'||arg==='true'){o.vimMode=true;print({vimMode:true})}
      else if(arg==='off'||arg==='false'){o.vimMode=false;print({vimMode:false})}
      else throw Error('Use /vim [on|off]')
      break
    }
    case '/debug':{
      if(arg==='off'||arg==='false'){o.debug=false;delete o.debugFilter}
      else if(arg==='on'||arg==='true'){o.debug=true}
      else if(arg){o.debug=true;o.debugFilter=arg}
      else if(o.debug===undefined)o.debug=true
      else o.debug=!o.debug
      print({debug:!!o.debug,filter:o.debugFilter||'*',diagnostics:loop.diagnostics})
      break
    }
    case '/allowed-tools':
    case '/allowedTools':{
      o.permissions??={allow:[],deny:[],ask:[]}
      o.permissions.allow??=[];o.permissions.deny??=[]
      if(!arg){print({allow:o.permissions.allow,deny:o.permissions.deny,ask:o.permissions.ask||[]});break}
      const [op,...rest]=arg.split(/\s+/),rule=rest.join(' ').trim()
      if(op==='add'&&rule){if(!o.permissions.allow.includes(rule))o.permissions.allow.push(rule)}
      else if(op==='deny'&&rule){if(!o.permissions.deny.includes(rule))o.permissions.deny.push(rule)}
      else if((op==='remove'||op==='rm')&&rule){
        o.permissions.allow=o.permissions.allow.filter((r:string)=>r!==rule)
        o.permissions.deny=o.permissions.deny.filter((r:string)=>r!==rule)
      }else throw Error('Use /allowed-tools [add|deny|remove <rule>]')
      print({allow:o.permissions.allow,deny:o.permissions.deny,warnings:ruleWarnings(o.permissions)})
      break
    }
    case '/autocompact':{
      if(!arg)print({autoCompactWindow:o.autoCompactWindow??'auto'})
      else if(arg==='auto'||arg==='unset'){delete o.autoCompactWindow;print({autoCompactWindow:'auto'})}
      else{
        const n=Number(arg)
        if(!Number.isInteger(n)||n<100000)throw Error('Expected auto or integer >= 100000')
        o.autoCompactWindow=n;print({autoCompactWindow:n})
      }
      break
    }
    case '/add-dir':{
      if(!arg)print({roots:o.roots})
      else print(await loop.addDirectory(arg))
      break
    }
    case '/cd':{
      if(!arg)print({cwd:s.cwd})
      else print(await loop.changeDirectory(arg))
      break
    }
    case '/rename':{
      if(!arg)throw Error('Use /rename <name>')
      s.saveState(o.mode,loop.provider.model,arg)
      print({session:s.id,name:s.state.name})
      break
    }
    case '/copy':{
      const msgs=transcript(loop).filter(m=>m.role==='assistant')
      if(!msgs.length){print('No assistant message to copy');break}
      const idx=arg?Number(arg):1
      if(!Number.isInteger(idx)||idx<1||idx>msgs.length)throw Error('Message index out of range (1..'+msgs.length+')')
      const text=msgs[msgs.length-idx].text
      const clipboard=copyClipboard(text)
      print({copied:idx,chars:text.length,clipboard,preview:text.slice(0,120)})
      break
    }
    case '/todos':print(loop.tools.graph.todos);break
    case '/tasks':print({tasks:loop.tools.graph.run('TaskList',{}),jobs:[...loop.tools.jobs.active.keys()],teammates:loop.listAgents({}).agents,scheduled:loop.tools.scheduler.list()});break
    case '/plugin':{
      const [op,...rest]=arg?arg.split(/\s+/):['list']
      if(op==='reload'){print(await loop.reloadPlugins());break}
      const res=managePlugin(op,rest.join(' '),s.cwd)
      if(['enable','disable','install','uninstall','remove'].includes(op))await loop.reloadPlugins()
      print(res)
      break
    }
    case '/reload-plugins':print(await loop.reloadPlugins());break
    case '/schedule':{
      if(!arg||arg==='list')print(loop.tools.scheduler.list())
      else if(arg.startsWith('delete ')){print(loop.tools.scheduler.delete(arg.slice(7).trim()))}
      else throw Error('Use /schedule [list|delete <id>]')
      break
    }
    case '/mcp':print(await browse(loop,arg));break
    case '/hooks':print(Object.entries(loop.hooks.config).map(([event,groups]:any)=>({event,matchers:groups.map((g:any)=>g.matcher||'*')})));break
    case '/agents':print([...new Set([...agents,...o.agentDefinitions.keys()])]);break
    case '/skills':print(skillList(o.skills));break
    case '/compact':{
      const before=s.messages.length
      loop.controller=new AbortController()
      try{await loop.compact(undefined,{signal:loop.controller.signal},true,arg);print('Compacted '+before+' → '+s.messages.length+' messages')}
      finally{loop.controller=undefined}
      break
    }
    case '/rewind':
      if(o.mode==='plan'||o.readonly)throw Error('Denied: read-only mode')
      {
        const count=arg?Number(arg):1
        const plan=s.checkpoints.at(-count)?.mode==='plan'
        const result=s.rewind(o.roots,count)
        if(plan)loop.setMode('plan')
        print(result)
      }
      break
    default:return false
  }
  return true
}
