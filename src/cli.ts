#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline/promises'
import {resolveAuth,status,saveAuth,logout} from './core/auth.ts'
import {discoverAgents,discoverSkills,skillList,extraDirectories} from './core/skills.ts'
import {managePlugin} from './core/plugins.ts'
import {createProvider} from './providers/index.ts'
import {Hooks} from './core/hooks.ts'
import {settingsFor,configWarning} from './core/config.ts'
import {panel,pasteDecoder,terminalInput} from './core/input.ts'
import {promptAudit,snapshot} from './core/prompt-assembler.ts'
import {Session,sessions,projectStateRoot} from './core/session.ts'
import {command,display,inlineFiles,approval} from './core/repl.ts'
import {interrupts} from './core/terminal.ts'
import {loadSchema} from './core/schema.ts'
import {Loop} from './core/loop.ts'
import {modes} from './core/permissions.ts'
import {redact,protectKey,safeJSON} from './core/guardrails.ts'
import {canonical,readConfig,save,tokens,outputLimit,effortLevel,positive} from './core/shared.ts'
import {streamImage} from './tools/files.ts'
import {agents,worktree} from './tools/tasks.ts'
import {getCACertificates,setDefaultCACertificates} from 'node:tls'
import {intervalToCron} from './tools/cron.ts'

