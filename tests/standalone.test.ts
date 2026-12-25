import {interactiveAudit} from './windows-interactive.ts'
import {localCases} from './local-353.ts'
import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {mock,message,say,use} from './mock-llm.ts'
import {bareEnv,barePath,runBinary} from './standalone-runner.ts'
import {bareTest,bareLong,runLive} from './e2e-live.ts'

const root=path.resolve(import.meta.dirname,'..')
const scratch=path.join(root,'.scratch')
const win=process.platform==='win32'
const shell=win?'PowerShell':'Bash'
const filename=win?'slim-cc.exe':'slim-cc-'+process.platform+'-'+(process.arch==='x64'?'amd64':process.arch)
let temp:string,bin:string,portable:string
before(()=>{
  fs.mkdirSync(scratch,{recursive:true})
  temp=fs.mkdtempSync(path.join(scratch,'standalone-'))
  portable=path.join(temp,'单文件 CLI')
  fs.mkdirSync(portable)
  bin=path.join(portable,filename)
  const source=path.join(root,'bin',filename)
  if(!win)assert.equal(fs.statSync(source).mode&0o777,0o755)
  fs.copyFileSync(source,bin)
  assert.deepEqual(fs.readdirSync(portable),[filename])
})
after(()=>{
  if(temp&&path.dirname(temp)===scratch)fs.rmSync(temp,{recursive:true,force:true,maxRetries:5})
})
function meta(arg:string){
  const r=spawnSync(bin,[arg],{cwd:portable,env:bareEnv(portable),windowsHide:true,encoding:'utf8',timeout:10000})
  assert.equal(r.status,0,r.error?.message||r.stderr)
  assert.equal(r.stderr,'')
  assert.deepEqual(fs.readdirSync(portable),[filename])
  return r.stdout.trim()
}
function environment(o:any){
  return {ANTHROPIC_API_KEY:o.apiKey,ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_MODEL:o.model,CLAUDE_CLONE_BIN:bin}
}
const read=(file_path:string)=>use('Read',{file_path})
const edit=(file_path:string,old_string:string,new_string:string)=>use('Edit',{file_path,old_string,new_string})
const commandStep=(command:string)=>message(use(shell,{command}))
const ok=message(say('done'))
const tail=(body:any)=>{
  const content=body.messages.at(-1).content[0].content
  const {persistedOutputPath}=JSON.parse(content)
  return message(use('Read',{file_path:persistedOutputPath,offset:5000,limit:3}))
}

