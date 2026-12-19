#!/usr/bin/env node
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline/promises'
import {resolveAuth,status,saveAuth,logout} from './core/auth.ts'
import {discoverAgents,discoverSkills,skillList,extraDirectories} from './core/skills.ts'
import {createProvider} from './providers/index.ts'
import {Hooks} from './core/hooks.ts'
import {settingsFor} from './core/config.ts'
import {panel,pasteDecoder,terminalInput} from './core/input.ts'
import {sessions} from './core/session.ts'
import {command,display,inlineFiles,approval} from './core/repl.ts'
import {interrupts} from './core/terminal.ts'
import {loadSchema} from './core/schema.ts'
import {Loop} from './core/loop.ts'
import {modes} from './core/permissions.ts'
import {redact,protectKey,safeJSON} from './core/guardrails.ts'
import {readConfig,save,tokens,outputLimit,effortLevel,positive} from './core/shared.ts'
import {streamImage} from './tools/files.ts'
import {agents,worktree} from './tools/tasks.ts'

const version='2.1.351-slim.7'
const help=[
 'slim-cc '+version+' [flags] [prompt]',
 'auth login|status|logout [--global] | --provider anthropic|openai --api-key KEY --base-url URL --model NAME',
 'skills | agents [--agents JSON] | --worktree, -w [name] --effort low|medium|high|max --json-schema JSON|PATH (-p)',
 'sessions list | /help /history /branches /fork /export [path]',
 'doctor | agents | mcp add <name> <command|url> [args...] | mcp list | mcp remove <name>',
 '--version --help -p --print --input-format text|stream-json --output-format text|json|stream-json',
 '--model NAME --mode, --permission-mode '+modes.join('|'),
 '--max-tokens N --context-window N --max-turns N --max-budget-usd USD --add-dir PATH (repeatable) --system-prompt TEXT',
 '--append-system-prompt TEXT --continue --resume ID --fork-session --no-session-persistence --settings JSON|PATH',
 '/login /config /<skill-name> [args] /status /context /usage /model /permissions /plan /retry /exit',
 '/init /memory /diff /clear /cost /mcp /hooks /agents /skills /compact [focus] /rewind [N] @file !command'
].join('\n')
const print=(v:any)=>console.log(typeof v==='string'?redact(v):safeJSON(v))
const local=path.resolve('.clone','mcp.json')
function mcp(args:string[]){
  const [command,name,cmd,...argv]=args
  const servers=readConfig(local)
  if(command==='list')return print(Object.keys(settingsFor(process.cwd()).mcpServers))
  if(!name||!/^[a-zA-Z0-9_-]+$/.test(name)||name.includes('__'))throw Error('Expected MCP server name')
  if(command==='add'&&cmd)servers[name]=/^https?:/.test(cmd)?{url:cmd}:{command:cmd,args:argv}
  else if(command==='remove')delete servers[name]
  else throw Error(help)
  save(local,JSON.stringify(servers,null,2))
  print({command,name})
}
function parse(argv:string[]){
  const opts:any={},words=[]
  let settings:any={}
  while(argv.length){
    const arg=argv.shift()!
    if(arg==='--'){words.push(...argv);break}
    if(!arg.startsWith('-')){words.push(arg);continue}
    if(arg==='-p'||arg==='--print'){opts.print=true;continue}
    if(arg==='-w'||arg==='--worktree'){
      opts.worktreeName=argv.length&&!argv[0].startsWith('-')?argv.shift():''
      continue
    }
    const key=arg.slice(2).replace(/-([a-z])/g,(_,x)=>x.toUpperCase())
    if(['global','continue','forkSession','noSessionPersistence'].includes(key)){opts[key]=true;continue}
    const v=argv.shift()
    if(v===undefined)throw Error('Value required for '+arg)
    if(key==='apiKey')protectKey(v)
    if(key==='settings')settings=v.trim().startsWith('{')?JSON.parse(v):readConfig(v,false)
    else if(key==='jsonSchema')opts.jsonSchema=loadSchema(v)
    else if(key==='maxTokens')opts.maxTokens=outputLimit(v)
    else if(key==='baseUrl')opts.baseURL=v
    else if(key==='agents')opts.agents=JSON.parse(v)
    else if(key==='addDir')(opts.addDir??=[]).push(v)
    else if(key==='permissionMode')opts.mode=v
    else if(['maxTurns','maxBudgetUsd','contextWindow'].includes(key)){
      if(!Number.isFinite(+v)||+v<0||['maxTurns','contextWindow'].includes(key)&&(!Number.isInteger(+v)||key==='contextWindow'&&+v<=0))throw Error('Invalid '+arg)
      opts[key]=+v
    }else if(['provider','apiKey','effort','model','mode','systemPrompt','appendSystemPrompt','resume','inputFormat','outputFormat'].includes(key))opts[key]=v
    else throw Error('Unknown option '+arg)
  }
  const o:any={inputFormat:'text',outputFormat:'text',...settingsFor(process.cwd(),settings),...opts}
  o.explicit={mode:!!(opts.mode||settings.mode||settings.permissions?.defaultMode),model:!!(opts.model||settings.model)}
  if(o.jsonSchema!==undefined&&!o.print)throw Error('--json-schema requires -p')
  o.effort=effortLevel(opts.effort??process.env.CLAUDE_EFFORT??o.effort)
  o.maxTokens=outputLimit(opts.maxTokens??process.env.CLAUDE_MAX_TOKENS??o.maxTokens)
  o.contextWindow=positive(opts.contextWindow??process.env.CLAUDE_CONTEXT_WINDOW??o.contextWindow,500000)
  if(!['text','stream-json'].includes(o.inputFormat)||!['text','json','stream-json'].includes(o.outputFormat))throw Error('Invalid format')
  return {o,prompt:words.join(' ')}
}
async function main(args:string[]){
  if(args[0]==='sessions'&&args[1]==='list')return print(sessions(process.cwd()))
  if(args[0]==='mcp')return mcp(args.slice(1))
  if(['--version','-v'].includes(args[0]))return print(version)
  if(['--help','-h'].includes(args[0]))return print(help)
  const {o,prompt}=parse(args)
  const cwd=process.cwd()
  if(prompt==='sessions list')return print(sessions(cwd))
  const extra=extraDirectories(cwd,o)
  if(!o.print&&prompt==='agents')return print([...new Set([...agents,...discoverAgents(cwd,o.agents,extra).keys()])])
  if(!o.print&&prompt==='skills')return print(skillList(discoverSkills(cwd,extra)))
  if(!o.print&&prompt.startsWith('auth ')){
    const cmd=prompt.slice(5)
    const notify=()=>new Hooks(o.hooks,{cwd,id:randomUUID()},o.effort||process.env.CLAUDE_EFFORT).fire('ConfigChange',
      {action:cmd,scope:o.global?'global':'workspace'})
    if(cmd==='logout'){await notify();logout(cwd,o.global)}
    else if(cmd==='login'){
      const auth=resolveAuth(o)
      if(!auth.apiKey)throw Error('Supply --api-key or configure a provider key')
      await notify()
      saveAuth(cwd,auth,o.global)
    }else if(cmd!=='status')throw Error('Expected auth login, status or logout')
    const resolved=resolveAuth(cmd==='login'?{global:o.global}:o)
    return print(status(resolved))
  }
  o.auth=resolveAuth(o)
  if(!o.print&&prompt==='doctor')return print({version,node:process.version,platform:process.platform,...status(o.auth),apiKeySource:o.auth.source})
  const stream=o.outputFormat==='stream-json'
  if(stream)o.emit=print
  const workspace=o.worktreeName===undefined?undefined:worktree(cwd,path.join(cwd,'.clone'),{name:o.worktreeName,baseRef:o.worktree?.baseRef})
  if(workspace){
    o.cwd=workspace.path
    o.addDir=extra
    if(o.permissions)o.permissions={...o.permissions,additionalDirectories:[]}
  }
  let loop:Loop|undefined
  try{
    loop=new Loop(o)
    if(workspace){
      if(!stream&&o.outputFormat==='text')console.error(redact('Worktree: '+workspace.path+' ('+workspace.backend+')'))
      await loop.hook('WorktreeCreate',{worktree_path:workspace.path,backend:workspace.backend})
      loop.emit('system',{subtype:'worktree',path:workspace.path,backend:workspace.backend})
    }
    return await interact(loop,o,prompt,stream,cwd)
  }finally{
    try{await loop?.close()}
    finally{
      if(workspace){
        const kept=o.keepWorktree!==false
        await loop?.hook('WorktreeRemove',{worktree_path:workspace.path,backend:workspace.backend,kept})
        if(!kept)workspace.remove()
      }
    }
  }
}
async function interact(loop:Loop,o:any,prompt:string,stream:boolean,cwd:string){
  const s=loop.session
  if(s.resumed){
    o.auth.model=loop.provider.model
    console.error(redact('Resumed '+s.id+' [mode='+loop.o.mode+' | model='+loop.provider.model+']. Read files again before editing (stale_read). Startup overrides: '+(loop.overrides.join(', ')||'none')+'.'))
  }
  const ui=!o.print&&o.outputFormat==='text'&&o.inputFormat==='text'?display(loop):undefined
  if(ui)loop.o.emit=ui.emit
  let busy:AbortController|undefined
  const cancel=()=>{busy?.abort();loop.interrupt()}
  let interrupt=cancel
  const onInterrupt=()=>interrupt()
  process.on('SIGINT',onInterrupt)
  async function run(p:string,attachments?:any[],blocks:any[]=[]){
    const now=Date.now(),before=loop.turns
    let result='',is_error=false
    ui?.reset()
    busy=new AbortController()
    try{
      const images=blocks.filter(b=>b?.type==='image'&&b.source?.type==='base64').map(streamImage)
      if(o.inputFormat==='text')p=await inlineFiles(loop,p,images,attachments??=[])
      result=await loop.turn(p,busy.signal,attachments,images)
    }catch(e:any){
      result=busy?.signal.aborted?'Interrupted':e.message
      is_error=true
      if(o.print||e.message==='max_tokens_truncated')process.exitCode=1
    }finally{busy=undefined;ui?.ready()}
    const structured=!is_error&&o.jsonSchema!==undefined?{structured_output:JSON.parse(result)}:{}
    const record={...structured,type:'result',subtype:is_error?'error':'success',is_error,result,session_id:s.id,num_turns:loop.turns-before,
      duration_ms:Date.now()-now,total_cost_usd:loop.billing.cost,usage:loop.billing}
    if(o.outputFormat==='text'){if('structured_output' in structured)console.log(safeJSON(structured.structured_output));else if(is_error||!ui?.rendered())print(result)}
    else print(record)
  }
  try{
    if(o.inputFormat==='stream-json'){
      const pending=new Map<string,Function>()
      let queue=Promise.resolve(),ended=false
      if(stream)loop.o.approve=(tool_name:string,input:any,reason:string)=>{
        if(ended)return false
        const request_id=randomUUID()
        return new Promise(resolve=>{
          const timer=setTimeout(()=>pending.get(request_id)?.(false),30000)
          pending.set(request_id,(ok:boolean)=>{clearTimeout(timer);pending.delete(request_id);resolve(ok)})
          print({type:'control_request',request_id,request:{subtype:'can_use_tool',tool_name,input,reason}})
        })
      }
      for await(const line of createInterface({input:process.stdin})){
        if(!line.trim())continue
        const frame=JSON.parse(line),r=frame.request||{}
        if(frame.type==='control_response'){
          const x=frame.response
          pending.get(x.request_id)?.(x.response?.behavior==='allow')
        }else if(frame.type==='control_request'){
          if(r.subtype==='interrupt')interrupt()
          if(r.subtype==='set_model'&&r.model)await loop.switchModel(r.model)
          if(r.subtype==='set_permission_mode'&&modes.includes(r.mode))loop.setMode(r.mode)
          print({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{session_id:s.id,model:loop.provider.model}}})
        }else if(frame.type==='user'){
          const value=frame.message?.content??frame.content
          const blocks=Array.isArray(value)?value:[]
          const p=Array.isArray(value)?blocks.filter(b=>typeof b?.text==='string').map(b=>b.text).join('\n'):value
          const attachments=frame.attachments??frame.message?.attachments??blocks.filter(b=>['file','image'].includes(b?.type))
          queue=queue.then(()=>run(p,attachments,blocks))
        }
      }
      ended=true
      for(const done of pending.values())done(false)
      return await queue
    }
    const menu=panel(loop.o.skills)
    if(o.print){
      if(!prompt&&!process.stdin.isTTY){process.stdin.setEncoding('utf8');for await(const b of process.stdin)prompt+=b}
      if(!prompt.trim())throw Error('Missing prompt')
      const [cmd]=prompt.split(/\s+/)
      if(cmd==='/help')return print(menu.help)
      if(cmd.startsWith('/')&&!loop.o.skills.has(cmd.slice(1))){
        process.exitCode=1
        throw Error(menu.suggest(cmd))
      }
      return await run(prompt.replace(/^say\s+(?=\/)/,''))
    }
    const tty=process.stdin.isTTY&&process.stdout.isTTY&&o.outputFormat==='text'
    const terminal=tty?terminalInput(s.cwd,menu.names,onInterrupt):undefined
    const rl=terminal?undefined:createInterface({input:process.stdin,terminal:false,crlfDelay:Infinity})
    const lines=rl?.[Symbol.asyncIterator]()
    const closing=new AbortController()
    const close=()=>{closing.abort();terminal?.close();rl?.close()}
    const keys=interrupts(cancel,close,()=>{
      if(terminal){console.log('\nPress Ctrl+C again to exit.');terminal.refresh()}
    })
    interrupt=keys.press
    async function question(q:string,main=false){
      if(terminal)return terminal.question(q,busy?.signal??closing.signal,main)
      // A terminal relay can pass paste markers even when stdin is a pipe.
      // readline has normalized CR/LF boundaries. Only commit an unframed EOL.
      let value='',ready=false
      const feed=pasteDecoder(chunk=>{value+=chunk;ready=chunk.endsWith('\n')},paste=>value+=paste)
      while(!ready){
        const line=await lines!.next()
        if(line.done)throw Error('End of input')
        feed(line.value+'\n')
      }
      return value.slice(0,-1)
    }
    loop.o.ask=(q:string)=>question(redact(q)+' ')
    let reviews=Promise.resolve()
    loop.o.approve=(name:string,input:any,reason:string,grantable:boolean)=>{
      const task=reviews.then(()=>approval(question,s.cwd,name,input,reason,grantable))
      reviews=task.then(()=>{},()=>{})
      return task
    }
    try{
      let initial=prompt
      while(true){
        let entry
        keys.prompt()
        const label=redact('['+loop.o.mode+' | '+loop.provider.model+'] > ')
        try{entry=initial||await question(label,true);initial=''}catch{break}
        keys.busy()
        const [cmd,v]=entry.split(/\s+/)
        try{
          if(!entry.trim())continue
          if(/^say\s+\//.test(entry)){await run(entry.replace(/^say\s+/,''));continue}
          if(entry.startsWith('!')&&entry.includes('\n')){await run(entry);continue}
          if(cmd==='/help'){print(menu.help);continue}
          if(cmd==='/exit')break
          else if(cmd==='/status')print({session:s.id,turns:loop.turns,cwd:s.cwd,mode:loop.o.mode,model:loop.provider.model})
          else if(cmd==='/usage')print(loop.billing)
          else if(cmd==='/context')print({messages:s.messages.length,estimated_tokens:tokens(s.messages),tools:loop.tools.pool().map(t=>t.name)})
          else if(cmd==='/model'){
            await loop.switchModel(v)
            o.auth.model=loop.provider.model
            print(loop.provider.model)
          }
          else if(cmd==='/login'||cmd==='/config'){
            const parts=entry.split(/\s+/).slice(1)
            if(cmd==='/config'&&!parts.length){print(status(o.auth));continue}
            const changes:any={}
            if(cmd==='/login'&&parts.length&&!parts[0].startsWith('--'))changes.apiKey=parts.shift()
            while(parts.length){
              const field=parts.shift()!.replace(/^--/,'').replace('api-key','apiKey').replace('base-url','baseURL')
              if(!['apiKey','model','provider','baseURL'].includes(field)||!parts.length)throw Error('Expected provider, model, baseURL or apiKey and a value')
              changes[field]=parts.shift()
            }
            const switched=changes.provider&&changes.provider!==o.auth.provider
            const config=resolveAuth({...(!switched?o.auth:{}),...changes,cwd})
            if(cmd==='/login'&&!config.apiKey)throw Error('Supply /login KEY or /login --api-key KEY')
            if(config.model!==loop.provider.model)await loop.hook('PreModelSwitch',{from:loop.provider.model,to:config.model})
            await loop.hook('ConfigChange',{fields:Object.keys(changes),provider:config.provider,model:config.model})
            const includeKey=cmd==='/login'||!!changes.apiKey
            saveAuth(cwd,config,false,includeKey)
            if(includeKey)config.source=config.apiKey?'workspace':'none'
            else if(!switched)config.source=o.auth.source
            o.auth=loop.o.auth=config
            loop.provider=createProvider(o)
            loop.persist()
            print(status(config))
          }
          else if(cmd==='/permissions'){if(v)loop.setMode(v);print(loop.o.mode)}
          else if(cmd==='/plan'){loop.setMode('plan');print('plan (read-only). Use /permissions default or approve ExitPlanMode to exit.')}
          else if(await command(loop,entry,print))continue
          else if(cmd==='/retry'){const p=loop.requeue();if(p)await run(p);else print('No recent interrupted prompt')}
          else if(cmd.startsWith('/')&&!loop.o.skills.has(cmd.slice(1)))print(menu.suggest(cmd))
          else await run(entry)
        }catch(e:any){print(e.message)}
      }
    }finally{close()}
  }finally{process.off('SIGINT',onInterrupt)}
}
main(process.argv.slice(2)).catch(e=>{console.error(redact(e.message));process.exitCode=1})