const version='2.1.358-slim.1'
const builtinSkillNames=new Set(['review','code-review','claude-api','security-review','simplify','verify','batch','debug'])
const help=[
 'slim-cc '+version+' [flags] [prompt]',
 'auth login|status|logout [--global] | --provider anthropic|openai|responses --api-key KEY --base-url URL --model NAME',
 'skills | agents [--agents JSON|PATH] | --agent NAME | --worktree, -w [name] --effort low|medium|high|xhigh|max --json-schema JSON|PATH (-p)',
 'sessions list | purge [--dry-run] [--yes] [path] | plugin list|validate|init|install|enable|disable|uninstall [arg]',
 'doctor | mcp list|get|add|add-json|remove|reset-project-choices|serve',
 '--version --help --init --init-only --maintenance -p --print --input-format text|stream-json --output-format text|json|stream-json',
 '--model NAME --fallback-model NAME --mode, --permission-mode '+modes.join('|')+' --dangerously-skip-permissions',
 '--tools LIST --allowedTools LIST --disallowedTools LIST --mcp-config JSON|PATH --strict-mcp-config',
 '--max-tokens N --context-window N --autocompact auto|N --max-turns N --max-budget-usd USD --add-dir PATH (repeatable)',
 '--system-prompt TEXT --system-prompt-file PATH --append-system-prompt TEXT --append-system-prompt-file PATH',
 '--append-subagent-system-prompt TEXT --append-subagent-system-prompt-file PATH --exclude-dynamic-system-prompt-sections',
 '--setting-sources LIST --plugin-dir PATH (repeatable) --teammate-mode auto|in-process|tmux --betas LIST',
 '--permission-prompts host|none --replay-user-messages --include-partial-messages --forward-subagent-text',
 '--disable-slash-commands --include-hook-events --brief --restricted --safe-mode --bare -d, --debug [filter] --debug-file PATH',
 '-c, --continue -r, --resume [ID|NAME] --fork-session --session-id UUID -n, --name NAME --no-session-persistence --settings JSON|PATH',
 '/help /status /doctor /context /usage /cost /stats /model /effort /fast /permissions /mode /allowed-tools /autocompact /plan',
 '/login /config /theme /vim /debug /init /memory /diff /rewind [N] /clear /new /goal /history /branches /resume /rename /fork /export /copy',
 '/add-dir /cd /mcp /hooks /agents /skills /plugin /reload-plugins /todos /tasks /loop /schedule /btw /compact /retry /exit /quit',
 '/review /code-review [--stack | --base BRANCH] /security-review /simplify /verify /batch /<skill-name> [args] @file !command'
].join('\n')
const print=(v:any)=>console.log(typeof v==='string'?redact(v):safeJSON(v))
const local=path.resolve('.clone','mcp.json')
function writeMcpScope(scope:string,name:string,spec?:any){
  if(scope==='local'){
    const servers=readConfig(local)
    if(spec)servers[name]=spec;else delete servers[name]
    save(local,JSON.stringify(servers,null,2))
    return
  }
  const file=scope==='project'?path.resolve('.mcp.json'):path.join(os.homedir(),'.claude-code-clone','settings.json')
  const data=fs.existsSync(file)?readConfig(file):{}
  data.mcpServers??={}
  if(spec)data.mcpServers[name]=spec;else delete data.mcpServers[name]
  save(file,JSON.stringify(data,null,2))
}
async function mcpServe(o:any){
  const loop=new Loop({...o,noSessionPersistence:true})
  try{
    const exposed=()=>loop.tools.pool().filter(t=>!['Agent','SendMessage'].includes(t.name))
    const write=(msg:any)=>process.stdout.write(JSON.stringify(msg)+'\n')
    for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
      if(!line.trim())continue
      let req:any
      try{req=JSON.parse(line)}catch{write({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});continue}
      if(req.id===undefined)continue
      try{
        if(req.method==='initialize'){
          write({jsonrpc:'2.0',id:req.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'slim-cc',version}}})
        }else if(req.method==='tools/list'){
          const tools=exposed().map((t:any)=>({
            name:t.name,description:t.description,inputSchema:t.input_schema
          }))
          write({jsonrpc:'2.0',id:req.id,result:{tools}})
        }else if(req.method==='tools/call'){
          const name=req.params?.name,input=req.params?.arguments||{}
          if(!exposed().some(t=>t.name===name))throw Error('Unknown or unavailable tool')
          const r=await loop.tool({name,input,id:randomUUID()})
          const content=typeof r.content==='string'?[{type:'text',text:r.content}]:
            r.content.map(b=>({type:'image',mimeType:b.source.media_type,data:b.source.data}))
          write({jsonrpc:'2.0',id:req.id,result:{content,isError:r.is_error}})
        }else if(req.method==='resources/list'){
          write({jsonrpc:'2.0',id:req.id,result:{resources:[]}})
        }else if(req.method==='prompts/list'){
          write({jsonrpc:'2.0',id:req.id,result:{prompts:[]}})
        }else{
          write({jsonrpc:'2.0',id:req.id,error:{code:-32601,message:'Method not found: '+req.method}})
        }
      }catch(e:any){
        write({jsonrpc:'2.0',id:req.id,error:{code:-32000,message:redact(e.message)}})
      }
    }
  }finally{await loop.close()}
}
async function mcp(args:string[],o?:any){
  if(!args.length||args.includes('--help')||args.includes('-h'))return print(help)
  const command=args[0]
  if(command==='list')return print(Object.keys(settingsFor(process.cwd()).mcpServers))
  if(command==='reset-project-choices'){
    if(fs.existsSync(local))save(local,JSON.stringify({},null,2))
    return print({reset:true,path:local})
  }
  if(command==='serve')return await mcpServe(o||{})
  let transport='',scope='local'
  const env:Record<string,string>={},headers:Record<string,string>={},rest:string[]=[]
  const raw=[...args.slice(1)]
  while(raw.length){
    const a=raw.shift()!
    if(a==='--'){rest.push(...raw);break}
    if((a==='-t'||a==='--transport')&&raw.length){transport=raw.shift()!;continue}
    if((a==='-s'||a==='--scope')&&raw.length){scope=raw.shift()!;continue}
    if((a==='-e'||a==='--env')&&raw.length){const kv=raw.shift()!,eq=kv.indexOf('=');if(eq>0)env[kv.slice(0,eq)]=kv.slice(eq+1);continue}
    if((a==='-H'||a==='--header')&&raw.length){const h=raw.shift()!,c=h.indexOf(':');if(c>0)headers[h.slice(0,c).trim()]=h.slice(c+1).trim();continue}
    rest.push(a)
  }
  if(!['local','project','user'].includes(scope))throw Error('Invalid MCP scope '+scope)
  const [name,cmd,...argv]=rest
  if(!name||!/^[a-zA-Z0-9_-]+$/.test(name)||name.includes('__'))throw Error('Expected MCP server name')
  if(command==='get'){
    const all=settingsFor(process.cwd()).mcpServers
    if(!Object.hasOwn(all,name))throw Error('Unknown MCP server '+name)
    return print({name,...all[name]})
  }
  if(command==='add'&&cmd){
    const isUrl=/^https?:/.test(cmd)||transport==='http'||transport==='sse'
    const spec:any=isUrl?{...(transport?{type:transport}:{}),url:cmd,...(Object.keys(headers).length?{headers}:{})}:
      {...(transport?{type:transport}:{}),command:cmd,args:argv,...(Object.keys(env).length?{env}:{})}
    writeMcpScope(scope,name,spec)
  }else if(command==='add-json'&&cmd){
    const payload=cmd==='-'?fs.readFileSync(0,'utf8'):cmd
    const spec=JSON.parse(payload)
    if(!spec||typeof spec!=='object'||Array.isArray(spec))throw Error('Invalid MCP server JSON')
    writeMcpScope(scope,name,spec)
  }else if(command==='remove')writeMcpScope(scope,name)
  else throw Error(help)
  print({command,name,scope})
}
function splitRules(raw:string){
  const out:string[]=[]
  let cur='',depth=0
  for(const ch of raw){
    if(ch==='(')depth++
    else if(ch===')'&&depth>0)depth--
    if(depth===0&&(ch===','||/\s/.test(ch))){if(cur){out.push(cur);cur=''}}
    else cur+=ch
  }
  if(cur)out.push(cur)
  return out
}
function loadMcpEntry(v:string){
  const data=v.trim().startsWith('{')?JSON.parse(v):readConfig(v,false)
  return data.mcpServers&&typeof data.mcpServers==='object'&&!Array.isArray(data.mcpServers)?data.mcpServers:data
}
function mergeSettings(base:any,next:any){
  const out={...base,...next}
  for(const k of ['hooks','permissions','mcpServers']){
    if(base[k]||next[k])out[k]={...base[k],...next[k]}
  }
  if(base.permissions&&next.permissions){
    for(const k of ['allow','ask','deny','additionalDirectories']){
      if(Array.isArray(base.permissions[k])&&Array.isArray(next.permissions[k]))out.permissions[k]=[...base.permissions[k],...next.permissions[k]]
    }
  }
  if(base.hooks&&next.hooks){
    for(const k of Object.keys(next.hooks)){
      if(Array.isArray(base.hooks[k])&&Array.isArray(next.hooks[k]))out.hooks[k]=[...base.hooks[k],...next.hooks[k]]
    }
  }
  return out
}
function parse(argv:string[]){
  const opts:any={},words=[]
  let settings:any={},cliAllow:string[]=[],cliDeny:string[]=[],cliMcp:any={}
  while(argv.length){
    let arg=argv.shift()!
    if(arg==='--'){words.push(...argv);break}
    if(!arg.startsWith('-')){words.push(arg);continue}
    let inline:string|undefined
    if(arg.startsWith('--')&&arg.includes('=')){
      const eq=arg.indexOf('=')
      inline=arg.slice(eq+1)
      arg=arg.slice(0,eq)
    }
    if((arg==='--stack'||arg==='--base')&&words[0]==='/code-review'){words.push(inline===undefined?arg:arg+'='+inline);continue}
    if(arg==='-p'||arg==='--print'){opts.print=true;continue}
    if(arg==='-c'){opts.continue=true;continue}
    if(arg==='-r'){
      if(argv.length&&!argv[0].startsWith('-'))opts.resume=argv.shift()
      else opts.continue=true
      continue
    }
    if(arg==='-n'){arg='--name'}
    if(arg==='-d'||arg==='--debug'){
      opts.debug=true
      if(inline)opts.debugFilter=inline
      continue
    }
    if(arg==='-w'||arg==='--worktree'){
      opts.worktreeName=inline??(argv.length&&!argv[0].startsWith('-')?argv.shift():'')
      continue
    }
    const key=arg.slice(2).replace(/-([a-z])/g,(_,x)=>x.toUpperCase())
    if(['init','initOnly','maintenance','global','continue','forkSession','noSessionPersistence','strictMcpConfig','bare','verbose','disableSlashCommands','includeHookEvents','allowDangerouslySkipPermissions','replayUserMessages','includePartialMessages','forwardSubagentText','brief','restricted','safeMode'].includes(key)){
      opts[key]=true;continue
    }
    if(key==='dangerouslySkipPermissions'){opts.mode='bypassPermissions';continue}
    if(key==='excludeDynamicSystemPromptSections'){opts.moveContext=true;continue}
    if(key==='resume'&&inline===undefined&&(!argv.length||argv[0].startsWith('-'))){opts.continue=true;continue}
    const v=inline??argv.shift()
    if(v===undefined)throw Error('Value required for '+arg)
    if(key==='apiKey')protectKey(v)
    if(key==='settings')settings=mergeSettings(settings,v.trim().startsWith('{')?JSON.parse(v):readConfig(v,false))
    else if(key==='jsonSchema')opts.jsonSchema=loadSchema(v)
    else if(key==='maxTokens')opts.maxTokens=outputLimit(v)
    else if(key==='baseUrl')opts.baseURL=v
    else if(key==='agents')opts.agents=v.trim().startsWith('{')?JSON.parse(v):readConfig(v,false)
    else if(key==='addDir')(opts.addDir??=[]).push(v)
    else if(key==='pluginDir')(opts.pluginDirs??=[]).push(v)
    else if(key==='betas')(opts.betas??=[]).push(...splitRules(v))
    else if(key==='permissionMode')opts.mode=v
    else if(key==='permissionPrompts'){
      if(!['host','none'].includes(v))throw Error('Invalid --permission-prompts (expected host|none)')
      opts.permissionPrompts=v
    }else if(key==='teammateMode'){
      if(!['auto','in-process','tmux','iterm2'].includes(v))throw Error('Invalid --teammate-mode')
      opts.teammateMode=v
    }else if(key==='debugFile'){opts.debug=true;opts.debugFile=v}
    else if(key==='autocompact'){
      if(v==='auto')opts.autoCompactWindow=undefined
      else{
        const n=+v
        if(!Number.isInteger(n)||n<100000)throw Error('Invalid --autocompact (expected auto or integer >= 100000)')
        opts.autoCompactWindow=n
      }
    }else if(key==='allowedTools')cliAllow.push(...splitRules(v))
    else if(key==='disallowedTools')cliDeny.push(...splitRules(v))
    else if(key==='tools'){
      const t=v.trim()
      if(t===''){opts.builtInTools=[]}
      else if(t==='default'){opts.builtInTools=undefined}
      else opts.builtInTools=[...(opts.builtInTools||[]),...splitRules(t)]
    }else if(key==='mcpConfig')cliMcp={...cliMcp,...loadMcpEntry(v)}
    else if(key==='systemPromptFile')opts.systemPrompt=fs.readFileSync(v,'utf8')
    else if(key==='appendSystemPromptFile')opts.appendSystemPrompt=fs.readFileSync(v,'utf8')
    else if(key==='appendSubagentSystemPromptFile')opts.appendSubagentSystemPrompt=fs.readFileSync(v,'utf8')
    else if(key==='settingSources'){
      const list=v.split(',').map((s:string)=>s.trim()).filter(Boolean)
      if(list.some((s:string)=>!['user','project','local'].includes(s)))throw Error('Invalid --setting-sources')
      opts.settingSources=list
    }else if(key==='name')opts.sessionName=v
    else if(['maxTurns','maxBudgetUsd','contextWindow'].includes(key)){
      if(!Number.isFinite(+v)||+v<0||['maxTurns','contextWindow'].includes(key)&&(!Number.isInteger(+v)||key==='contextWindow'&&+v<=0))throw Error('Invalid '+arg)
      opts[key]=+v
    }else if(['provider','apiKey','effort','model','fallbackModel','mode','agent','systemPrompt','appendSystemPrompt','appendSubagentSystemPrompt','resume','sessionId','inputFormat','outputFormat'].includes(key))opts[key]=v
    else throw Error('Unknown option '+arg)
  }
  if(cliAllow.length||cliDeny.length){
    settings=mergeSettings(settings,{permissions:{...(cliAllow.length?{allow:cliAllow}:{}),...(cliDeny.length?{deny:cliDeny}:{})}})
  }
  if(Object.keys(cliMcp).length)settings=mergeSettings(settings,{mcpServers:cliMcp})
  if(opts.strictMcpConfig)settings.strictMcpConfig=true
  if(opts.bare)settings.bare=true
  if(opts.restricted)settings.restricted=true
  if(opts.safeMode)settings.safeMode=true
  if(opts.pluginDirs)settings.pluginDirs=opts.pluginDirs
  if(opts.settingSources)settings.settingSources=opts.settingSources
  const o:any={inputFormat:'text',outputFormat:'text',...settingsFor(process.cwd(),settings),...opts}
  if(o.restricted&&opts.mode==='bypassPermissions')throw Error('--dangerously-skip-permissions is not allowed in --restricted mode')
  o.explicit={mode:!!(opts.mode||settings.mode||settings.permissions?.defaultMode),model:!!(opts.model||settings.model)}
  if(o.jsonSchema!==undefined&&!o.print)throw Error('--json-schema requires -p')
  o.effort=effortLevel(opts.effort??process.env.CLAUDE_EFFORT??process.env.CLAUDE_CODE_EFFORT_LEVEL??o.effort)
  o.maxTokens=outputLimit(opts.maxTokens??process.env.CLAUDE_MAX_TOKENS??o.maxTokens)
  o.contextWindow=positive(opts.contextWindow??process.env.CLAUDE_CONTEXT_WINDOW??o.contextWindow,500000)
  if(!['text','stream-json'].includes(o.inputFormat)||!['text','json','stream-json'].includes(o.outputFormat))throw Error('Invalid format')
  return {o,prompt:words.join(' ')}
}
function checkBin(name:string){
  try{execFileSync(process.platform==='win32'?'where.exe':'which',[name],{stdio:'ignore',timeout:2000});return true}
  catch{return false}
}
function doctorInfo(o:any,cwd:string,loop?:Loop){
  const active=loop?loop.o:o
  return {
    version,node:process.version,platform:process.platform,cwd,
    ...status(active.auth),apiKeySource:active.auth?.source||'none',
    warnings:active.warnings||[],sandboxEnabled:active.sandbox?.enabled===true,
    mode:active.mode,effort:active.effort||'auto',
    contextWindow:active.contextWindow,maxTokens:active.maxTokens,
    shells:{rg:checkBin('rg'),git:checkBin('git'),bash:checkBin('bash'),pwsh:checkBin('pwsh')},
    mcpServers:Object.keys(active.mcpServers||{}),
    lspServers:Object.keys(active.lspServers||{}),
    plugins:(active.plugins||[]).map((p:any)=>({name:p.name,version:p.version})),
    ...(loop?{session:loop.session.id,turns:loop.turns,diagnostics:loop.diagnostics}:{})
  }
}
function runPurge(args:string[]){
  const dryRun=args.includes('--dry-run'),yes=args.includes('--yes')
  const rest=args.filter(a=>!a.startsWith('-'))
  const targetCwd=canonical(rest[0]||process.cwd())
  const dir=projectStateRoot(targetCwd)
  if(!fs.existsSync(dir))return print({target:dir,exists:false,removed:false})
  if(canonical(dir)!==dir)throw Error('Unsafe purge path '+dir)
  const files=fs.readdirSync(dir)
  if(dryRun||!yes)return print({target:dir,exists:true,entries:files.length,removed:false,dryRun:!yes||dryRun})
  fs.rmSync(dir,{recursive:true,force:true})
  return print({target:dir,exists:true,entries:files.length,removed:true})
}
async function main(args:string[]){
  if(process.env.CLAUDE_CODE_CERT_STORE==='system')setDefaultCACertificates(getCACertificates('system'))
  const warning=configWarning()
  if(warning)console.error('Warning: '+warning)
  if(args[0]==='sessions'&&args[1]==='list')return print(sessions(process.cwd()))
  if(args[0]==='mcp')return await mcp(args.slice(1))
  if(args[0]==='plugin'||args[0]==='plugins'){
    const [op,...rest]=args.slice(1)
    return print(managePlugin(op||'list',rest.filter(x=>x!=='--json').join(' '),process.cwd()))
  }
  if(args[0]==='purge')return runPurge(args.slice(1))
  if(['--version','-v'].includes(args[0]))return print(version)
  const stop=args.indexOf('--')
  const head=stop<0?args:args.slice(0,stop)
  if(head.includes('--help')||head.includes('-h'))return print(help)
  const {o,prompt}=parse(args)
  const cwd=process.cwd()
  if(prompt==='sessions list')return print(sessions(cwd))
  const extra=extraDirectories(cwd,o)
  if(!o.print&&prompt==='agents')return print([...new Set([...agents,...discoverAgents(cwd,o.agents,extra,o.pluginAgentRoots).keys()])])
  if(!o.print&&prompt==='skills'){
    if(!Object.keys(o.mcpServers||{}).length)return print(skillList(discoverSkills(cwd,extra,o.pluginSkillRoots,o.safeMode)))
    const listing=new Loop(o)
    try{await listing.tools.connect();return print(skillList(listing.o.skills))}
    finally{await listing.close()}
  }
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
  if(!o.print&&prompt==='doctor prompt-audit')return print(promptAudit(snapshot(new Session({cwd,noSessionPersistence:true}),o)))
  if(!o.print&&prompt==='doctor')return print(doctorInfo(o,cwd))
  const stream=o.outputFormat==='stream-json'
  if(stream)o.emit=print
  const workspace=o.worktreeName===undefined?undefined:worktree(cwd,{name:o.worktreeName,baseRef:o.worktree?.baseRef})
  if(workspace){
    o.cwd=workspace.path
    o.addDir=extra
    if(o.permissions)o.permissions={...o.permissions,additionalDirectories:[]}
  }
  let loop:Loop|undefined
  try{
    loop=new Loop(o)
    loop.session.attach()
    if(o.init||o.initOnly||o.maintenance)await loop.hook('Setup',{trigger:o.maintenance?'maintenance':'init'})
    if(o.initOnly)return
    for(const notice of [...loop.o.snapshot.warnings,...(o.warnings||[]).filter((x:string)=>!x.startsWith('CLAUDE_CONFIG_DIR'))])
      console.error('Warning: '+redact(notice))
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
  let s=loop.session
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
  if(o.print)process.on('SIGTERM',cancel)
  async function run(p:string,attachments?:any[],blocks:any[]=[]){
    const now=Date.now(),before=loop.turns
    let result='',is_error=false
    ui?.reset()
    busy=new AbortController()
    try{
      const images=[]
      for(const b of blocks.filter(b=>b?.type==='image'&&b.source?.type==='base64')){
        try{images.push(streamImage(b))}
        catch(e:any){
          if(!/Damaged PNG/.test(e.message))throw e
          p+='\n[Skipped damaged PNG]'
        }
      }
      if(o.inputFormat==='text')p=await inlineFiles(loop,p,images,attachments??=[])
      result=await loop.turn(p,busy.signal,attachments,images)
    }catch(e:any){
      ui?.interrupted()
      result=busy?.signal.aborted?loop.interruptedReply||'Interrupted':e.message
      is_error=true
      if(o.print||e.message==='max_tokens_truncated')process.exitCode=1
    }finally{busy=undefined;ui?.ready()}
    const structured=!is_error&&o.jsonSchema!==undefined?{structured_output:JSON.parse(result)}:{}
    const earlier=o.print&&o.outputFormat==='json'&&loop.earlierResults.length?{earlier_results:loop.earlierResults}:{}
    const record={...structured,...earlier,type:'result',subtype:is_error?'error':'success',is_error,result,session_id:s.id,num_turns:loop.turns-before,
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
          if(r.subtype==='add_dir'&&r.dir)await loop.addDirectory(r.dir)
          print({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{session_id:s.id,model:loop.provider.model}}})
        }else if(frame.type==='user'){
          loop.searchController?.abort()
          if(o.replayUserMessages)print(frame)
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
    if(!o.print)await loop.tools.connect()
    const menu=panel(loop.o.skills)
    if(o.print){
      if(!prompt&&!process.stdin.isTTY){process.stdin.setEncoding('utf8');for await(const b of process.stdin)prompt+=b}
      if(!prompt.trim())throw Error('Missing prompt')
      const [cmd]=prompt.split(/\s+/)
      if(cmd==='/help')return print(menu.help)
      if(!loop.o.skills.has(cmd.slice(1))&&/^\/[^\s:]+:/.test(prompt))await loop.tools.connect()
      if(cmd.startsWith('/')&&!loop.o.skills.has(cmd.slice(1))&&!builtinSkillNames.has(cmd.slice(1))){
        process.exitCode=1
        throw Error(menu.suggest(cmd))
      }
      return await run(prompt.replace(/^say\s+(?=\/)/,''))
    }
    const tty=process.stdin.isTTY&&process.stdout.isTTY&&o.outputFormat==='text'
    if(tty&&!o.auth.apiKey){
      const variable=o.auth.provider==='anthropic'?'ANTHROPIC_API_KEY':'OPENAI_API_KEY'
      console.log('No API key configured. Set '+variable+' before launch, or use /login KEY for this project. Use /config to check settings.')
    }
    const terminal=tty?terminalInput(s.cwd,menu.names,onInterrupt,process.stdin,process.stdout,step=>{
      if(!step){loop.stopAgents();return 'Stopping active and queued agents'}
      const levels=['low','medium','high','xhigh','max']
      const level=levels[Math.max(0,Math.min(4,levels.indexOf(loop.o.effort||'medium')+step))]
      loop.o.effort=loop.hooks.effort=level
      return 'Effort '+level
    }):undefined
    if(terminal)loop.o.onScheduled=(job:any)=>terminal.scheduled('Scheduled reminder: '+job.prompt)
    const rl=terminal?undefined:createInterface({input:process.stdin,terminal:false,crlfDelay:Infinity})
    const lines=rl?.[Symbol.asyncIterator]()
    const closing=new AbortController()
    const close=()=>{closing.abort();terminal?.close();rl?.close()}
    const keys=interrupts(cancel,close,()=>{
      if(terminal){console.log('\nPress Ctrl+C again to exit.');terminal.refresh()}
    })
    interrupt=keys.press
    async function question(q:string,main=false,review=false){
      if(terminal)return terminal.question(q,busy?.signal??loop.controller?.signal??closing.signal,main,review)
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
        try{
          const job=!initial&&s.ownsTimers()&&loop.scheduledQueue.shift()
          entry=initial||(job?'Scheduled reminder: '+job.prompt:await question(label,true));initial=''
        }catch{break}
        keys.busy()
        const [cmd,v]=entry.split(/\s+/)
        try{
          if(!entry.trim())continue
          if(/^say\s+\//.test(entry)){await run(entry.replace(/^say\s+/,''));continue}
          if(entry.startsWith('!')&&entry.includes('\n')){await run(entry);continue}
          if(cmd==='/help'){print(menu.help);continue}
          if(cmd==='/exit'||cmd==='/quit')break
          else if(cmd==='/status')print({session:s.id,turns:loop.turns,cwd:s.cwd,mode:loop.o.mode,model:loop.provider.model,
            goal:s.goal,warnings:[...loop.o.snapshot.warnings,...(o.warnings||[]),s.saveWarning].filter(Boolean)})
          else if(cmd==='/doctor'&&v==='prompt-audit')print(promptAudit(loop.o.snapshot))
          else if(cmd==='/goal'){
            const goal=entry.slice(5).trim()
            if(!goal)print({goal:s.goal||null})
            else if(['clear','stop','off'].includes(goal)){s.setGoal();print('Goal cleared')}
            else{s.setGoal(goal);await run(goal)}
          }
          else if(cmd==='/doctor')print(doctorInfo(o,s.cwd,loop))
          else if(cmd==='/usage')print(loop.billing)
          else if(cmd==='/context')print({messages:s.messages.length,estimated_tokens:tokens(s.messages),tools:loop.tools.pool().map(t=>t.name)})
          else if(cmd==='/model'){
            await loop.switchModel(v)
            o.auth.model=loop.provider.model
            print(loop.provider.model)
          }
          else if(cmd==='/btw'){
            const q=entry.slice(4).trim()
            if(!q)throw Error('Use /btw <question>')
            print(await loop.btw(q))
          }
          else if(cmd==='/resume'){
            if(!v){print(sessions(s.cwd));continue}
            const next=new Session({cwd:s.cwd,resume:v,noSessionPersistence:!s.persistent})
            s.detach()
            loop.resetScheduled()
            next.attach()
            loop.session=next
            loop.tools.s=next
            loop.hooks.session=next
            s=next
            o.sessionId=loop.o.sessionId=next.id
            loop.o.sessionRoot=next.root
            loop.grants.clear()
            loop.pending=undefined
            loop.contexts=[]
            loop.o.mode=o.mode||'default'
            loop.o.previousMode=undefined
            loop.restoreSettings(o.explicit)
            o.auth.model=loop.provider.model
            print({session:next.id,...(next.state.name?{name:next.state.name}:{}),messages:next.messages.length,mode:loop.o.mode,model:loop.provider.model,overrides:loop.overrides,notice:'Read files again before editing (stale_read).'})
          }
          else if(cmd==='/loop'){
            const body=entry.slice(5).trim()
            if(!body)throw Error('Use /loop [interval] <prompt>')
            const first=body.split(/\s+/)[0]
            const parsed=intervalToCron(first)
            const rest=parsed?body.slice(first.length).trim():body
            const spec=parsed??intervalToCron('10m')!
            if(!rest)throw Error('Use /loop [interval] <prompt>')
            s.claim()
            const task=loop.tools.scheduler.create({cron:spec.cron||'*/10 * * * *',prompt:rest,recurring:true,durable:false,intervalMs:spec.delayMs})
            print({scheduled:task.id,cron:task.cron,interval:spec.human,prompt:rest})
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
            const prevModel=loop.provider.model
            if(config.model!==prevModel)await loop.hook('PreModelSwitch',{from:prevModel,to:config.model})
            await loop.hook('ConfigChange',{fields:Object.keys(changes),provider:config.provider,model:config.model})
            const includeKey=cmd==='/login'||!!changes.apiKey
            saveAuth(cwd,config,false,includeKey)
            if(includeKey)config.source=config.apiKey?'workspace':'none'
            else if(!switched)config.source=o.auth.source
            o.auth=loop.o.auth=config
            loop.provider=createProvider(o)
            loop.persist()
            if(config.model!==prevModel)await loop.hook('PostModelSwitch',{from:prevModel,to:config.model})
            print(status(config))
          }
          else if(cmd==='/permissions'||cmd==='/mode'){
            if(v)loop.setMode(v)
            const p=loop.o.permissions
            print(!v&&cmd==='/permissions'&&p?{mode:loop.o.mode,allow:p.allow||[],deny:p.deny||[],ask:p.ask||[]}:loop.o.mode)
          }
          else if(cmd==='/plan'){loop.setMode('plan');print('plan (read-only). Use /permissions default or approve ExitPlanMode to exit.')}
          else if(await command(loop,entry,print))continue
          else if(cmd==='/retry'){const p=loop.requeue();if(p)await run(p);else print('No recent interrupted prompt')}
          else if(cmd.startsWith('/')&&!loop.o.skills.has(cmd.slice(1))&&!builtinSkillNames.has(cmd.slice(1)))print(menu.suggest(cmd))
          else await run(entry)
        }catch(e:any){print(e.message)}
      }
    }finally{close()}
  }finally{process.off('SIGINT',onInterrupt);process.off('SIGTERM',cancel)}
}
main(process.argv.slice(2)).catch(e=>{console.error(redact(e.message));process.exitCode=1})