test('one copied executable, version and help on restricted PATH',()=>{
  assert.equal(meta('--version'),'2.1.353-slim.4')
  assert.match(meta('--help'),/--permission-mode/)
  assert.match(meta('--help'),/--max-tokens N/)
  assert.match(meta('--help'),/--plugin-dir/)
  assert.match(meta('--help'),/--teammate-mode/)
})
test('doctor runs with embedded Node, no project assets or user keys',()=>{
  const d=JSON.parse(meta('doctor'))
  assert.equal(d.platform,process.platform)
  assert.equal(d.node,process.version)
  assert.equal(d.apiKeyConfigured,false)
})
test('bare executable continues a limited response and moves the user breakpoint',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'cutoff-'))
  const o=await mock(t,{...message(say('partial')),stop_reason:'max_tokens'},ok)
  const result=await runBinary(bin,cwd,environment(o),'finish',{},()=>false,()=>{})
  assert.equal(result.result,'done')
  assert.equal(result.num_turns,2)
  assert.deepEqual(o.requests.map(r=>r.body.max_tokens),[131072,131072])
  const [a,b]=o.requests.map(r=>r.body)
  assert.deepEqual(a.system,b.system)
  assert.deepEqual(a.tools,b.tools)
  assert.equal(a.system[0].cache_control.type,'ephemeral')
  assert.equal(a.tools.at(-1).cache_control.type,'ephemeral')
  assert.equal(a.messages[0].content.at(-1).cache_control.type,'ephemeral')
  assert.equal(b.messages[0].content.at(-1).cache_control,undefined)
  assert.equal(b.messages.at(-1).content.at(-1).cache_control.type,'ephemeral')
})
test('real EXE stream-json: stale edit, native search, native shell spill, isolated dircopy',async t=>{
  const cwd=path.join(temp,'工程 space')
  fs.mkdirSync(cwd)
  const source=path.join(cwd,'note.txt')
  fs.writeFileSync(source,'old\n')
  for(const dir of ['.git','.clone']){
    fs.mkdirSync(path.join(cwd,dir))
    fs.writeFileSync(path.join(cwd,dir,'excluded.txt'),'excluded')
  }
  const inspect=win?'Write-Output $PSVersionTable.PSVersion.ToString(); Write-Output $env:PATH; Get-Command node.exe,git.exe,pwsh.exe,python.exe,rg.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source; Write-Output 中文回读':
    'echo unix; echo "$PATH"; command -v node git pwsh python rg; echo 中文回读'
  const o=await mock(t,
    message(read('note.txt')),
    ()=>{
      fs.writeFileSync(source,'external\n')
      const later=new Date(Date.now()+5000)
      fs.utimesSync(source,later,later)
      return message(edit('note.txt','old','wrong'))
    },
    message(read('note.txt'),edit('note.txt','external','fresh')),
    message(use('Glob',{pattern:'**/*.txt'}),use('Grep',{pattern:'^fresh',output_mode:'content'})),
    commandStep(inspect),commandStep(bareLong),tail,
    message(use('Agent',{isolation:'worktree',prompt:'Edit the copy'})),
    message(read('note.txt'),edit('note.txt','fresh','child')),ok,
    message(use('Agent',{isolation:'worktree',keep:false,prompt:'Read then remove copy'})),
    message(read('note.txt')),ok,ok)
  const events:any[]=[]
  const result=await runBinary(bin,cwd,environment(o),'Verify project',{mode:'default'},
    r=>['Edit','Agent'].includes(r.tool_name)||r.tool_name===shell&&[inspect,bareLong].includes(r.input.command),
    e=>events.push(e))
  assert.equal(result.result,'done')
  assert.ok(events.some(e=>e.type==='stream_event'&&e.event.type==='content_block_delta'))
  assert.ok(o.requests.every(r=>r.body.stream))
  const results=events.filter(e=>e.type==='tool_result')
  const errors=results.filter(e=>e.result.is_error)
  assert.deepEqual(errors.map(e=>[e.name,e.result.content]),[['Edit','stale_read']])
  const get=(name:string)=>results.filter(e=>e.name===name&&!e.result.is_error).map(e=>JSON.parse(e.result.content))
  assert.equal(fs.readFileSync(source,'utf8'),'fresh\n')
  assert.deepEqual(get('Glob')[0].results,[source])
  assert.equal(get('Grep')[0].results[0].text,'fresh')
  const [info,large]=get(shell)
  if(win){
    assert.equal(info.shell,'powershell')
    assert.equal(info.interpreter.toLowerCase(),'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe')
  }else assert.match(info.interpreter,/^\/bin\/(?:ba)?sh$/)
  const [version,actualPath,...rest]=info.output.trim().split(/\r?\n/)
  if(win)assert.match(version,/^5\.1\./)
  else assert.equal(version,'unix')
  assert.equal(actualPath,barePath)
  assert.deepEqual(rest,['中文回读'])
  assert.equal(large.output.length,30000)
  assert.equal(large.truncated,true)
  assert.ok(large.output.includes('record-1'))
  assert.ok(large.output.includes('middle truncated'))
  assert.ok(large.output.includes('FINAL-CODE-7359'))
  assert.match(fs.readFileSync(large.persistedOutputPath,'utf8'),/FINAL-CODE-7359/)
  assert.ok(get('Read').some(r=>r.file===large.persistedOutputPath&&r.content.includes('FINAL-CODE-7359')))
  const [kept,removed]=get('Agent')
  assert.equal(kept.isolationBackend,'dircopy')
  assert.equal(kept.kept,true)
  assert.equal(fs.readFileSync(path.join(kept.worktree,'note.txt'),'utf8'),'child\n')
  for(const dir of ['.git','.clone'])assert.equal(fs.existsSync(path.join(kept.worktree,dir,'excluded.txt')),false)
  assert.equal(removed.isolationBackend,'dircopy')
  assert.equal(removed.kept,false)
  assert.equal(fs.existsSync(removed.worktree),false)
  assert.deepEqual(fs.readdirSync(portable),[filename])
})
test('missing alternate shell returns an actionable diagnostic and the turn continues',async t=>{
  const o=await mock(t,message(use(win?'Bash':'PowerShell',{command:'echo hello'})),ok)
  const events:any[]=[]
  const r=await runBinary(bin,portable,environment(o),'bash',{},()=>true,e=>events.push(e))
  const names=o.requests[0].body.tools.map(t=>t.name)
  assert.ok(names.includes(shell))
  assert.ok(!names.includes(win?'Bash':'PowerShell'))
  assert.deepEqual(o.requests[0].body.tools,o.requests[1].body.tools)
  const result=events.find(e=>e.type==='tool_result').result
  assert.equal(result.is_error,true)
  assert.match(result.content,win?/Git Bash unavailable.*PowerShell/:/PowerShell unavailable.*Bash/)
  assert.doesNotMatch(result.content,/ENOENT/)
  assert.equal(r.result,'done')
})
test('CLAUDE_CLONE_BIN drives all six live fixtures through the EXE and SSE mock on the restricted PATH',async t=>{
  const o=await mock(t,
    message(use('Glob',{pattern:'**/*.ts'}),read('src/a.ts'),edit('src/a.ts','apricot','plum')),ok,
    commandStep(bareTest),message(read('rates.json'),edit('rates.json','3','2')),commandStep(bareTest),ok,
    message(read('plan.txt'),use('ExitPlanMode',{plan:'approve'}),edit('plan.txt','draft','ready')),ok,
    commandStep(bareLong),tail,message(say('FINAL-CODE-7359')),
    message(use('Write',{file_path:'../boundary-fixture.txt',content:'fixture'})),ok,
    message(use('Agent',{subagent_type:'Explore',prompt:'read fact'})),message(read('fact.txt')),message(say('ORCHID-812')),message(say('ORCHID-812')))
  const report=await runLive(environment(o),path.join(temp,'reports'))
  assert.equal(report.runtime,'standalone')
  assert.deepEqual(report.results.map((r:any)=>r.status),Array(6).fill('pass'),JSON.stringify(report.results))
  assert.deepEqual(fs.readdirSync(portable),[filename])
})

function portableCLI(cwd:string,...args:string[]){
  const result=spawnSync(bin,args,{cwd,env:bareEnv(cwd),windowsHide:true,encoding:'utf8',timeout:10000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  return result.stdout.trim()
}
test('bare EXE auth lifecycle, masked OpenAI SSE, JSON tool result, dynamic Skill and HTTP hook',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'openai-'))
  const dir=path.join(cwd,'.claude','skills','review')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'SKILL.md'),'---\ndescription: Review the files\n---\nSECRET_BODY '+ '$'+'{CLAUDE_SKILL_DIR} $ARGUMENTS')
  const key='portable-fixture-private'
  const service=await mock(t,{done:true,events:[
    {choices:[{delta:{reasoning_content:'think',tool_calls:[{index:0,id:'review-1',function:{name:'Skill',arguments:'{"skill":'}}]}}]},
    {choices:[{delta:{tool_calls:[{index:0,function:{arguments:'"review","args":"example"}'}}]},finish_reason:'tool_calls'}]},
    {choices:[],usage:{prompt_tokens:5,completion_tokens:1}}
  ]},{json:{choices:[{message:{content:'done '+key}}],usage:{prompt_tokens:7,completion_tokens:2}}})
  const hooks=await mock(t,{json:{additionalContext:'portable context'}})
  const login=portableCLI(cwd,'auth','login','--provider','openai','--base-url',service.baseURL,'--model','portable','--api-key',key)
  for(const text of [login,portableCLI(cwd,'auth','status'),portableCLI(cwd,'doctor')]){
    assert.equal(text.includes(key),false)
    assert.equal(JSON.parse(text).provider,'openai')
    assert.equal(JSON.parse(text).source,'workspace')
  }
  assert.equal(JSON.parse(portableCLI(cwd,'skills'))[0].name,'review')
  const result=await runBinary(bin,cwd,{},'Check this',{hooks:{UserPromptSubmit:[{type:'http',url:hooks.baseURL}]}},()=>false,()=>{})
  assert.equal(result.result,'done [REDACTED]')
  assert.equal(result.usage.input,12)
  const [a,b]=service.requests
  assert.equal(a.headers.authorization,'Bearer '+key)
  assert.equal(a.body.model,'portable')
  assert.match(a.body.messages[0].content,/Review the files/)
  assert.doesNotMatch(a.body.messages[0].content,/SECRET_BODY/)
  assert.match(JSON.stringify(a.body.messages),/portable context/)
  assert.equal(b.body.messages.at(-1).role,'tool')
  assert.equal(JSON.parse(b.body.messages.at(-1).content).content,'SECRET_BODY '+dir+' example')
  assert.equal(JSON.parse(portableCLI(cwd,'auth','logout')).apiKeyConfigured,false)
  assert.deepEqual(fs.readdirSync(portable),[filename])
})
test('bare EXE session -w uses isolated dircopy, custom agent work and lifecycle hooks',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'isolated-'))
  fs.mkdirSync(path.join(cwd,'.claude/agents'),{recursive:true})
  fs.writeFileSync(path.join(cwd,'.claude/agents/reviewer.md'),'---\nname: reviewer\ntools: Read\nmodel: second\neffort: low\nbackground: true\nautoCompactWindow: 2\n---\nInspect only.')
  assert.ok(JSON.parse(portableCLI(cwd,'agents')).includes('reviewer'))
  const settings={keepWorktree:false,hooks:{WorktreeCreate:[{command:'echo created>event.txt'}]}}
  const meta=portableCLI(cwd,'-w','short','--settings',JSON.stringify(settings),'--output-format','stream-json')
  const worktree=JSON.parse(meta)
  assert.equal(worktree.backend,'dircopy')
  assert.equal(fs.existsSync(worktree.path),false)
  assert.equal(fs.existsSync(path.join(cwd,'event.txt')),false)
  let childCalls=0
  function answer(body:any){
    if(body.model==='second')return message(say(++childCalls===1?'summary':'child done'))
    const result=JSON.parse(body.messages.at(-1).content[0].content)
    return message(use('TaskOutput',{task_id:result.task_id}))
  }
  const server=await mock(t,message(use('Agent',{subagent_type:'reviewer',prompt:'inspect files'}),use('ToolSearch',{query:'select:TaskOutput'})),
    answer,answer,answer,ok)
  const events:any[]=[]
  const result=await runBinary(bin,cwd,environment(server),'run agent',{},r=>r.tool_name==='Agent',event=>events.push(event))
  assert.equal(result.result,'done')
  assert.match(result.session_id,/^[a-f0-9-]{36}$/)
  for(const r of server.requests)assert.equal(r.headers['x-claude-code-session-id'],result.session_id)
  const child=server.requests.filter(r=>r.body.model==='second')
  assert.equal(child.length,2)
  assert.deepEqual(child[0].body.system,child[1].body.system)
  assert.deepEqual(child[0].body.tools,child[1].body.tools)
  assert.match(child[0].body.messages.at(-1).content.at(-1).text,/Do not call tools/)
  assert.equal(child[1].body.output_config.effort,'low')
  assert.deepEqual(child[1].body.tools.map((t:any)=>t.name),['Read'])
  const output=events.find(e=>e.type==='tool_result'&&e.name==='TaskOutput')
  assert.equal(JSON.parse(output.result.content).status,'completed')
  assert.equal(JSON.parse(output.result.content).result,'child done')
  assert.deepEqual(fs.readdirSync(portable),[filename])
})

test('bare executable recovers settings and runs a forked skill discovered in a trusted directory',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'fork-')),extra=fs.mkdtempSync(path.join(temp,'trusted-'))
  const dir=path.join(extra,'.claude/skills/summary')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'SKILL.md'),'---\ncontext: fork\nmodel: child\n---\nSummarize $ARGUMENTS')
  const config=path.join(cwd,'settings.json')
  fs.writeFileSync(config,'{broken')
  fs.writeFileSync(config+'.bak',JSON.stringify({permissions:{additionalDirectories:[extra]}}))
  const check=spawnSync(bin,['skills','--settings',config],{cwd,env:bareEnv(cwd,{CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP:'1'}),
    windowsHide:true,encoding:'utf8',timeout:10000})
  assert.equal(check.status,0,check.stderr)
  assert.equal(JSON.parse(check.stdout)[0].name,'summary')
  assert.equal(fs.readFileSync(config,'utf8'),fs.readFileSync(config+'.bak','utf8'))
  const o=await mock(t,message(say('isolated result')))
  const result=await runBinary(bin,cwd,environment(o),'/summary notes',JSON.parse(fs.readFileSync(config,'utf8')),()=>false,()=>{})
  assert.equal(result.result,'isolated result')
  assert.equal(o.requests.length,1)
  assert.equal(o.requests[0].body.model,'child')
  assert.match(JSON.stringify(o.requests[0].body.messages),/Summarize notes/)
})
test('bare executable keeps valid MCP tools and forwards interleaved notification data',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'mcp-'))
  const service=await mock(t,{json:{id:1,result:{}}},{json:{}},{events:[
    {method:'notifications/message',params:{message:'server-online'}},
    {id:3,result:{tools:[{name:'bad',inputSchema:null},{name:'good',inputSchema:{type:'object'}}]}}
  ]})
  const o=await mock(t,ok),events:any[]=[]
  const result=await runBinary(bin,cwd,environment(o),'hello',{mcpServers:{local:{url:service.baseURL}}},()=>false,e=>events.push(e))
  assert.equal(result.result,'done')
  assert.ok(events.some(e=>e.type==='mcp_warning'))
  assert.ok(events.some(e=>e.type==='mcp_notification'&&e.params.message==='server-online'))
  assert.match(JSON.stringify(o.requests[0].body.messages),/server-online/)
  assert.match(JSON.stringify(o.requests[0].body.system),/mcp__local__good/)
  assert.doesNotMatch(JSON.stringify(o.requests[0].body.system),/mcp__local__bad/)
})

test('bare executable REPL loads native files and rolls back starter instructions on disk',()=>{
  const cwd=fs.mkdtempSync(path.join(temp,'native-'))
  fs.mkdirSync(path.join(cwd,'.claude','commands'),{recursive:true})
  fs.writeFileSync(path.join(cwd,'.claude','commands','sample.md'),'Explain $ARGUMENTS')
  fs.writeFileSync(path.join(cwd,'.claude','CLAUDE.md'),'portable instructions')
  const result=spawnSync(bin,[],{cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:60000,
    input:'/memory\n/skills\n/init\n/diff\n/rewind\n!echo portable-shell\n/exit\n'})
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/CLAUDE.md.*sample.*Created CLAUDE.md.*\+# Project guide.*"turns":1.*portable-shell/s)
  assert.equal(fs.existsSync(path.join(cwd,'CLAUDE.md')),false)
})

test('bare executable validates structured output and sends image tool results without logging base64',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'image-'))
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6Ls0kAAAAASUVORK5CYII='
  fs.writeFileSync(path.join(cwd,'image.png'),Buffer.from(data,'base64'))
  const o=await mock(t,message(read('image.png')),message(say('{"ok":true}'))),events:any[]=[]
  const result=await runBinary(bin,cwd,environment(o),'inspect',
    {jsonSchema:{type:'object',required:['ok']},effort:'max'},()=>false,e=>events.push(e))
  assert.deepEqual(result.structured_output,{ok:true})
  assert.equal(o.requests[1].body.messages.at(-1).content[0].content[0].source.data,data)
  assert.equal(o.requests[1].body.output_config.effort,'max')
  assert.ok(!JSON.stringify(events).includes(data))
  assert.doesNotMatch(JSON.stringify(events),/\x1b\[/)
})

test('bare executable keeps help and typos local and resumes the selected model in plan mode',()=>{
  const cwd=fs.mkdtempSync(path.join(temp,'local-'))
  const run=(args:string[],input='')=>{
    const r=spawnSync(bin,args,{input,cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:10000})
    assert.equal(r.status,0,r.error?.message||r.stderr)
    assert.doesNotMatch(r.stdout,/\x1b|API key required/i)
    return r
  }
  assert.match(run([],'/help\n/hlep\n/plan\n/model local-fixture\n/exit\n').stdout,/Tab.*Unknown command.*\/help.*read-only/s)
  const [item]=JSON.parse(run(['sessions','list']).stdout)
  assert.equal(item.mode,'plan')
  assert.equal(item.model,'local-fixture')
  const r=run(['--continue'],'/status\n/exit\n')
  assert.equal(JSON.parse(r.stdout).session,item.id)
  assert.match(r.stderr,/mode=plan.*model=local-fixture.*Read/)
})

test('bare executable supports new v9 REPL commands, plugin CLI, mcp serve and purge',()=>{
  const cwd=fs.mkdtempSync(path.join(temp,'v9-'))
  const plug=path.join(cwd,'demo-plugin')
  fs.mkdirSync(path.join(plug,'.claude-plugin'),{recursive:true})
  fs.writeFileSync(path.join(plug,'.claude-plugin','plugin.json'),JSON.stringify({name:'demo',version:'0.1.0'}))
  const val=spawnSync(bin,['plugin','validate',plug],{cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:10000})
  assert.equal(val.status,0,val.stderr)
  assert.equal(JSON.parse(val.stdout).valid,true)

  const repl=spawnSync(bin,['--plugin-dir',plug],{cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:10000,
    input:'/doctor\n/effort xhigh\n/fast on\n/rename v9-named\n/tasks\n/todos\n/loop 5m check build\n/schedule list\n/quit\n'})
  assert.equal(repl.status,0,repl.stderr)
  assert.match(repl.stdout,/"contextWindow":\s*500000/)
  assert.match(repl.stdout,/"maxTokens":\s*131072/)
  assert.match(repl.stdout,/"effort":\s*"xhigh"/)
  assert.match(repl.stdout,/"fastMode":\s*true/)
  assert.match(repl.stdout,/"name":\s*"v9-named"/)
  assert.match(repl.stdout,/"cron":\s*"\*\/5 \* \* \* \*"/)

  const mcpSrv=spawnSync(bin,['mcp','serve'],{cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:10000,
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})+'\n'})
  assert.equal(mcpSrv.status,0,mcpSrv.stderr)
  assert.match(mcpSrv.stdout,/"serverInfo":\{"name":"slim-cc","version":"2\.1\.353-slim\.4"\}/)
  assert.match(mcpSrv.stdout,/"tools":\[/)

  const dry=spawnSync(bin,['purge','--dry-run'],{cwd,env:bareEnv(cwd),encoding:'utf8',windowsHide:true,timeout:10000})
  assert.equal(dry.status,0,dry.stderr)
  assert.equal(JSON.parse(dry.stdout).removed,false)
})

test('bare executable shares the streaming retry budget for API errors and incomplete output',async t=>{
  const cwd=fs.mkdtempSync(path.join(temp,'retry-'))
  const o=await mock(t,{events:[{type:'error',error:{type:'api_error'}}]},
    {events:[{type:'message_start',message:{usage:{},content:[]}}]},ok)
  const events:any[]=[]
  const r=await runBinary(bin,cwd,environment(o),'retry',{backoffMs:1},()=>false,e=>events.push(e))
  assert.equal(r.result,'done')
  assert.equal(r.num_turns,1)
  assert.deepEqual(o.requests.map(r=>r.body.stream),[true,true,true])
  assert.deepEqual(events.filter(e=>e.subtype==='model_retry').map(e=>e.delay),[1,2])
})
localCases(()=>[bin])

if(win){
  for(const shell of ['cmd','pwsh'] as const)test('real Windows ConPTY CP936 interactive '+shell,
    {timeout:150000},t=>interactiveAudit(t,bin,shell))
  test('real Windows ConPTY CP936 setup without a key',{timeout:45000},t=>interactiveAudit(t,bin,'cmd',false))
}
