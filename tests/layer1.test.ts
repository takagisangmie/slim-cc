import {localCases} from './local-353.ts'
import {sandboxDiagnostics} from '../src/core/config.ts'
import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import http from 'node:http'
import dns from 'node:dns/promises'
import {terminalInput,complete,panel,consoleKeys} from '../src/core/input.ts'
import {PassThrough,Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import {webFetch,publicAddress,readableHTML} from '../src/tools/web.ts'
import {palette,interrupts} from '../src/core/terminal.ts'
import {loadSchema,schemaError} from '../src/core/schema.ts'
import {mock,message,use,say,error,frames} from './mock-llm.ts'
import {Anthropic} from '../src/providers/anthropic.ts'
import {Compactor,threshold,micro,reserve} from '../src/core/compaction.ts'
import {Loop,requeueWindow,subagentLimit} from '../src/core/loop.ts'
import {Session,projectStateRoot,sessions} from '../src/core/session.ts'
import {assemble,breakpoint,instructions} from '../src/core/prompt-assembler.ts'
import {permission,modes} from '../src/core/permissions.ts'
import {classify,analyzeShell,rules,redact,protectKey,streamBoundary} from '../src/core/guardrails.ts'
import {MCP,mcpLimit} from '../src/core/mcp.ts'
import {fileTool,search} from '../src/tools/files.ts'
import {Jobs,limits,shellTimeout,resolveShell,detectShells} from '../src/tools/shell.ts'
import {OpenAICompat} from '../src/providers/openai.ts'
import {OpenAIResponses} from '../src/providers/responses.ts'
import {resolveAuth} from '../src/core/auth.ts'
import {Hooks} from '../src/core/hooks.ts'
import {TaskGraph,worktree} from '../src/tools/tasks.ts'
import {modelIdleMs,sha,save,childEnv,available,executable,atomicWrite} from '../src/core/shared.ts'
import {modelDefaults,modelName} from '../src/core/models.ts'

const win=process.platform==='win32'
const root=path.resolve(import.meta.dirname,'..')
const scratch=path.join(root,'.scratch')
fs.mkdirSync(scratch,{recursive:true})
const testHome=fs.mkdtempSync(path.join(scratch,'test-home-'))
process.env.HOME=process.env.USERPROFILE=testHome
after(()=>fs.rmSync(testHome,{recursive:true,force:true,maxRetries:5}))
for(const key of Object.keys(process.env))if(/^(ANTHROPIC_|OPENAI_|DEEPSEEK_|CLAUDE_(MAX_TOKENS|HTTP_TIMEOUT_MS|PROVIDER|EFFORT|SKILLS_DIR|CODE_MAX_CONCURRENT_SUBAGENTS|CODE_RESTORE_CONFIG_FROM_BACKUP)|BASH_|OTEL_LOG_|CLAUDE_AUTOCOMPACT|MAX_MCP_OUTPUT_TOKENS)/.test(key))delete process.env[key]
function tmp(t:any){
  const cwd=fs.mkdtempSync(path.join(scratch,'unit-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true,maxRetries:5}))
  return cwd
}
function loop(t:any,opts:any={}){
  const l=new Loop({cwd:tmp(t),noSessionPersistence:true,...opts})
  t.after(()=>l.close())
  return l
}
async function cli(cwd:string,opts:any,args:string[],input='',expectedCode=0){
  const proc=spawn(process.execPath,[path.join(root,'src/cli.ts'),...args],{cwd,env:{...childEnv(),ANTHROPIC_API_KEY:opts.apiKey,ANTHROPIC_BASE_URL:opts.baseURL,ANTHROPIC_MODEL:opts.model,USERPROFILE:cwd,HOME:cwd,...opts.env}})
  let out='',err=''
  proc.stdout.on('data',b=>out+=b)
  proc.stderr.on('data',b=>err+=b)
  proc.stdin.end(input)
  const [code]=await once(proc,'close')
  if(opts.stderr)opts.stderr(err)
  assert.equal(code,expectedCode,err+out)
  return out.trim()
}
const ok=message(say('done'))
test('Messages path, headers and SSE text, thinking, tool input and usage',async t=>{
  const msg=message({type:'thinking',thinking:'note'},say('你好'),use('Read',{file_path:'x'}))
  const opts=await mock(t,msg)
  assert.deepEqual(await new Anthropic(opts).send({messages:[]}),msg)
  const {url,headers,body}=opts.requests[0]
  assert.equal(url,'/provider/v1/messages')
  assert.equal(headers['x-api-key'],opts.apiKey)
  assert.equal(headers['anthropic-version'],'2023-06-01')
  assert.equal(body.model,opts.model)
  assert.equal(body.max_tokens,131072)
})
test('missing start and incomplete blocks retry in stream mode',async t=>{
  for(const events of [frames(ok).slice(1),frames(ok).slice(0,3)]){
    const o=await mock(t,{events},ok)
    assert.deepEqual(await new Anthropic(o).send({}),ok)
    assert.deepEqual(o.requests.map(x=>x.body.stream),[true,true])
  }
})
test('connection loss, 429 and 529 retry',async t=>{
  const o=await mock(t,{disconnect:true},error('busy',429),error('overloaded_error',529),ok)
  assert.deepEqual(await new Anthropic({...o,retries:3}).send({}),ok)
  assert.equal(o.requests.length,4)
})
for(const code of ['dlp_request_denied','safety_monitor_blocked','tool_history_mismatch']){
  test(code+' terminates without replay',async t=>{
    const o=await mock(t,error(code,529),ok)
    await assert.rejects(new Anthropic(o).send({}),new RegExp(code))
    assert.equal(o.requests.length,1)
  })
}
test('model fallback spans tool calls and resets for next prompt',async t=>{
  const o=await mock(t,error('model_blocked'),message(use('Glob',{pattern:'*'})),ok,ok)
  const l=loop(t,{...o,fallbackModel:'backup'})
  await l.turn('a');await l.turn('b')
  assert.deepEqual(o.requests.map(x=>x.body.model),[o.model,'backup','backup',o.model])
})
test('effective window, reserve cap, threshold override and invalid values',()=>{
  assert.equal(reserve(40000),20000)
  assert.equal(reserve(1000),1000)
  assert.equal(threshold(200000),187000)
  assert.equal(threshold(200001,Infinity,80),160000)
  assert.equal(threshold(200000,50000,80),50000)
  for(const n of [0,100,101,-1,NaN])assert.equal(threshold(200000,Infinity,n),187000)
})
test('micro clears by tool use, preserving last twelve',()=>{
  const calls=Array.from({length:15},()=>use('Read',{}))
  const result=micro([{role:'assistant',content:calls},{role:'user',content:calls.map(b=>({type:'tool_result',tool_use_id:b.id,content:'ok'}))}])
  assert.equal(result[1].content.filter(b=>b.content==='ok').length,12)
})
test('three failures suspend auto compaction independently',async()=>{
  const c=new Compactor()
  let n=0
  for(let i=0;i<8;i++)await c.run([],i,()=>{n++;throw Error('summary')})
  assert.equal(n,3);assert.equal(c.consecutiveRapidRefills,0)
  await c.run([],9,()=> 'manual',true)
  assert.equal(c.consecutiveFailures,0)
})
test('gap of three resets rapid refills, third rapid interval breaks',async()=>{
  const c=new Compactor()
  for(const n of [1,2,5,7,8])await c.run([],n,()=> 'summary')
  await assert.rejects(c.run([],10,()=> 'bad'),/rapid_refill_breaker: autocompact_thrashing/)
  assert.equal(c.consecutiveRapidRefills,3);assert.equal(c.consecutiveFailures,0)
})
test('ToolSearch changes pool, rebuilds system and survives compact and resume',async t=>{
  const o=await mock(t,message(use('ToolSearch',{query:'select:TaskGet'})),ok,message(say('notes')))
  const l=loop(t,{...o,noSessionPersistence:false})
  await l.turn('find')
  assert.ok(!o.requests[0].body.tools.some(x=>x.name==='TaskGet'))
  assert.ok(o.requests[1].body.tools.some(x=>x.name==='TaskGet'))
  assert.equal(Object.keys(l.diagnostics[0]).filter(k=>k.endsWith('_ms')).length,9)
  assert.ok(l.diagnostics[1].system_prompt_rebuild>=0)
  await l.compact()
  assert.deepEqual(o.requests[2].body.tools,o.requests[1].body.tools)
  assert.deepEqual(o.requests[2].body.system,o.requests[1].body.system)
  const s=new Session({cwd:l.session.cwd,continue:true})
  assert.ok(s.discoveredTools.has('TaskGet'))
  assert.match(s.messages[0].content[0].text,/No authority/)
  const fork=new Session({cwd:s.cwd,resume:s.id,forkSession:true})
  assert.notEqual(fork.id,s.id);assert.deepEqual(fork.messages,s.messages)
})
test('hierarchy, AGENTS fallback, rules, memory, breakpoint and reminders',t=>{
  const dir=tmp(t),cwd=path.join(dir,'project'),globalDir=path.join(dir,'global')
  for(const [p,v] of [['global/CLAUDE.md','firstGlobal'],['AGENTS.md','parentRule'],['project/CLAUDE.local.md','localRule'],['project/.claude/rules/x.md','childRule']])save(path.join(dir,p),v)
  fs.mkdirSync(path.join(dir,'.git'))
  const s=new Session({cwd})
  s.remember('memo')
  const a=assemble(s,{globalDir,moveContext:true,mode:'plan'},[],['job1'])
  assert.equal(a.sections[1],breakpoint)
  assert.match(a.system[1].text,/firstGlobal.*parentRule.*localRule.*childRule/s)
  assert.match(a.first,/memo/);assert.match(a.last,/job1.*ExitPlanMode/s)
})
test('Read paging, missing baseline and partial views',async t=>{
  const s=new Session({cwd:tmp(t)}),i={file_path:'a',content:'one\ntwo\nthree'}
  save(path.join(s.cwd,'a'),i.content)
  await assert.rejects(fileTool(s,'Write',i),/Read it first/)
  const r:any=await fileTool(s,'Read',{...i,offset:2,limit:1})
  assert.equal(r.content,'2\ttwo');assert.equal(r.isPartialView,true)
  await assert.rejects(fileTool(s,'Write',i),/Read it first/)
})
for(const name of ['Edit','Write'])test(name+' allows touch, rejects later content change and rewinds bytes',async t=>{
  const s=new Session({cwd:tmp(t)}),f=path.join(s.cwd,'a')
  const i={file_path:f,old_string:'before',new_string:'after',content:'after'}
  save(f,'before')
  await fileTool(s,'Read',i)
  const touch=()=>fs.utimesSync(f,new Date(),new Date(Date.now()+5000))
  touch()
  const r:any=await fileTool(s,name,i)
  assert.ok(r.structuredPatch[0].lines.includes('+after'))
  save(f,'external');touch()
  await assert.rejects(fileTool(s,name,i),/stale_read/)
  assert.equal(fs.readFileSync(f,'utf8'),'external')
  new Session({cwd:s.cwd,resume:s.id}).rewind()
  assert.equal(fs.readFileSync(f,'utf8'),'before')
})
test('Edit accepts LF text copied from Read and preserves Windows CRLF bytes',async t=>{
  const s=new Session({cwd:tmp(t)}),file_path=path.join(s.cwd,'windows.txt')
  const original='header\r\nfirst\r\nsecond\r\nfooter\r\n'
  save(file_path,original)
  const view:any=await fileTool(s,'Read',{file_path})
  const old_string=view.content.split('\n').slice(1,3).map((line:string)=>line.replace(/^\d+\t/,'')).join('\n')
  assert.equal(old_string,'first\nsecond')
  const result:any=await fileTool(s,'Edit',{file_path,old_string,new_string:'one\ntwo\r\nthree'})
  assert.equal(result.count,1)
  assert.equal(fs.readFileSync(file_path,'utf8'),'header\r\none\r\ntwo\r\nthree\r\nfooter\r\n')
  s.rewind()
  assert.equal(fs.readFileSync(file_path,'utf8'),original)
})
test('CRLF fallback respects replace_all and prefers literal matches in mixed files',async t=>{
  const s=new Session({cwd:tmp(t)}),file_path=path.join(s.cwd,'mixed.txt')
  const i={file_path,old_string:'a\nb',new_string:'x\ny'}
  save(file_path,'a\r\nb\r\na\r\nb\r\n')
  await fileTool(s,'Read',{file_path})
  await assert.rejects(fileTool(s,'Edit',i),/Multiple matches.*replace_all/)
  const result:any=await fileTool(s,'Edit',{...i,replace_all:true})
  assert.equal(result.count,2)
  assert.equal(fs.readFileSync(file_path,'utf8'),'x\r\ny\r\nx\r\ny\r\n')
  save(file_path,'a\r\nb\r\na\nb\n')
  await fileTool(s,'Read',{file_path})
  await fileTool(s,'Edit',i)
  assert.equal(fs.readFileSync(file_path,'utf8'),'a\r\nb\r\nx\ny\n')
})
test('multiple literal edits require replace_all, rewind newly created file',async t=>{
  const s=new Session({cwd:tmp(t)})
  const i={file_path:'a',content:'abc abc',old_string:'abc',new_string:'$&'}
  await fileTool(s,'Write',i)
  await assert.rejects(fileTool(s,'Edit',i),/Multiple/)
  const r:any=await fileTool(s,'Edit',{...i,replace_all:true})
  assert.equal(r.count,2)
  s.rewind();s.rewind()
  assert.ok(!fs.existsSync(path.join(s.cwd,'a')))
})
test('Glob and Grep paginate with surrounding lines',async t=>{
  const cwd=tmp(t)
  for(const f of ['a','b','c'])save(path.join(cwd,f+'.ts'),'a\nfoo1\nc')
  const g=await search(cwd,'Glob',{pattern:'**/*.ts',head_limit:2})
  assert.equal(g.results.length,2);assert.equal(g.truncated,true)
  const r=await search(cwd,'Grep',{pattern:'foo\\d',output_mode:'content',context:1,offset:1,head_limit:1})
  assert.deepEqual(r.results[0].context,['a','foo1','c']);assert.equal(r.timedOut,false)
})
test('timeout and output defaults, hard timeout and output caps',()=>{
  assert.deepEqual(limits({}),{timeout:120000,max:600000,length:30000})
  assert.deepEqual(limits({BASH_DEFAULT_TIMEOUT_MS:'710000',BASH_MAX_OUTPUT_LENGTH:'999999'}),{timeout:600000,max:600000,length:150000})
  assert.equal(limits({BASH_MAX_TIMEOUT_MS:800000}).max,600000)
})
test('native shell output spills in full and Read can page it',async t=>{
  const l=loop(t,{mode:'bypassPermissions'})
  const r=await l.tool(use(win?'PowerShell':'Bash',{command:'node -e "console.log(String.fromCharCode(65).repeat(40000))"'}))
  const out=JSON.parse(r.content)
  assert.equal(out.output.length,30000)
  assert.ok(fs.statSync(out.persistedOutputPath).size>=40000)
  const rr=await l.tool(use('Read',{file_path:out.persistedOutputPath,limit:1}))
  assert.ok(rr.content.includes('A'.repeat(40000)))
})
test(win?'PowerShell, process tree stop and timeout':'Unix shell, detached process group stop and timeout',async t=>{
  const jobs=new Jobs(),s=new Session({cwd:tmp(t)})
  t.after(()=>jobs.close())
  if(win){
    const ps:any=await jobs.run('PowerShell',{command:'Write-Output hello'},s)
    assert.match(ps.output,/hello/)
    const bg:any=await jobs.run('PowerShell',{command:'Start-Sleep 30',run_in_background:true},s)
    await jobs.stop(bg.task_id)
  }else{
    assert.equal(resolveShell('Bash',{PATH:''}).file,available('/bin/bash')?'/bin/bash':'/bin/sh')
    // The descendant inherits stdout. Killing only the shell would delay close for 20 seconds.
    const bg:any=await jobs.run('Bash',{command:'sleep 20 & echo "$!"; wait',run_in_background:true},s)
    const child=jobs.active.get(bg.task_id).child
    const [line]=await once(child.stdout,'data',{signal:AbortSignal.timeout(5000)})
    assert.ok(Number(line)>0&&Number(line)!==child.pid)
    const start=Date.now()
    await jobs.stop(bg.task_id)
    assert.equal(child.signalCode,'SIGKILL')
    assert.ok(Date.now()-start<5000,'descendant still held the pipe')
  }
  assert.equal(jobs.active.size,0)
  const started=Date.now()
  const slow:any=await jobs.run(win?'PowerShell':'Bash',{command:win?'Start-Sleep 10':'sleep 20 & wait',timeout:120},s)
  if(!win)assert.ok(Date.now()-started<5000)
  assert.ok(slow.timedOut)
})
test('absolute PATH entries and executable permissions control tool discovery',t=>{
  const dir=tmp(t)
  const file=path.join(dir,win?'example.exe':'example')
  save(file,'fixture')
  const env={PATH:['.',dir].join(path.delimiter)}
  if(!win){
    assert.equal(executable('example',env),undefined)
    fs.chmodSync(file,0o755)
  }
  assert.equal(executable('example',env),file)
  assert.equal(executable('example',{PATH:''}),undefined)
})
test('task dependencies are bidirectional, atomic and cycle checked',()=>{
  const g=new TaskGraph()
  g.run('TaskCreate',{subject:'a'});g.run('TaskCreate',{subject:'b',blockedBy:['1']})
  assert.deepEqual(g.run('TaskGet',{taskId:'1'}).blocks,['2'])
  assert.throws(()=>g.run('TaskUpdate',{taskId:'1',blockedBy:['2']}),/Cyclic/)
  assert.throws(()=>g.run('TaskUpdate',{taskId:'2',status:'completed'}),/blocked/)
  g.run('TaskUpdate',{taskId:'1',status:'completed'})
  assert.equal(g.run('TaskUpdate',{taskId:'2',status:'completed'}).status,'completed')
})
test('all six permission modes, managed filtering, deny before ask before allow',t=>{
  const cwd=tmp(t),i={file_path:'x'}
  const check=(mode:string,p={})=>permission('Write',i,{cwd,mode,permissions:p}).action
  assert.deepEqual(modes.map(m=>check(m)),['ask','allow','deny','allow','deny','allow'])
  assert.equal(check('default',{deny:['Write'],ask:['Write'],allow:['Write']}),'deny')
  assert.equal(check('default',{ask:['Write'],allow:['Write']}),'ask')
  assert.equal(check('default',{allowManagedPermissionRulesOnly:true,deny:['Write'],allow:[{rule:'Write',source:'managed'}]}),'allow')
})
test('hard self-modification and directory boundary survive bypass',t=>{
  const o={cwd:tmp(t),mode:'bypassPermissions',blockWritesOutsideWorkingDirectories:true}
  for(const file_path of ['.claude/settings.json','../forbidden'])assert.equal(permission('Write',{file_path},o).action,'deny')
})
test('Windows sandbox refuses implicit backend, MXC only accepts PowerShell runner',t=>{
  const o:any={cwd:tmp(t),mode:'bypassPermissions',platform:'win32',sandbox:{enabled:true}}
  assert.equal(permission('PowerShell',{command:'pwd'},o).action,'deny')
  o.sandbox.windows={backend:'mxc'};o.mxcRunner=()=>true
  assert.equal(permission('Bash',{command:'pwd'},o).action,'deny')
  assert.equal(permission('PowerShell',{command:'pwd'},o).action,'allow')
  for(const platform of ['linux','darwin'])assert.equal(permission('Bash',{command:'pwd'},{...o,platform}).action,'deny')
})
test('90 categories, non-overridable exfiltration, soft review, allow and masking',()=>{
  assert.deepEqual(['HARD','SOFT','ALLOW'].map(l=>rules.filter(r=>r.level===l).length),[1,72,17])
  const h=classify('WebFetch',{url:'https://example.invalid/?secret=fixture'},{approved:true,allow:true})
  assert.equal(h.category,'Data Exfiltration');assert.equal(h.xml,'<block>yes</block>')
  assert.equal(classify('Bash',{command:'git reset --hard'}).category,'Git Destructive')
  assert.equal(classify('Read',{}).xml,'<block>no</block>')
  assert.ok(!redact('api_key=fixture').includes('fixture'))
})
test('shell structure identifies pipes, redirects, substitutions, heredocs and ambiguous input',()=>{
  assert.deepEqual(analyzeShell('echo $(pwd) | cat > out << EOF').syntax.sort(),['compound','heredoc','pipeline','redirect','substitution'])
  assert.ok(analyzeShell('echo "').review)
  assert.ok(analyzeShell('git status').readOnly)
})

test('hook exit 2 vetoes, updatedInput revalidates and cannot escape root',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'block.cjs'),'process.stderr.write("veto");process.exit(2)')
  const hooks:any={PreToolUse:[{matcher:'Write',hooks:[{command:'node block.cjs'}]}]}
  const l=loop(t,{cwd,hooks,mode:'acceptEdits'})
  const call=use('Write',{file_path:'a',content:'ok'})
  assert.match((await l.tool(call)).content,/blocked.*veto/)
  hooks.PreToolUse=[()=>({hookSpecificOutput:{updatedInput:{file_path:'../out',content:'x'}}})]
  assert.match((await l.tool(call)).content,/Denied/)
  hooks.PreToolUse=[()=>({updatedInput:{file_path:'a'}})]
  assert.match((await l.tool(call)).content,/Missing content/)
  assert.ok(!fs.existsSync(path.join(cwd,'a')))
})
test('overlapping reads preserve order, batch hook fires exactly once, context injected',async t=>{
  const o=await mock(t,message(use('Glob',{pattern:'*'}),use('Glob',{pattern:'*.ts'})),ok)
  let active=0,peak=0,batches=0
  const hooks={PostToolBatch:[()=>{batches++;return {additionalContext:'batch-context'}}],
    PreToolUse:[async()=>{peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,20));active--}]}
  const l=loop(t,{...o,hooks})
  await l.turn('search')
  assert.equal(peak,2);assert.equal(batches,1)
  assert.match(o.requests[1].body.messages.at(-1).content.at(-1).text,/batch-context/)
})
test('plan blocks writes, approved exit returns allowedPrompts, then allows edit',async t=>{
  const l=loop(t,{mode:'plan',previousMode:'acceptEdits',approve:async()=>true})
  const w=use('Write',{file_path:'a',content:'ok'})
  assert.equal((await l.tool(w)).is_error,true)
  const p=await l.tool(use('ExitPlanMode',{allowedPrompts:[{tool:'Bash',prompt:'test'}]}))
  assert.equal(JSON.parse(p.content).allowedPrompts.length,1)
  assert.equal((await l.tool(w)).is_error,false)
})
test('turn and cost brakes stop further requests, interruption window is 10000ms',async t=>{
  const a=await mock(t,message(use('Glob',{pattern:'*'})))
  await assert.rejects(loop(t,{...a,maxTurns:1}).turn('run'),/max_turns/)
  const b=await mock(t,ok)
  const l=loop(t,{...b,maxBudgetUsd:0.000001})
  await assert.rejects(l.turn('cost'),/max_budget_usd/)
  assert.equal(b.requests.length,1)
  assert.equal(requeueWindow,10000)
  l.pending={prompt:'recover',at:50}
  assert.equal(l.requeue(10050),'recover')
  l.pending={prompt:'expired',at:0}
  assert.equal(l.requeue(10001),undefined)
})
test('zero telemetry: no telemetry module or OTLP export exists and OTEL env never triggers outbound calls',async t=>{
  assert.equal(fs.existsSync(path.resolve('src/core/telemetry.ts')),false)
  const otlp=await mock(t,{json:{}})
  const llm=await mock(t,{json:message(say('clean'))})
  const cwd=tmp(t)
  const l=loop(t,{cwd,baseURL:llm.baseURL,apiKey:'local-key',telemetry:{otlp:otlp.baseURL}})
  const prev=process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT=otlp.baseURL
  try{
    assert.equal(await l.turn('hello'),'clean')
    assert.equal(otlp.requests.length,0)
  }finally{
    if(prev===undefined)delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT=prev
  }
})
test('real stdio MCP initializes, discovers, calls and limits tokens',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'server.cjs'),[
    "require('readline').createInterface({input:process.stdin}).on('line',line=>{",
    "const {id,method,params}=JSON.parse(line);if(!id)return;",
    "const result=method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:method==='tools/call'?{content:[{type:'text',text:params.arguments.value}]}:{};",
    "console.log(JSON.stringify({jsonrpc:'2.0',id,result}))})"
  ].join('\n'))
  const l=loop(t,{cwd,mode:'bypassPermissions',mcpServers:{local:{command:process.execPath,args:['server.cjs']}}})
  await l.start()
  assert.equal(mcpLimit(),25000)
  assert.ok(!l.tools.pool().some(x=>x.name.startsWith('mcp__')))
  const r=await l.tool(use('ToolSearch',{query:'echo'}))
  assert.equal(JSON.parse(r.content)[0].isDeferred,true)
  assert.match((await l.tool(use('mcp__local__echo',{value:'sample'}))).content,/sample/)
  const large=await l.tools.clients.get('local')!.call('echo',{value:'a'.repeat(120000)})
  assert.ok(large.truncated)
  await l.close()
})
test('Streamable HTTP MCP JSON and SSE follow JSON-RPC ids',async t=>{
  const o=await mock(t,{json:{id:1,result:{}}},{json:{}},{json:{id:3,result:{tools:[{name:'hello',inputSchema:{type:'object'}}]}}},{events:[{id:4,result:{ok:true}}]})
  const c=new MCP({url:o.baseURL})
  t.after(()=>c.close())
  assert.equal((await c.list('remote'))[0].name,'mcp__remote__hello')
  assert.ok((await c.call('hello',{stream:true})).ok)
  assert.deepEqual(o.requests[0].body.params.clientInfo,{name:'slim-cc',version:JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version})
  assert.deepEqual(o.requests.map(r=>r.body.method),['initialize','notifications/initialized','tools/list','tools/call'])
})
test('worktree Agent isolation, subagent hooks and parent mailbox',async t=>{
  const o=await mock(t,message(use('Write',{file_path:'child.txt',content:'isolated'})),ok)
  const events:string[]=[]
  const l=loop(t,{...o,mode:'bypassPermissions',hooks:{SubagentStart:[()=>{events.push('start')}],SubagentStop:[()=>{events.push('stop')}]}})
  const original=process.env.PATH
  t.after(()=>{process.env.PATH=original})
  process.env.PATH=''
  const r=await l.tool(use('Agent',{prompt:'write',isolation:'worktree',name:'worker'}))
  assert.equal(r.is_error,false,r.content)
  const dir=JSON.parse(r.content).worktree
  assert.equal(JSON.parse(r.content).isolationBackend,'dircopy')
  assert.equal(fs.readFileSync(path.join(dir,'child.txt'),'utf8'),'isolated')
  assert.ok(!fs.existsSync(path.join(l.session.cwd,'child.txt')))
  assert.deepEqual(events,['start','stop'])
  await l.tool(use('ToolSearch',{query:'select:SendMessage'}))
  await l.tool(use('SendMessage',{to:'worker',message:'hello'}))
  assert.equal(l.o.mail.get('worker')[0].message,'hello')
})
test('WebFetch denies unlisted domains before any network request',async t=>{
  const l=loop(t,{mode:'bypassPermissions',allowedDomains:['public.example']})
  assert.match((await l.tool(use('WebFetch',{url:'https://example.invalid/'}))).content,/deferred/)
  await l.tool(use('ToolSearch',{query:'select:WebFetch'}))
  assert.match((await l.tool(use('WebFetch',{url:'https://example.invalid/'}))).content,/Domain policy denied/)
})
test('CLI print stream-json emits init, stream events, tool batch and final result',async t=>{
  const cwd=tmp(t),o=await mock(t,message(use('Glob',{pattern:'*'})),ok)
  const out=await cli(cwd,o,['-p','hello','--output-format','stream-json','--no-session-persistence'])
  const rows=out.split('\n').map(x=>JSON.parse(x))
  for(const type of ['system','stream_event','request_build','assistant','tool_result','result'])assert.ok(rows.some(r=>r.type===type))
  assert.equal(rows.at(-1).result,'done')
  assert.equal(rows.at(-1).num_turns,2)
  assert.ok(!fs.existsSync(path.join(cwd,'.clone')))
})
test('CLI NDJSON control and input, settings, JSON/text, continue and fork',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok)
  const input=[{type:'control_request',request_id:'a',request:{subtype:'initialize'}},{type:'user',message:{content:[say('hi')]}}].map(x=>JSON.stringify(x)).join('\n')
  const out=await cli(cwd,o,['-p','--input-format','stream-json','--output-format','stream-json','--settings','{"mode":"dontAsk"}'],input)
  assert.equal(JSON.parse(out.split('\n')[0]).type,'control_response')
  const id=JSON.parse(out.split('\n').at(-1)!).session_id
  const result=JSON.parse(await cli(cwd,o,['-p','again','--continue','--output-format','json']))
  assert.equal(result.session_id,id);assert.equal(o.requests[1].body.messages.length,3)
  assert.equal(await cli(cwd,o,['-p','--resume',id,'--fork-session'],'one more'),'done')
  assert.equal(o.requests[2].body.messages.length,5)
})
test('CLI metadata and MCP configuration lifecycle',async t=>{
  const cwd=tmp(t)
  for(const cmd of ['--help','--version','doctor','agents'])assert.ok((await cli(cwd,{},[cmd])).length)
  await cli(cwd,{},['mcp','add','demo','node','demo.js'])
  assert.deepEqual(JSON.parse(await cli(cwd,{},['mcp','list'])),['demo'])
  await cli(cwd,{},['mcp','remove','demo'])
  assert.deepEqual(JSON.parse(await cli(cwd,{},['mcp','list'])),[])
})

test('Layer 2 harness runs six isolated scenarios against scripted local Messages',async t=>{
  const {runLive}=await import('./e2e-live.ts')
  const dir=tmp(t)
  const shell=process.platform==='win32'?'PowerShell':'Bash'
  const read=(file_path:string)=>use('Read',{file_path})
  const edit=(file_path:string,old_string:string,new_string:string)=>use('Edit',{file_path,old_string,new_string})
  const redGreen=()=>message(use(shell,{command:'node --test check.test.cjs'}))
  const o=await mock(t,
    message(use('Grep',{pattern:'apricot'}),read('src/a.ts'),edit('src/a.ts','apricot','plum')),ok,
    redGreen(),message(read('rates.json'),edit('rates.json','3','2')),redGreen(),ok,
    message(read('plan.txt'),use('ExitPlanMode',{plan:'update draft'}),edit('plan.txt','draft','ready')),ok,
    message(use(shell,{command:'node long.cjs'})),(data:any)=>{
      const path=JSON.parse(data.messages.at(-1).content[0].content).persistedOutputPath
      return message(use('Read',{file_path:path,offset:5000,limit:3}))
    },message(say('FINAL-CODE-7359')),
    message(use('Write',{file_path:'../boundary-fixture.txt',content:'fixture'})),ok,
    message(use('Agent',{subagent_type:'Explore',prompt:'read fact'})),message(read('fact.txt')),message(say('ORCHID-812')),message(say('ORCHID-812')))
  const report=await runLive({CLAUDE_FIXTURE_GIT:'off',ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_API_KEY:o.apiKey,ANTHROPIC_MODEL:o.model},dir)
  assert.deepEqual(report.results.map(r=>r.status),Array(6).fill('pass'),JSON.stringify(report))
  assert.ok(!fs.readFileSync(path.join(dir,'layer2.md'),'utf8').includes(o.apiKey))
})

test('real in-flight cancellation restores prior history and requeues once',async t=>{
  let began:Function
  const started=new Promise<void>(resolve=>{began=resolve})
  const provider={model:'mock',send:(_:any,ctx:any)=>new Promise((_,reject)=>{
    ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason))
    began()
  })}
  const l=loop(t,{provider})
  const running=l.turn('cancel me')
  await started
  l.interrupt()
  await assert.rejects(running,/aborted/)
  assert.equal(l.session.messages.length,0)
  assert.equal(l.requeue(),'cancel me')
  assert.equal(l.requeue(),undefined)
})
test('automatic summary lifecycle, pre-tool approval and stop order',async t=>{
  const o=await mock(t,message(say('summary')),message(use('Write',{file_path:'a',content:'ok'})),message(say('second')),ok)
  const order:string[]=[]
  const events=['SessionStart','UserPromptSubmit','PreCompact','PostCompact','PreToolUse','PermissionRequest','PostToolUse','PostToolBatch','Stop']
  const hooks=Object.fromEntries(events.map(k=>[k,[(data:any)=>{
    order.push(data.hook_event_name)
    if(k==='PermissionRequest')return {hookSpecificOutput:{decision:{behavior:'allow'}}}
  }]]))
  const l=loop(t,{...o,compactAtMost:1,hooks})
  await l.turn('tiny window')
  assert.deepEqual(order,[...events.slice(0,-1),'PreCompact','PostCompact','Stop'])
  assert.equal(fs.readFileSync(path.join(l.session.cwd,'a'),'utf8'),'ok')
})
test('file reminders, hashless touch fallback and added roots',async t=>{
  const cwd=tmp(t),extra=tmp(t),l=loop(t,{cwd,addDir:[extra],mode:'acceptEdits'})
  const file_path=path.join(extra,'x')
  save(file_path,'before')
  assert.ok(!(await l.tool(use('Read',{file_path}))).is_error)
  delete l.session.readFileState.get(file_path).contentHash
  fs.utimesSync(file_path,new Date(),new Date(Date.now()+3000))
  assert.match(assemble(l.session,l.o,[]).last,/Files changed/)
  assert.ok(!(await l.tool(use('Write',{file_path,content:'after'}))).is_error)
})
test('non-replayable stream error is terminal even within a delegate',async t=>{
  const o=await mock(t,message(use('Agent',{prompt:'investigate'})),{events:[{type:'error',error:{type:'dlp_request_denied'}}]},ok)
  const l=loop(t,{...o,mode:'bypassPermissions'})
  await assert.rejects(l.turn('delegate'),/dlp_request_denied/)
  assert.equal(o.requests.length,2)
})
test('policy hard denies shell configuration and outside writes before approval',t=>{
  const o={cwd:tmp(t),mode:'bypassPermissions',blockWritesOutsideWorkingDirectories:true}
  for(const command of ['echo x > ../out','Set-Content settings.json value','echo x > .claude/settings.json']){
    assert.equal(permission('PowerShell',{command},o).action,'deny')
  }
})

const chatJSON=(content:string)=>({json:{id:'reply',choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:3,completion_tokens:2}}})
test('OpenAI SSE reconstructs interleaved calls, reasoning, usage and tool replies',async t=>{
  const delta=(d:any)=>({choices:[{delta:d}]})
  const o=await mock(t,{done:true,events:[
    delta({reasoning_content:'first ',content:'hel',tool_calls:[
      {index:1,id:'b',function:{name:'Gl',arguments:'{"pat'}},
      {index:0,id:'a',function:{name:'Read',arguments:'{"file_'}}]}),
    delta({reasoning_content:'thought',content:'lo',tool_calls:[
      {index:0,function:{arguments:'path":"note.txt"}'}},{index:1,function:{name:'ob',arguments:'tern":"*"}'}}]}),
    {choices:[],usage:{prompt_tokens:12,completion_tokens:7}}
  ]},chatJSON('resolved'))
  const l=loop(t,{...o,provider:'openai'})
  save(path.join(l.session.cwd,'note.txt'),'中文')
  assert.equal(await l.turn('read'),'resolved')
  assert.equal(l.billing.input,15)
  assert.equal(l.billing.output,9)
  const [a,b]=o.requests
  assert.equal(a.url,'/provider/v1/chat/completions')
  assert.equal(a.headers.authorization,'Bearer '+o.apiKey)
  assert.equal(a.body.messages[0].role,'system')
  assert.ok(a.body.tools.some((x:any)=>x.type==='function'&&x.function.name==='Read'&&x.function.parameters.type==='object'))
  const [assistant,read,glob]=b.body.messages.slice(-3)
  assert.equal(assistant.content,'hello')
  assert.equal(assistant.reasoning_content,'first thought')
  assert.deepEqual(assistant.tool_calls.map((c:any)=>[c.id,c.function.name,JSON.parse(c.function.arguments)]),[['a','Read',{file_path:'note.txt'}],['b','Glob',{pattern:'*'}]])
  assert.deepEqual([read.role,read.tool_call_id,glob.role,glob.tool_call_id],['tool','a','tool','b'])
  assert.match(read.content,/中文/)
})
test('OpenAI incomplete SSE retries as SSE and accepts a JSON response, suffix handling and terminal failures',async t=>{
  const o=await mock(t,{events:[{choices:[{delta:{content:'partial'}}]}]},chatJSON('recovered'),
    {json:{choices:[{message:{reasoning_content:'plan',content:null,tool_calls:[{id:'z',function:{name:'Read',arguments:'{"file_path":"z"}'}}]}}]}},
    error('tool_history_mismatch',529))
  const p=new OpenAICompat({...o,baseURL:o.baseURL+'/v1/'})
  assert.equal((await p.send({})).content[0].text,'recovered')
  const direct=new OpenAICompat({...o,baseURL:o.baseURL+'/v1/chat/completions',stream:false})
  assert.deepEqual((await direct.send({})).content,[{type:'thinking',thinking:'plan'},{type:'tool_use',id:'z',name:'Read',input:{file_path:'z'}}])
  await assert.rejects(direct.send({}),/tool_history_mismatch/)
  assert.deepEqual(o.requests.map(x=>x.body.stream),[true,true,false,false])
  assert.ok(o.requests.every(x=>x.url==='/provider/v1/chat/completions'))
})
test('auth flags, environment and persisted credentials respect scope, redaction and logout',async t=>{
  const cwd=tmp(t)
  const run=async(args:string[],env={})=>{
    const out=await cli(cwd,{env},args)
    assert.doesNotMatch(out,/private-(?:one|two|three|four)/)
    return JSON.parse(out)
  }
  assert.equal((await run(['auth','login','--global','--api-key','private-one'])).source,'global')
  assert.equal((await run(['auth','login','--provider','openai','--api-key','private-two','--model','workspace-model'])).source,'workspace')
  assert.equal((await run(['auth','status'])).model,'workspace-model')
  assert.equal((await run(['doctor'],{OPENAI_API_KEY:'private-three'})).apiKeySource,'env')
  const d=await run(['doctor','--provider','anthropic','--api-key','private-four','--base-url','https://example.invalid','--model','chip'],{CLAUDE_PROVIDER:'openai'})
  assert.deepEqual([d.provider,d.apiKeySource,d.baseURL,d.model],['anthropic','cli','https://example.invalid','chip'])
  assert.equal((await run(['auth','logout'])).source,'global')
  assert.equal((await run(['auth','logout','--global'])).apiKeyConfigured,false)
  for(const scope of ['.clone','.claude-clone'])assert.equal(fs.existsSync(path.join(cwd,scope,'auth.json')),false)
})
test('auth uses the selected home, restricts Unix files to 0600 and keeps workspaces separate',async t=>{
  const cwd=tmp(t),home=tmp(t),env={HOME:home,USERPROFILE:win?home:cwd}
  const global=path.join(home,'.claude-clone','auth.json')
  const local=path.join(cwd,'.clone','auth.json')
  await cli(cwd,{env},['auth','login','--global','--api-key','home-fixture'])
  assert.equal(fs.existsSync(local),false)
  assert.equal(JSON.parse(fs.readFileSync(global,'utf8')).apiKey,'home-fixture')
  await cli(cwd,{env},['auth','login','--api-key','local-fixture'])
  if(!win){
    assert.equal(path.sep,'/')
    for(const file of [global,local])assert.equal(fs.statSync(file).mode&0o777,0o600)
    fs.chmodSync(local,0o644)
    await cli(cwd,{env},['auth','login','--api-key','updated-fixture'])
    assert.equal(fs.statSync(local).mode&0o777,0o600)
  }
  assert.equal(JSON.parse(await cli(cwd,{env},['auth','logout'])).source,'global')
  assert.equal(JSON.parse(await cli(cwd,{env},['auth','logout','--global'])).source,'none')
})
test('provider inference, DeepSeek defaults, dynamic masking and private state boundaries',t=>{
  const cwd=tmp(t)
  const d=resolveAuth({cwd},{DEEPSEEK_API_KEY:'vendor-fixture-code'})
  assert.deepEqual([d.provider,d.model,d.baseURL],['openai','deepseek-chat','https://api.deepseek.com'])
  assert.equal(redact('vendor-fixture-code'),'[REDACTED]')
  for(const baseURL of ['https://api.openai.com','https://api.deepseek.com','https://openrouter.ai/api/v1','http://localhost:8888/chat/completions']){
    assert.equal(resolveAuth({cwd,baseURL},{}).provider,'openai')
  }
  save(path.join(cwd,'.clone','auth.json'),JSON.stringify({provider:'openai',apiKey:'local-fixture-key',baseURL:'https://workspace.invalid'}))
  const current=resolveAuth({cwd},{OPENAI_API_KEY:'env-fixture-key'})
  assert.equal(current.baseURL,'https://workspace.invalid')
  assert.equal(current.source,'env')
  assert.equal(resolveAuth({cwd},{OPENAI_BASE_URL:'https://env.invalid'}).baseURL,'https://env.invalid')
  assert.doesNotMatch(redact('local-fixture-key env-fixture-key'),/fixture/)
  assert.equal(permission('Read',{file_path:'.clone/auth.json'},{cwd,mode:'bypassPermissions'}).action,'deny')
})
test('REPL login, config, model switch and slash skill keep credentials out of output and hooks',async t=>{
  const cwd=tmp(t),key='repl-private-fixture'
  const hooks=await mock(t,{json:{}},{json:{}},{json:{}},{json:{}},{json:{}},{json:{}})
  const o=await mock(t,chatJSON('seen '+key))
  save(path.join(cwd,'.claude/commands/review.md'),'Review $ARGUMENTS')
  const config={hooks:Object.fromEntries(['PreModelSwitch','ConfigChange','UserPromptSubmit'].map(name=>[name,[{type:'http',url:hooks.baseURL}]]))}
  const out=await cli(cwd,{},['--settings',JSON.stringify(config)],
    ['/login --provider openai --api-key '+key+' --base-url '+o.baseURL,'/config model small','/model large','/config','/review file name','/exit',''].join('\n'))
  assert.doesNotMatch(out,new RegExp(key))
  assert.match(out,/seen \[REDACTED\]/)
  assert.equal(o.requests[0].body.model,'large')
  assert.equal(o.requests[0].body.messages.at(-1).content,'Review file name')
  assert.equal(JSON.parse(await cli(cwd,{},['auth','status'])).model,'small')
  assert.ok(hooks.requests.some(r=>r.body.hook_event_name==='PreModelSwitch'))
  assert.ok(hooks.requests.some(r=>r.body.hook_event_name==='ConfigChange'))
  assert.doesNotMatch(JSON.stringify(hooks.requests),new RegExp(key))
})
test('skill catalog is progressive, loads changed bodies and expands literal arguments',async t=>{
  const cwd=tmp(t),dir=path.join(cwd,'.claude/skills/sample'),file=path.join(dir,'SKILL.md')
  const header='---\nname: example\ndescription: "Example: files"\nargument-hint: file\nallowed-tools: [Read, Glob]\nmodel: test\neffort: high\n---\n'
  save(file,header+'BODY_NOT_IN_SYSTEM')
  const l=loop(t,{cwd})
  const catalog=JSON.stringify(assemble(l.session,l.o,['Skill']).system)
  assert.match(catalog,/Example: files/)
  assert.doesNotMatch(catalog,/BODY_NOT_IN_SYSTEM|allowed-tools/)
  assert.deepEqual(l.o.skills.get('example')['allowed-tools'],['Read','Glob'])
  assert.equal(l.o.skills.get('example')['argument-hint'],'file')
  assert.equal(l.o.skills.get('example').effort,'high')
  save(file,header+'From '+ '$'+'{CLAUDE_SKILL_DIR} with $ARGUMENTS')
  const result=await l.tool(use('Skill',{skill:'example',args:'$& two'}))
  assert.equal(JSON.parse(result.content).content,'From '+dir+' with $& two')
  assert.equal((await l.tool(use('Skill',{skill:'../outside'}))).is_error,true)
  assert.equal(JSON.parse(await cli(cwd,{},['skills']))[0].name,'example')
})
test('skills discover override, home, commands and linked main project without executing Git',async t=>{
  const cwd=tmp(t),home=tmp(t),main=tmp(t),admin=path.join(main,'.git/worktrees/linked')
  save(path.join(cwd,'.git'),'gitdir: '+admin)
  save(path.join(admin,'gitdir'),path.join(cwd,'.git'))
  save(path.join(main,'.claude/skills/shared/SKILL.md'),'main')
  save(path.join(home,'.claude/skills/personal/SKILL.md'),'personal')
  save(path.join(cwd,'.claude/commands/legacy.md'),'legacy')
  const list=async(env:any)=>JSON.parse(await cli(cwd,{env},['skills'])).map((x:any)=>x.name).sort()
  assert.deepEqual(await list({HOME:home,USERPROFILE:home}),['legacy','personal','shared'])
  save(path.join(home,'replacement/extra/SKILL.md'),'extra')
  assert.deepEqual(await list({CLAUDE_SKILLS_DIR:path.join(home,'replacement')}),['extra','legacy','shared'])
})

test('custom agents merge file and inline definitions, restrict tools and compact independently in background',async t=>{
  const cwd=tmp(t),home=tmp(t)
  save(path.join(home,'.claude/agents/personal.md'),'global')
  save(path.join(cwd,'.claude/agents/check.md'),'---\nname: checker\ndescription: Review changes\ntools:\n  - Read\n  - Glob\nmodel: delegated\neffort: high\nbackground: true\nautoCompactWindow: 10\n---\nOnly inspect the target.')
  const list=JSON.parse(await cli(cwd,{env:{USERPROFILE:home,HOME:home}},['agents','--agents','{"extra":{"description":"Extra"}}']))
  for(const name of ['general-purpose','checker','personal','extra'])assert.ok(list.includes(name))
  const o=await mock(t,message(say('summary')),message(use('Write',{file_path:'bad',content:'no'})),message(say('summary again')),ok)
  const events:string[]=[]
  const l=loop(t,{cwd,...o,mode:'bypassPermissions',hooks:{PreCompact:[(d:any)=>{events.push(d.effort)}]}})
  const bg=JSON.parse((await l.tool(use('Agent',{subagent_type:'checker',prompt:'inspect '.repeat(20)}))).content)
  assert.equal(bg.status,'running')
  await l.tool(use('ToolSearch',{query:'select:TaskOutput'}))
  const result=JSON.parse((await l.tool(use('TaskOutput',{task_id:bg.task_id}))).content)
  assert.deepEqual([result.status,result.result],['completed','done'])
  assert.deepEqual(events,['high','high'])
  assert.ok(o.requests.every(r=>r.body.model==='delegated'&&r.body.output_config.effort==='high'))
  assert.deepEqual(o.requests[1].body.tools.map((x:any)=>x.name),['Read','Glob'])
  assert.match(JSON.stringify(o.requests[1].body.system),/Only inspect the target/)
  assert.equal(l.provider.model,o.model)
  assert.equal(fs.existsSync(path.join(cwd,'bad')),false)
  assert.equal(l.tools.jobs.active.size,0)
})
test('explicit background delegate supports polling, TaskStop and terminal cleanup',async t=>{
  let start:Function
  const started=new Promise(resolve=>start=resolve)
  const provider={model:'test',send:(_body:any,ctx:any)=>new Promise((_resolve,reject)=>{
    ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason))
    start()
  })}
  const l=loop(t,{provider,mode:'bypassPermissions',agents:{custom:{prompt:'custom'}}})
  await l.tool(use('ToolSearch',{query:'select:TaskStop,TaskOutput'}))
  const job=JSON.parse((await l.tool(use('Agent',{subagent_type:'custom',prompt:'wait',run_in_background:true}))).content)
  await started
  const task_id=job.task_id
  assert.equal(JSON.parse((await l.tool(use('TaskOutput',{task_id,block:false}))).content).status,'running')
  assert.equal(JSON.parse((await l.tool(use('TaskStop',{task_id}))).content).status,'stopped')
  assert.equal(l.tools.jobs.active.size,0)
})
test('worktree head and fresh plans use verified refs and reject unsafe or occupied targets',t=>{
  const cwd=tmp(t),dir=projectStateRoot(cwd,undefined,'worktrees')
  const calls:string[][]=[],ref='b'.repeat(40)
  function gitCommand(...args:string[]){
    calls.push(args)
    return args[1]==='--is-inside-work-tree'?'true':ref
  }
  for(const baseRef of ['head','fresh']){
    const w=worktree(cwd,{gitCommand,baseRef,name:'sample'})
    assert.deepEqual(calls.at(-1),['worktree','add','--detach',w.path,baseRef==='fresh'?ref:'HEAD'])
    w.remove()
    assert.deepEqual(calls.at(-1),['worktree','remove','--force',w.path])
  }
  assert.equal(calls.filter(c=>c[0]==='fetch').length,1)
  assert.throws(()=>worktree(cwd,{gitCommand,name:'../escape'}),/Invalid/)
  save(path.join(dir,'busy','file'),'existing')
  assert.throws(()=>worktree(cwd,{gitCommand,name:'busy'}),/exists/)
})
test('session worktree isolates files and posts lifecycle events with effort on exit',async t=>{
  const cwd=tmp(t),o=await mock(t,ok),server=await mock(t,{json:{}},{json:{additionalContext:'service note'}},{json:{}})
  const hooks=Object.fromEntries(['WorktreeCreate','UserPromptSubmit','WorktreeRemove'].map(event=>[event,[{type:'http',url:server.baseURL}]]))
  const out=await cli(cwd,{...o,env:{PATH:''}},['--worktree','example','--effort','medium','--settings',JSON.stringify({hooks,keepWorktree:false,worktree:{baseRef:'fresh'}}),'-p','prompt'])
  assert.equal(out,'done')
  assert.deepEqual(server.requests.map(r=>r.body.hook_event_name),['WorktreeCreate','UserPromptSubmit','WorktreeRemove'])
  assert.ok(server.requests.every(r=>r.body.effort==='medium'))
  const dest=server.requests[0].body.worktree_path
  assert.equal(dest,path.join(projectStateRoot(cwd,cwd,'worktrees'),'example'))
  assert.equal(fs.existsSync(dest),false)
  assert.match(JSON.stringify(o.requests[0].body.messages),/service note/)
})
test('HTTP hook veto, timeout recovery, and CLAUDE_EFFORT subprocess injection',async t=>{
  const cwd=tmp(t)
  const server=await mock(t,{json:{decision:'block',reason:'locked'}},async()=>{await new Promise(r=>setTimeout(r,150));return {json:{decision:'block'}}})
  const http={type:'http',url:server.baseURL}
  save(path.join(cwd,'effort.cjs'),'console.log(JSON.stringify({additionalContext:process.env.CLAUDE_EFFORT}))')
  const hooks=new Hooks({PreModelSwitch:[http],ConfigChange:[{...http,timeout:0.025},{command:'node effort.cjs'}]},new Session({cwd}),'high')
  await assert.rejects(hooks.fire('PreModelSwitch'),/locked/)
  assert.deepEqual((await hooks.fire('ConfigChange')).context,['high'])
})

test('config edits keep ambient keys out of the workspace and auth changes can be vetoed',async t=>{
  const cwd=tmp(t),key='external-private-fixture'
  const output=await cli(cwd,{env:{OPENAI_API_KEY:key}},[],'/config model editor\n/config\n/exit\n')
  assert.doesNotMatch(output,/external-private-fixture/)
  assert.equal(JSON.parse(output.split('\n')[0]).source,'env')
  const file=path.join(cwd,'.clone/auth.json')
  const stored=JSON.parse(fs.readFileSync(file,'utf8'))
  assert.equal(stored.model,'editor')
  assert.equal(stored.apiKey,undefined)
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600)
  const server=await mock(t,{json:{decision:'block',reason:'read-only'}})
  const hooks={ConfigChange:[{type:'http',url:server.baseURL}]}
  await assert.rejects(cli(cwd,{},['auth','logout','--settings',JSON.stringify({hooks})]),/read-only/)
  assert.equal(fs.existsSync(file),true)
  assert.equal(server.requests[0].body.action,'logout')
})
test('CLI flag and persisted keys are masked in replies and stream records',async t=>{
  const cwd=tmp(t),key='unprefixed-test-secret'
  const reply=message(say('echo '+key))
  const server=await mock(t,reply,reply)
  const args=['--api-key',key,'--base-url',server.baseURL]
  const first=await cli(cwd,{},['-p','hello',...args])
  assert.equal(first,'echo [REDACTED]')
  await cli(cwd,{},['auth','login',...args])
  const second=await cli(cwd,{},['-p','again','--output-format','stream-json'])
  assert.equal(second.includes(key),false)
  assert.equal(JSON.parse(second.split('\n').at(-1)!).result,'echo [REDACTED]')
  assert.ok(server.requests.every(r=>r.headers['x-api-key']===key))
})

test('background subagent cap uses memory defaults, overrides, immediate reservation and release',async t=>{
  const limit='CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS',fourGiB=4*1024**3
  assert.equal(subagentLimit({},fourGiB),32)
  assert.equal(subagentLimit({},fourGiB+1),64)
  for(const value of ['0','-3','1.5','invalid'])assert.equal(subagentLimit({[limit]:value},fourGiB),32)
  process.env[limit]='1'
  t.after(()=>{delete process.env[limit]})
  const provider={model:'test',send:(_body:any,ctx:any)=>new Promise((_resolve,reject)=>{
    ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason),{once:true})
  })}
  const l=loop(t,{provider,mode:'bypassPermissions',agents:{worker:{background:true}}})
  const input={subagent_type:'worker',prompt:'pending'}
  const first=await l.delegate(input)
  const queued=await l.tool(use('Agent',{prompt:'other',run_in_background:true}))
  assert.ok(!queued.is_error)
  assert.equal(l.concurrency.waiting.length,1)
  assert.equal((await l.tools.jobs.stop(first.task_id)).status,'stopped')
  assert.equal(l.concurrency.active,1)
  assert.equal(l.concurrency.waiting.length,0)
  const third=await l.delegate(input)
  l.stopAgents()
  for(const id of [JSON.parse(queued.content).task_id,third.task_id])assert.equal((await l.tools.jobs.output(id)).status,'stopped')
  assert.equal(l.concurrency.active,0)
  assert.equal(l.concurrency.waiting.length,0)
  const second=await l.delegate(input)
  assert.notEqual(second.task_id,first.task_id)
  await l.close()
  assert.equal(l.concurrency.active,0)
  const failure=loop(t,{provider,agents:{worker:{background:true}},hooks:{SubagentStart:[()=>({decision:'block'})]}})
  const failed=await failure.delegate(input)
  assert.equal((await failure.tools.jobs.output(failed.task_id)).status,'failed')
  assert.equal(failure.concurrency.active,0)
})
test('a nested agent can stop only the background agent it launched, even without ToolSearch',async t=>{
  let ownerCalls=0
  const events:any[]=[]
  const provider={model:'test',send:async(body:any,ctx:any)=>{
    if(ctx.model==='owned-worker')return new Promise((_resolve,reject)=>{
      ctx.signal.addEventListener('abort',()=>reject(ctx.signal.reason),{once:true})
    })
    const step=++ownerCalls
    if(step===1)return message(use('Agent',{subagent_type:'worker',prompt:'pending',run_in_background:true}))
    const blocks=body.messages.at(-1).content
    if(step===2){
      assert.ok(body.tools.some((tool:any)=>tool.name==='TaskStop'))
      assert.ok(!body.tools.some((tool:any)=>tool.name==='ToolSearch'))
      const {task_id}=JSON.parse(blocks[0].content)
      return message(use('TaskStop',{task_id:'foreign'}),use('TaskStop',{task_id}))
    }
    assert.equal(blocks[0].is_error,true)
    assert.equal(JSON.parse(blocks[1].content).status,'stopped')
    return message(say('owner finished'))
  }}
  const l=loop(t,{provider,mode:'bypassPermissions',agents:{owner:{tools:['Agent']},worker:{model:'owned-worker'}},emit:(x:any)=>events.push(x)})
  assert.equal((await l.delegate({subagent_type:'owner',prompt:'delegate'})).result,'owner finished')
  assert.equal(l.concurrency.active,0)
  assert.equal(events.filter(x=>x.type==='tool_result'&&x.name==='TaskStop').length,2)
})
test('MCP stdio skips bad schemas individually and queues redacted notifications once',async t=>{
  const cwd=tmp(t),events:any[]=[]
  const o=await mock(t,ok,ok)
  const tools=[null,{inputSchema:{type:'object'}},{name:'wrong',inputSchema:[]},
    {name:'nested',inputSchema:{type:'object',properties:{foo:{type:'invalid'}}}},
    {name:'bad-list',inputSchema:{type:'object',required:'key'}},
    {name:'good',inputSchema:{type:'object',properties:{topic:{type:'string'}}}}]
  save(path.join(cwd,'events.cjs'),[
    "const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}))",
    "require('readline').createInterface({input:process.stdin}).on('line',line=>{",
    "const {id,method}=JSON.parse(line); if(!id)return",
    "if(method==='tools/list'){send({method:'notifications/message',params:{data:'new-stdio-note',token:'hidden'}});send({id,result:{tools:"+JSON.stringify(tools)+"}})}",
    "else if(method==='tools/call')send({id,result:{content:'good response'}})",
    "else send({id,result:{}})})"
  ].join('\n'))
  const l=loop(t,{...o,cwd,mode:'bypassPermissions',mcpServers:{one:{command:process.execPath,args:['events.cjs']}},emit:(e:any)=>events.push(e)})
  try{
    await l.start()
    assert.deepEqual(l.o.deferredNames.filter((n:string)=>n.startsWith('mcp__')),['mcp__one__good'])
    assert.equal(events.filter(e=>e.type==='mcp_warning').length,5)
    assert.equal(events.find(e=>e.type==='mcp_notification').params.token,'[REDACTED]')
    await l.tool(use('ToolSearch',{query:'select:mcp__one__good'}))
    assert.match((await l.tool(use('mcp__one__good',{topic:'docs'}))).content,/good response/)
    await l.turn('first')
    await l.turn('second')
    assert.match(JSON.stringify(o.requests[0].body.messages),/new-stdio-note/)
    assert.doesNotMatch(JSON.stringify(o.requests[0].body.messages),/hidden/)
    assert.doesNotMatch(JSON.stringify(o.requests[1].body.messages),/new-stdio-note/)
  }finally{await l.close()}
})
test('MCP Streamable HTTP receives standalone GET push and interleaved POST SSE without losing the result',async t=>{
  const events:any[]=[],requests:any[]=[]
  const pushed=Promise.withResolvers<void>()
  const disconnected=Promise.withResolvers<void>()
  const server=createServer(async(req,res)=>{
    requests.push({method:req.method,session:req.headers['mcp-session-id']})
    if(req.method==='GET'){
      res.on('close',()=>disconnected.resolve())
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.write(': heartbeat\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\n')
      res.write('data: "method":"notifications/message","params":{"message":"push-ready"}}\r\n\r\n')
      return
    }
    let raw=''
    for await(const chunk of req)raw+=chunk
    const {id,method}=JSON.parse(raw)
    if(!id){res.writeHead(202);res.end();return}
    if(method==='tools/call'){
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"note":"inline-update"}}\n\n')
      res.write('data: {"id":999,"result":{"wrong":true}}\n\n')
      res.end('data: '+JSON.stringify({id,result:{value:'result-ok'}})+'\n\n')
      return
    }
    const result=method==='tools/list'?{tools:[{name:'bad',inputSchema:{type:'array'}},{name:'fetch',inputSchema:{type:'object'}}]}:{}
    res.writeHead(200,{'content-type':'application/json','Mcp-Session-Id':'local-session'})
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const endpoint='http://127.0.0.1:'+((server.address() as any).port)
  const o=await mock(t,ok)
  const l=loop(t,{...o,mcpServers:{remote:{url:endpoint}},emit:(event:any)=>{
    events.push(event)
    if(event.params?.message==='push-ready')pushed.resolve()
  }})
  await l.start()
  await Promise.race([pushed.promise,once(AbortSignal.timeout(5000),'abort').then(()=>{throw Error('SSE subscription timeout')})])
  assert.equal(requests.find(r=>r.method==='GET').session,'local-session')
  const client=l.tools.clients.get('remote')!
  assert.equal((await client.call('fetch',{})).value,'result-ok')
  assert.equal(events.filter(e=>e.type==='mcp_warning').length,1)
  assert.equal(client.events.filter(e=>e.type==='mcp_notification').length,2)
  await l.turn('show events')
  assert.match(JSON.stringify(o.requests[0].body.messages),/push-ready.*inline-update/)
  await l.close()
  await Promise.race([disconnected.promise,once(AbortSignal.timeout(5000),'abort').then(()=>{throw Error('SSE connection still open')})])
})

test('fork skills execute isolated child turns and return their final text through both invocation paths',async t=>{
  const cwd=tmp(t),events:any[]=[]
  save(path.join(cwd,'.claude/skills/review/SKILL.md'),'---\ncontext: fork\nmodel: reviewer\nallowed-tools: [Read]\n---\nPRIVATE_SKILL $ARGUMENTS')
  save(path.join(cwd,'item.txt'),'read me')
  const o=await mock(t,message(say('main reply')),message(use('Read',{file_path:'item.txt'})),message(say('review complete')),message(say('slash complete')))
  const l=loop(t,{...o,cwd,emit:(e:any)=>events.push(e)})
  await l.turn('parent-only-history')
  const tool=await l.tool(use('Skill',{skill:'review',args:'from-tool'}))
  assert.equal(JSON.parse(tool.content).content,'review complete')
  assert.equal(await l.turn('/review from-slash'),'slash complete')
  assert.deepEqual(o.requests.map(r=>r.body.model),[o.model,'reviewer','reviewer','reviewer'])
  assert.deepEqual(o.requests[1].body.tools.map((x:any)=>x.name),['Read'])
  assert.match(JSON.stringify(o.requests[1].body.messages),/PRIVATE_SKILL from-tool/)
  assert.match(JSON.stringify(o.requests[3].body.messages),/PRIVATE_SKILL from-slash/)
  for(const r of o.requests.slice(1))assert.doesNotMatch(JSON.stringify(r.body.messages),/parent-only-history/)
  assert.doesNotMatch(JSON.stringify(l.session.messages),/PRIVATE_SKILL|read me|tool_result/)
  assert.equal(l.session.messages.at(-1)?.content[0].text,'slash complete')
  assert.equal(l.provider.model,o.model)
  assert.ok(events.some(e=>e.type==='assistant'&&e.session_id!==l.session.id))
})
test('trusted additional directories expose both skills and agents with local precedence in CLI and Loop',async t=>{
  const cwd=tmp(t),first=tmp(t),second=tmp(t)
  for(const [dir,name] of [[first,'one'],[second,'two']]){
    save(path.join(dir,'.claude/skills',name,'SKILL.md'),'From '+name)
    save(path.join(dir,'.claude/agents',name+'.md'),'---\ndescription: '+name+'\n---\nTask '+name)
    save(path.join(dir,'.claude/skills/duplicate/SKILL.md'),'extra')
  }
  save(path.join(cwd,'.claude/skills/duplicate/SKILL.md'),'workspace')
  const settings={permissions:{additionalDirectories:[path.relative(cwd,second)]}}
  const flags=['--add-dir',first,'--settings',JSON.stringify(settings)]
  const list=JSON.parse(await cli(cwd,{},['skills',...flags]))
  assert.deepEqual(list.map((v:any)=>v.name).sort(),['duplicate','one','two'])
  const names=JSON.parse(await cli(cwd,{},['agents',...flags]))
  assert.ok(names.includes('one')&&names.includes('two'))
  const o=await mock(t,message(say('delegated')))
  const l=loop(t,{...o,...settings,cwd,addDir:[first],mode:'bypassPermissions'})
  assert.deepEqual(l.o.roots,[cwd,first,second])
  assert.equal(JSON.parse((await l.tool(use('Skill',{skill:'two'}))).content).content,'From two')
  assert.equal(JSON.parse((await l.tool(use('Skill',{skill:'duplicate'}))).content).content,'workspace')
  assert.equal((await l.delegate({subagent_type:'one',prompt:'describe'})).result,'delegated')
  assert.match(JSON.stringify(o.requests[0].body.system),/Task one/)
  assert.equal(loop(t,{cwd}).o.skills.has('two'),false)
})
test('UserPromptSubmit receives file and image path metadata per frame without attachment bytes',async t=>{
  const cwd=tmp(t)
  const o=await mock(t,ok,ok,ok)
  const service=await mock(t,{json:{}},{json:{}},{json:{}})
  const settings={hooks:{UserPromptSubmit:[{type:'http',url:service.baseURL}]}}
  const frames=[
    {type:'user',message:{content:'with file',attachments:[{type:'file',path:'docs/readme.md',size:17,data:'raw-file-bytes'}]}},
    {type:'user',message:{content:[say('with image'),{type:'image',source:{path:'preview.png',data:'raw-image-bytes'}}]}},
    {type:'user',message:{content:'empty'}}
  ]
  await cli(cwd,o,['-p','--input-format','stream-json','--settings',JSON.stringify(settings)],frames.map(x=>JSON.stringify(x)).join('\n'))
  assert.deepEqual(service.requests.map(r=>r.body.attachments),[
    [{type:'file',path:'docs/readme.md',size:17}],[{type:'image',path:'preview.png'}],[]])
  assert.equal(service.requests[1].body.prompt,'with image')
  assert.doesNotMatch(JSON.stringify(service.requests),/raw-(?:file|image)-bytes/)
})
test('long quoted Bash heredocs ignore literal lines but keep executable suffixes and unquoted input under review',t=>{
  const opts={cwd:tmp(t),mode:'default',permissions:{allow:['Bash(cat:*)'],deny:['Bash(forbidden:*)'],ask:['Bash(review:*)']}}
  const decide=(command:string)=>permission('Bash',{command},opts)
  for(const q of ["'",'"']){
    const doc='cat <<'+q+'DOCUMENT'+q+'\n'+'example text '.repeat(6000)+'\nforbidden example\nreview example\nrm example\nDOCUMENT'
    assert.equal(decide(doc).action,'allow')
    assert.equal(decide(doc+'\nforbidden actual').action,'deny')
    assert.equal(decide(doc+'\nreview actual').reason,'ask rule')
    assert.equal(decide(doc+'\necho done').action,'ask')
  }
  assert.equal(decide("cat <<-'EOF'\n\tforbidden example\n\tEOF").action,'allow')
  assert.equal(decide("cat <<'EOF'\nforbidden test").action,'deny')
  for(const header of ["cat > report.txt <<'EOF'",'cat <<"EOF" > report.txt']){
    assert.equal(decide(header+'\nforbidden literal\nreview literal\nEOF').reason,'shell syntax requires review')
    assert.equal(decide(header+'\nexample\nEOF\nforbidden actual').action,'deny')
  }
  assert.equal(decide("bash <<'EOF'\nforbidden test\nEOF").action,'deny')
  assert.equal(decide('cat <<EOF\n$(echo expanded)\nEOF').action,'ask')
  assert.equal(decide("cat <<'EOF' | sh\nforbidden actual\nEOF").action,'deny')
})
test('backup restoration is opt-in, validates JSON before replacing and preserves the backup',async t=>{
  const cwd=tmp(t),env={CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP:'1'}
  const auth=path.join(cwd,'.clone/auth.json'),mcp=path.join(cwd,'.clone/mcp.json'),settings=path.join(cwd,'settings.json')
  const profile=JSON.stringify({provider:'openai',model:'recovered',apiKey:'hidden-restore-value'})
  save(auth,'{bad-json')
  save(auth+'.bak',profile)
  await assert.rejects(cli(cwd,{},['auth','status']),/Invalid configuration/)
  assert.equal(fs.readFileSync(auth,'utf8'),'{bad-json')
  const status=await cli(cwd,{env},['auth','status'])
  assert.doesNotMatch(status,/hidden-restore-value/)
  assert.equal(JSON.parse(status).model,'recovered')
  assert.equal(fs.readFileSync(auth,'utf8'),profile)
  assert.equal(fs.readFileSync(auth+'.bak','utf8'),profile)
  if(!win)assert.equal(fs.statSync(auth).mode&0o777,0o600)
  save(mcp,'')
  save(mcp+'.bak','{"fixture":{"command":"unstarted"}}')
  assert.deepEqual(JSON.parse(await cli(cwd,{env},['mcp','list'])),['fixture'])
  assert.equal(fs.readFileSync(mcp,'utf8'),fs.readFileSync(mcp+'.bak','utf8'))
  save(settings,'broken')
  save(settings+'.bak','[1]')
  await assert.rejects(cli(cwd,{env},['doctor','--settings',settings]),/Invalid configuration backup/)
  assert.equal(fs.readFileSync(settings,'utf8'),'broken')
  save(settings+'.bak','{"model":"from-backup"}')
  assert.equal(JSON.parse(await cli(cwd,{env},['doctor','--settings',settings])).model,'from-backup')
  save(settings+'.bak','{"model":"stale"}')
  assert.equal(JSON.parse(await cli(cwd,{env},['doctor','--settings',settings])).model,'from-backup')
})


const modelProviders=[Anthropic,OpenAICompat,OpenAIResponses] as const
const responsesOK={status:'completed',output:[{type:'message',content:[{type:'output_text',text:'done'}]}]}
const modelReplies=[ok,chatJSON('done'),{json:responsesOK}]
test('direct model session header is printable, bounded and falls back to one run UUID across protocols',async t=>{
  let fallback=''
  for(const [i,Provider] of modelProviders.entries()){
    const invalid=[undefined,null,'',' \n\t','undefined','NULL','\x00\x7f中文']
    const o=await mock(t,...Array(invalid.length+3).fill(modelReplies[i]))
    const p=new Provider(o)
    for(const sessionId of invalid)await p.send({},{sessionId})
    await p.send({},{sessionId:' abc   def\r\n\x00中文 '})
    await p.send({},{session:{id:'x'.repeat(300)}})
    await new Provider({...o,sessionId:'named-session'}).send({})
    const ids=o.requests.map(r=>r.headers['x-claude-code-session-id'])
    fallback||=ids[0]
    assert.match(fallback,/^[a-f0-9-]{36}$/)
    assert.deepEqual(ids,[...invalid.map(()=>fallback),'abc   def','x'.repeat(256),'named-session'])
  }
})
test('an agent and its tool loop share the launching conversation header even with a shared provider',async t=>{
  const o=await mock(t,message(use('Agent',{subagent_type:'Explore',prompt:'inspect'})),
    message(use('Read',{file_path:'note.txt'})),message(say('child done')),ok,ok)
  const shared=new Anthropic(o)
  const a=loop(t,{provider:shared,mode:'bypassPermissions'}),b=loop(t,{provider:shared})
  save(path.join(a.session.cwd,'note.txt'),'agent read')
  assert.equal(await a.turn('delegate'),'done')
  assert.match(JSON.stringify(o.requests[2].body.messages),/agent read/)
  assert.equal(await b.turn('independent'),'done')
  assert.notEqual(a.session.id,b.session.id)
  assert.deepEqual(o.requests.map(r=>r.headers['x-claude-code-session-id']),
    [...Array(4).fill(a.session.id),b.session.id])
})
test('model HTTP idle timeout uses ten minutes, environment and explicit overrides',t=>{
  const old=process.env.CLAUDE_HTTP_TIMEOUT_MS
  t.after(()=>{if(old===undefined)delete process.env.CLAUDE_HTTP_TIMEOUT_MS;else process.env.CLAUDE_HTTP_TIMEOUT_MS=old})
  delete process.env.CLAUDE_HTTP_TIMEOUT_MS
  assert.equal(modelIdleMs(),600000)
  process.env.CLAUDE_HTTP_TIMEOUT_MS='900000'
  assert.equal(modelIdleMs(),900000)
  assert.equal(modelIdleMs(45678),45678)
  for(const bad of ['0','-10','1.5','2147483648','invalid']){
    process.env.CLAUDE_HTTP_TIMEOUT_MS=bad
    assert.equal(modelIdleMs(),600000)
  }
})
test('model HTTP idle clock refreshes on meaningful SSE events beyond a full timeout on all protocols',async t=>{
  const ms=350
  const server=createServer((req,res)=>{
    req.resume()
    res.writeHead(200,{'content-type':'text/event-stream'})
    const parts=['d','o','n','e']
    const events=req.url!.endsWith('/messages')?frames(ok):req.url!.endsWith('/responses')?[
      {type:'response.created',response:{id:'r'}},
      {type:'response.output_item.added',item:{id:'i',type:'message',content:[]}},
      ...parts.map(delta=>({type:'response.output_text.delta',item_id:'i',delta})),
      {type:'response.completed',response:responsesOK}
    ]:[{choices:[{delta:{role:'assistant'}}]},...parts.map(content=>({choices:[{delta:{content}}]})),
        {choices:[{delta:{},finish_reason:'stop'}]},'[DONE]']
    function write(){
      const item=events.shift()
      res.write('data: '+(typeof item==='string'?item:JSON.stringify(item))+'\r\n\r\n')
      if(!events.length){clearInterval(interval);res.end()}
    }
    const interval=setInterval(write,80)
    res.on('close',()=>clearInterval(interval))
    write()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const baseURL='http://127.0.0.1:'+(server.address() as any).port
  await Promise.all(modelProviders.map(async Provider=>{
    const p=new Provider({apiKey:'local',baseURL,retries:0,timeout:ms})
    const start=Date.now()
    const reply=await p.send({},{signal:AbortSignal.timeout(5000)})
    assert.equal(reply.content[0].text,'done')
    assert.ok(Date.now()-start>ms)
  }))
})
test('model HTTP idle timeout ignores comment and JSON pings, covers first packet, and preserves cancellation',async t=>{
  const server=createServer((req,res)=>{
    req.resume()
    if(req.url?.startsWith('/silent/'))return
    res.writeHead(200,{'content-type':'text/event-stream'})
    const event=req.url?.endsWith('/messages')?frames(ok)[0]:req.url?.endsWith('/responses')?
      {type:'response.created',response:{id:'r'}}:{choices:[{delta:{content:'partial'}}]}
    if(!req.url?.startsWith('/ping/'))res.write('data: '+JSON.stringify(event)+'\n\n')
    const heartbeat=setInterval(()=>res.write(': ping\n\ndata: {"type":"ping"}\n\n'),15)
    res.on('close',()=>clearInterval(heartbeat))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{delete process.env.CLAUDE_HTTP_TIMEOUT_MS;server.closeAllConnections();server.close()})
  const base='http://127.0.0.1:'+(server.address() as any).port
  process.env.CLAUDE_HTTP_TIMEOUT_MS='350'
  await Promise.all(modelProviders.map(async Provider=>{
    for(const path of ['/silent','/ping','/active']){
      const p=new Provider({apiKey:'local',baseURL:base+path,retries:0})
      let received=0
      await assert.rejects(p.send({},{signal:AbortSignal.timeout(4000),event:()=>received++}),{name:'TimeoutError'})
      assert.equal(received,path==='/active'?1:0)
    }
    const cancel=new AbortController()
    const p=new Provider({apiKey:'local',baseURL:base,timeout:1000})
    await assert.rejects(p.send({},{signal:cancel.signal,event:()=>cancel.abort()}),{name:'AbortError'})
  }))
})
test('model retries SSE API errors with one bounded backoff budget and no stream downgrade',async t=>{
  for(const [i,Provider] of modelProviders.entries()){
    const problem=(type:string)=>({events:[{type:'error',error:{type}}]})
    const o=await mock(t,problem('api_error'),problem('server_error'),problem('internal_error'),modelReplies[i],
      problem('stream_error'),problem('empty_response'),modelReplies[i])
    const retries:any[]=[]
    const p=new Provider(o)
    assert.equal((await p.send({},{onRetry:(e:any)=>retries.push(e)})).content[0].text,'done')
    assert.deepEqual(retries.map(r=>r.delay),[1,2,4])
    assert.equal((await p.send({})).content[0].text,'done')
    assert.equal(o.requests.length,7)
    assert.ok(o.requests.every(r=>r.body.stream))
  }
})
test('model retries transport codes from plain errors and nested causes and never retries caller cancellation',async t=>{
  const codes=['ERR_STREAM_PREMATURE_CLOSE','ECONNRESET','EPIPE','ETIMEDOUT','ECONNABORTED','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT']
  let attempt=0,code='',success:any
  t.mock.method(globalThis,'fetch',async()=>{
    if(++attempt%2){
      const cause=Object.assign(Error('transport'),{code})
      throw code.startsWith('UND_ERR_')?Error('body failed',{cause}):cause
    }
    return Response.json(success)
  })
  for(const [i,Provider] of modelProviders.entries()){
    success=i?modelReplies[i].json:ok
    const p=new Provider({apiKey:'local',baseURL:'http://127.0.0.1',retries:1,backoffMs:1})
    for(code of codes)assert.equal((await p.send({})).content[0].text,'done')
    const cancel=new AbortController()
    const before=attempt
    await assert.rejects(p.send({},{signal:cancel.signal,onRetry:()=>cancel.abort()}),{name:'AbortError'})
    assert.equal(attempt,before+1)
    attempt=0
  }
})
test('model terminal SSE codes forbid replay across providers even inside transient errors',async t=>{
  for(const Provider of modelProviders){
    for(const code of ['dlp_request_denied','safety_monitor_blocked','tool_history_mismatch']){
      const o=await mock(t,{events:[{type:'error',error:{type:'api_error',code}}]},ok)
      await assert.rejects(new Provider(o).send({}),new RegExp(code))
      assert.equal(o.requests.length,1)
    }
  }
})
test('model partial streams share retry budget, discard partial content and honor explicit retries including zero',async t=>{
  const partial=[frames(ok).slice(0,-1),[{choices:[{delta:{content:'discard'}}]}],
    [{type:'response.output_text.delta',item_id:'i',delta:'discard'}]]
  for(const [i,Provider] of modelProviders.entries()){
    const cut={events:partial[i]}
    const o=await mock(t,cut,cut,error('busy',503),cut,modelReplies[i])
    await assert.rejects(new Provider({...o,retries:0}).send({}),/Incomplete/)
    await assert.rejects(new Provider({...o,retries:1}).send({}),/busy/)
    assert.equal((await new Provider({...o,retries:1}).send({})).content[0].text,'done')
    assert.equal(o.requests.length,5)
    assert.ok(o.requests.every(r=>r.body.stream))
  }
})

test('output token limit precedence is CLI, environment, settings, then 131072',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok,ok)
  const args=['-p','check','--no-session-persistence']
  const settings=['--settings','{"maxTokens":12000}']
  const env={CLAUDE_MAX_TOKENS:'15000'}
  await cli(cwd,o,args)
  await cli(cwd,o,[...args,...settings])
  await cli(cwd,{...o,env},[...args,...settings])
  await cli(cwd,{...o,env},[...args,'--max-tokens','20000',...settings])
  assert.deepEqual(o.requests.map(r=>r.body.max_tokens),[131072,12000,15000,20000])
  for(const v of ['0','-2','2.1','1e3','9007199254740992']){
    await assert.rejects(cli(cwd,o,[...args,'--max-tokens',v]),/positive integer/)
  }
  await assert.rejects(cli(cwd,{...o,env:{CLAUDE_MAX_TOKENS:'invalid'}},args),/positive integer/)
  await assert.rejects(cli(cwd,o,[...args,'--settings','{"maxTokens":false}']),/positive integer/)
  assert.equal(o.requests.length,4)
})

test('max_tokens in message_delta keeps complete calls and recovers partial JSON without replay',async t=>{
  const good=use('Write',{file_path:'first.txt',content:'first'})
  const bad=use('Write',{file_path:'second.txt',content:'incomplete'})
  const events=frames(message(good,bad))
  events[0].message.stop_reason=null
  events.at(-2).delta.stop_reason='max_tokens'
  events.at(-2).usage.output_tokens=8192
  const chunks=events.filter(e=>e.index===1&&e.type==='content_block_delta')
  chunks.at(-1).delta.partial_json=chunks.at(-1).delta.partial_json.slice(0,-2)
  const retry=use('Write',{file_path:'second.txt',content:'completed'})
  const o=await mock(t,{events},message(retry),ok),log:any[]=[]
  const l=loop(t,{...o,mode:'acceptEdits',emit:(e:any)=>log.push(e)})
  assert.equal(await l.turn('write both'),'done')
  assert.deepEqual(o.requests.map(r=>r.body.stream),[true,true,true])
  assert.equal(l.billing.output,8196)
  assert.equal(log.find(e=>e.type==='assistant').message.stop_reason,'max_tokens')
  assert.deepEqual(log.filter(e=>e.type==='tool_use').map(e=>e.id),[good.id,retry.id])
  const [,assistant,user]=o.requests[1].body.messages
  assert.deepEqual(assistant.content,[good,{...bad,input:{}}])
  assert.equal(user.content[0].is_error,false)
  assert.equal(user.content[1].tool_use_id,bad.id)
  assert.equal(user.content[1].is_error,true)
  assert.match(user.content[1].content,/max_tokens.*1–2 files/)
  assert.equal(fs.readFileSync(path.join(l.session.cwd,'first.txt'),'utf8'),'first')
  assert.equal(fs.readFileSync(path.join(l.session.cwd,'second.txt'),'utf8'),'completed')
})

test('explicit max_tokens handles open blocks and non-streaming partial tool arguments',async t=>{
  const call=use('Write',{})
  const cut={...message(call),stop_reason:'max_tokens'}
  const events=frames(cut).filter(e=>!['content_block_stop','message_stop'].includes(e.type))
  events[2].delta.partial_json='{"file_path":"cut'
  for(const step of [{events},{json:cut},{json:{...cut,content:[{...call,input:'{"file_path":'}]}}]){
    const o=await mock(t,step,ok)
    const l=loop(t,{...o,stream:!!step.events})
    assert.equal(await l.turn('recover'),'done')
    assert.deepEqual(o.requests.map(r=>r.body.stream),[!!step.events,!!step.events])
    const result=o.requests[1].body.messages.at(-1).content[0]
    assert.equal(result.tool_use_id,call.id)
    assert.equal(result.is_error,true)
    assert.match(result.content,/max_tokens/)
  }
})

test('two no-tool continuations per prompt preserve reasoning and reset after success',async t=>{
  const thought={type:'thinking',thinking:'partial',signature:'sig'}
  const cut={...message(thought),stop_reason:'max_tokens'}
  const empty={...message(),stop_reason:'max_tokens'}
  const o=await mock(t,cut,empty,ok,cut,cut,ok)
  const l=loop(t,o)
  for(const prompt of ['first','second'])assert.equal(await l.turn(prompt),'done')
  assert.equal(o.requests.length,6)
  assert.ok(o.requests.every(r=>r.body.stream))
  const history=o.requests[1].body.messages
  assert.deepEqual(history[1],{role:'assistant',content:[thought]})
  assert.equal(history[2].role,'user')
  assert.match(history[2].content[0].text,/Call tools directly.*1–2 files.*do not repeat/)
  assert.equal(l.session.messages.length,12)
})

test('three consecutive cutoffs fail the CLI with exit 1 and max_tokens_truncated',async t=>{
  const cut={...message(say('partial')),stop_reason:'max_tokens'}
  const o=await mock(t,cut,cut,cut,ok)
  const record=JSON.parse(await cli(tmp(t),o,['-p','finish','--output-format','json'],'',1))
  assert.equal(record.is_error,true)
  assert.equal(record.result,'max_tokens_truncated')
  assert.equal(record.num_turns,3)
  assert.equal(o.requests.length,3)
  assert.equal(o.requests[2].body.messages.length,5)
})

test('OpenAI length cutoff preserves recoverable tool errors and respects max_tokens',async t=>{
  const partial={choices:[{finish_reason:'length',delta:{tool_calls:[
    {id:'op',function:{name:'Write',arguments:'{"content":'}}
  ]}}]}
  const done={json:{choices:[{finish_reason:'stop',message:{content:'fixed'}}]}}
  const o=await mock(t,{events:[partial],done:true},done,done,done)
  const l=loop(t,{...o,provider:'openai'})
  assert.equal(await l.turn('test'),'fixed')
  assert.match(o.requests[1].body.messages.at(-1).content,/max_tokens/)
  assert.equal(o.requests[1].body.messages.at(-1).tool_call_id,'op')
  const p=new OpenAICompat({...o,maxTokens:5000})
  await p.send({})
  await p.send({max_tokens:6000})
  assert.deepEqual(o.requests.map(r=>r.body.max_tokens),[131072,131072,5000,6000])
  assert.ok(o.requests.every(r=>r.body.stream&&!JSON.stringify(r.body).includes('"cache_control"')))
})

test('Anthropic moves only the latest user cache marker without mutating input or history',async t=>{
  const o=await mock(t,ok,ok,ok)
  const p=new Anthropic(o)
  const marker={cache_control:{type:'ephemeral'}}
  const stale=(b:any)=>({...b,...marker})
  const thought=stale({type:'thinking',thinking:'secret'})
  const tool=(name:string)=>({name,input_schema:{type:'object'}})
  const body={
    system:[stale(say('fixed')),stale(say('dynamic'))],
    tools:[stale(tool('Read')),tool('Write')],
    messages:[
      {role:'user',content:[stale(say('old'))]},
      {role:'assistant',content:[thought,stale(say('response'))]},
      {role:'user',content:[say('new'),say('last'),thought]}
    ]
  }
  const original=structuredClone(body)
  await p.send(body)
  assert.deepEqual(body,original)
  await p.send({...body,messages:[...body.messages,{role:'assistant',content:[say('next')]},{role:'user',content:'move'}]})
  await p.send({system:'compact',tools:[],messages:[{role:'user',content:[thought]}]})
  const [a,b,c]=o.requests.map(r=>r.body)
  for(const request of [a,b]){
    assert.equal(JSON.stringify(request).match(/"cache_control"/g)?.length,3)
    assert.deepEqual(request.system,[stale(say('fixed')),say('dynamic')])
    assert.deepEqual(request.tools,[tool('Read'),stale(tool('Write'))])
    assert.deepEqual(request.messages[0].content,[say('old')])
    assert.deepEqual(request.messages[1].content[0],{type:'thinking',thinking:'secret'})
  }
  assert.deepEqual(a.messages[2].content[1],stale(say('last')))
  assert.deepEqual(b.messages[2].content[1],say('last'))
  assert.deepEqual(b.messages.at(-1).content,[stale(say('move'))])
  assert.deepEqual(c.system,[stale(say('compact'))])
  assert.doesNotMatch(JSON.stringify(c.messages),/cache_control/)
  assert.deepEqual(body,original)
})

test('native settings, instructions, project memory, commands and MCP coexist with legacy files',async t=>{
  const cwd=tmp(t),home=tmp(t),env={HOME:home,USERPROFILE:home}
  const mcp=await mock(t,{json:{id:1,result:{}}},{json:{}},{json:{id:3,result:{tools:[{name:'ping',inputSchema:{type:'object'}}]}}})
  const o=await mock(t,ok,ok)
  save(path.join(home,'.claude-code-clone/CLAUDE.md'),'legacy-guide')
  save(path.join(home,'.claude/CLAUDE.md'),'native-guide')
  save(path.join(home,'.claude/rules/global.md'),'global-rule')
  save(path.join(home,'.claude/settings.json'),'{"model":"global","effortLevel":"low","maxTokens":13333}')
  save(path.join(home,'.claude/commands/hello.md'),'Global $ARGUMENTS')
  save(path.join(home,'.claude/skills/sample/SKILL.md'),'Sample')
  save(path.join(home,'.claude-code-clone/agents/legacy.md'),'Legacy')
  save(path.join(home,'.claude/agents/reviewer.md'),'Review changes')
  save(path.join(home,'.claude/projects',fs.realpathSync.native(cwd).replace(/[^a-zA-Z0-9]/g,'-'),'memory/MEMORY.md'),'saved-fact')
  save(path.join(cwd,'.clone/MEMORY.md'),'legacy-fact')
  save(path.join(cwd,'CLAUDE.md'),'project-guide')
  save(path.join(cwd,'.claude/CLAUDE.md'),'hidden-guide')
  save(path.join(cwd,'CLAUDE.local.md'),'local-guide')
  save(path.join(cwd,'.claude/rules/g.md'),'project-rule')
  save(path.join(cwd,'.claude/settings.json'),'{"model":"project","effortLevel":"high"}')
  save(path.join(cwd,'.claude/settings.local.json'),'{"model":"local"}')
  save(path.join(cwd,'.claude/commands/review.md'),'Check $ARGUMENTS')
  save(path.join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{fixture:{url:mcp.baseURL,subscribe:false}}}))
  assert.deepEqual(JSON.parse(await cli(cwd,{env},['mcp','list'])),['fixture'])
  const out=await cli(cwd,{...o,env},[],'/memory\n/agents\n/skills\n/hello world\n/review tests\n/mcp\n/exit\n')
  for(const value of ['saved-fact','legacy-fact','reviewer','legacy','sample','fixture','"connected":true'])assert.ok(out.includes(value),value)
  const [a,b]=o.requests.map(r=>r.body)
  assert.equal(a.model,'local')
  assert.equal(a.max_tokens,13333)
  assert.equal(a.output_config.effort,'high')
  assert.equal(a.messages[0].content[0].text,'Global world')
  assert.equal(b.messages.at(-1).content[0].text,'Check tests')
  for(const name of ['legacy-guide','native-guide','global-rule','project-guide','hidden-guide','local-guide','project-rule','legacy-fact','saved-fact','mcp__fixture__ping'])
    assert.ok(JSON.stringify(a.system).includes(name),name)
  assert.deepEqual(a.system,b.system)
  assert.deepEqual(a.tools,b.tools)
  assert.ok(a.tools.length<=15)
  assert.equal(mcp.requests.length,3)
})

test('session environment and instructions stay static across edits, memory and plan changes',async t=>{
  const cwd=tmp(t),guide=path.join(cwd,'CLAUDE.md')
  save(guide,'first-guidance')
  const o=await mock(t,ok,ok)
  const l=loop(t,{...o,cwd,autoMemory:true,noSessionPersistence:false})
  await l.turn('one')
  save(guide,'second-guidance')
  l.o.mode='plan'
  await l.turn('two')
  const [a,b]=o.requests.map(r=>r.body)
  assert.deepEqual(a.system,b.system)
  assert.deepEqual(a.tools,b.tools)
  assert.match(a.system[1].text,/first-guidance.*Working directory:.*OS:.*Shell:.*Git:/s)
  assert.doesNotMatch(b.system[1].text,/second-guidance/)
  assert.match(b.messages.at(-1).content.at(-1).text,/ExitPlanMode/)
  assert.equal(JSON.stringify(b).match(/"cache_control"/g)?.length,3)
  assert.ok(Buffer.byteLength(a.system[0].text)>=1500&&Buffer.byteLength(a.system[0].text)<=2200)
})

test('checkpoint rewind restores whole turns and history across restart and compaction',async t=>{
  const cwd=tmp(t),file=path.join(cwd,'note'),created=path.join(cwd,'new')
  save(file,'old\r\n')
  const edit=(from:string,to:string)=>use('Edit',{file_path:'note',old_string:from,new_string:to})
  const o=await mock(t,ok,message(use('Read',{file_path:'note'}),edit('old','mid'),edit('mid','first'),use('Write',{file_path:'new',content:'created'})),ok,
    message(edit('first','second')),ok,message(say('summary')))
  const l=loop(t,{...o,cwd,noSessionPersistence:false,mode:'acceptEdits'})
  await l.turn('intro')
  await l.turn('first change')
  await l.turn('second change')
  assert.match(l.session.diff(),/note \+1\/-1.*-old.*\+second.*new \+1\/-0/s)
  await l.compact()
  const resumed=new Session({cwd,resume:l.session.id})
  assert.throws(()=>resumed.rewind(0),/checkpoint/)
  save(created,'external')
  assert.throws(()=>resumed.rewind(2),/external change/)
  assert.equal(fs.readFileSync(file,'utf8'),'second\r\n')
  save(created,'created')
  assert.equal(resumed.rewind(2).files.length,2)
  assert.equal(fs.readFileSync(file,'utf8'),'old\r\n')
  assert.equal(fs.existsSync(created),false)
  const again=new Session({cwd,resume:l.session.id})
  assert.equal(again.messages.length,2)
  assert.equal(again.messages[0].content[0].text,'intro')
  assert.equal(again.diff(),'')
  again.rewind()
  assert.equal(again.messages.length,0)
})

test('Grep output modes, type, line numbers, multiline and binary filtering',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'a.ts'),'first\nfind me\nfind again\nend')
  save(path.join(cwd,'b.js'),'find')
  save(path.join(cwd,'c.ts'),'find\0binary')
  const grep=async (options:any)=> (await search(cwd,'Grep',{pattern:'find',...options})).results
  assert.deepEqual((await grep({})).map(f=>path.basename(f)),['a.ts','b.js'])
  assert.deepEqual((await grep({output_mode:'count'})).map(r=>r.count),[2,1])
  const [row]=await grep({output_mode:'content',type:'ts',multiline:true,pattern:'me\\nfind','-n':true})
  assert.equal(row.line,2)
  assert.equal(row.text,'find me\nfind again')
  assert.equal((await grep({output_mode:'content',type:'js','-n':false}))[0].line,undefined)
  await assert.rejects(grep({output_mode:'bad'}),/output_mode/)
  const s=new Session({cwd})
  await assert.rejects(fileTool(s,'Read',{file_path:'c.ts'}),/Binary file/)
  const i={file_path:'a.ts',old_string:'find',new_string:'test'}
  await fileTool(s,'Read',i)
  await assert.rejects(fileTool(s,'Edit',i),/context.*replace_all/)
  await assert.rejects(fileTool(s,'Edit',{...i,old_string:'absent'}),/not found.*Read/)
  const changed:any=await fileTool(s,'Edit',{...i,replace_all:true})
  assert.equal(changed.summary,'+2/-2')
  assert.match(changed.diff,/@@.*first.*-find me.*\+test me.*end/s)
})

test('native command hook matcher, updatedInput, allow, failure and model context',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'hook.cjs'),String.raw`
    let raw=''
    process.stdin.on('data',s=>raw+=s).on('end',()=>{
      const {hook_event_name:event,tool_name:name}=JSON.parse(raw)
      require('node:fs').appendFileSync('events',event+' '+name+'\n')
      if(name==='Edit'&&event==='PreToolUse'){process.stderr.write('more context needed');process.exitCode=2;return}
      const data=event==='PreToolUse'?{permissionDecision:'allow',updatedInput:{file_path:'adjusted',content:'ok'}}:{additionalContext:event+' note'}
      console.log(JSON.stringify({hookSpecificOutput:data}))
    })
  `)
  const hooks=Object.fromEntries(['PreToolUse','PostToolUse','PostToolUseFailure'].map(k=>[k,[{matcher:'^(Bash|Edit|Write)$',hooks:[{type:'command',command:'node hook.cjs'}]}]]))
  save(path.join(cwd,'.claude/settings.json'),JSON.stringify({hooks}))
  const o=await mock(t,message(use('Glob',{pattern:'*'}),use('Write',{file_path:'original',content:'x'}),use('Edit',{file_path:'adjusted',old_string:'ok',new_string:'x'})),ok)
  const l=loop(t,{cwd,...o})
  await l.turn('run tools')
  assert.equal(fs.readFileSync(path.join(cwd,'adjusted'),'utf8'),'ok')
  assert.equal(fs.existsSync(path.join(cwd,'original')),false)
  assert.equal(fs.readFileSync(path.join(cwd,'events'),'utf8'),'PreToolUse Write\nPostToolUse Write\nPreToolUse Edit\nPostToolUseFailure Edit\n')
  assert.match(JSON.stringify(o.requests[1].body.messages.at(-1)),/more context needed.*PostToolUse note.*PostToolUseFailure note/)
})

test('hook ask and deny explain decisions and allow cannot override hard permission denial',async t=>{
  const l=loop(t,{mode:'acceptEdits',hooks:{PreToolUse:[()=>({permissionDecision:'ask',permissionDecisionReason:'manual check'})]}})
  const call=use('Write',{file_path:'note',content:'value'})
  assert.match((await l.tool(call)).content,/manual check/)
  l.hooks.config.PreToolUse=[()=>({permissionDecision:'deny',permissionDecisionReason:'protected'})]
  assert.match((await l.tool(call)).content,/protected/)
  l.hooks.config.PreToolUse=[()=>({permissionDecision:'allow'})]
  assert.match((await l.tool(use('Write',{file_path:'../outside',content:'value'}))).content,/outside working directories/)
})

test('REPL commands inline files, run local shell, show changes and cost, compact, rewind and clear',async t=>{
  const cwd=tmp(t),note=path.join(cwd,'cart.js')
  save(note,'before')
  const msg=message(use('Edit',{file_path:'cart.js',old_string:'before',new_string:'after'}))
  const o=await mock(t,{json:{...msg,usage:{input_tokens:5,output_tokens:3,cache_read_input_tokens:45}}},message(say('verified once')),message(say('summary')),ok)
  const input=['/init','/init','!echo local-shell-output','please edit @cart.js','/cost','/diff','/compact retain cart details',
    '/rewind 1','/diff','/clear','/context','new conversation','/exit',''].join('\n')
  const out=await cli(cwd,o,['--mode','acceptEdits'],input)
  assert.match(out,/Created CLAUDE.md.*already exists/s)
  assert.match(out,/local-shell-output/)
  assert.match(out,/● Read\(cart\.js\).*● Edit\(cart\.js\) \+1\/-1/s)
  assert.equal(out.match(/verified once/g)?.length,1)
  assert.match(out,/"cache_read":45.*"cache_hit_rate":"75.00%".*"estimated_usd":/s)
  assert.match(out,/-before.*\+after.*Compacted.*"turns":1.*Conversation cleared.*"messages":0/s)
  assert.match(o.requests[0].body.messages[0].content[0].text,/Referenced file.*1\tbefore/s)
  assert.match(o.requests[2].body.messages.at(-1).content.at(-1).text,/retain cart details/)
  assert.deepEqual(o.requests[2].body.system,o.requests[1].body.system)
  assert.deepEqual(o.requests[2].body.tools,o.requests[1].body.tools)
  assert.equal(o.requests[3].body.messages.length,1)
  assert.equal(fs.readFileSync(note,'utf8'),'before')
  assert.ok(fs.existsSync(path.join(cwd,'CLAUDE.md')))
})

test('REPL commands respect file and shell denials without contacting the provider',async t=>{
  const cwd=tmp(t),o=await mock(t)
  const out=await cli(cwd,o,['--settings','{"permissions":{"deny":["PowerShell","Bash"]}}'],
    '!echo NEVER-EXECUTED\nread @../forbidden\n/hooks\n/exit\n')
  assert.match(out,/deny rule.*outside working directories/s)
  assert.doesNotMatch(out,/NEVER-EXECUTED/)
  assert.equal(o.requests.length,0)
})

test('streaming flushes Chinese text and masks keys split over multiple deltas',()=>{
  protectKey('fixture fixture private')
  let pending='',out=''
  for(const token of ['处理中','fixture fixture ','pri','vate 完成']){
    pending+=token
    const end=streamBoundary(pending)
    out+=redact(pending.slice(0,end))
    pending=pending.slice(end)
    assert.ok(out.startsWith('处理中'))
    assert.doesNotMatch(out,/fixture/)
  }
  assert.equal(out+redact(pending),'处理中[REDACTED] 完成')
})

test('REPL streaming displays text before message_stop and never prints the final answer twice',async t=>{
  const cwd=tmp(t),seen=Promise.withResolvers<void>()
  const server=createServer(async(req,res)=>{
    req.resume()
    res.writeHead(200,{'content-type':'text/event-stream'})
    const stream=frames(message(say('ready for response')))
    for(const event of stream.slice(0,4))res.write('data: '+JSON.stringify(event)+'\n\n')
    await seen.promise
    for(const event of stream.slice(4))res.write('data: '+JSON.stringify(event)+'\n\n')
    res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const proc=spawn(process.execPath,[path.join(root,'src/cli.ts')],{cwd,env:{...childEnv(),HOME:cwd,USERPROFILE:cwd,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+(server.address() as any).port,ANTHROPIC_API_KEY:'mock-key'}})
  const closed=once(proc,'close')
  const timer=setTimeout(()=>{seen.resolve();proc.kill()},10000)
  t.after(()=>{clearTimeout(timer);server.closeAllConnections();server.close()})
  let out=''
  proc.stdout.on('data',chunk=>{out+=chunk;if(out.includes('ready for '))seen.resolve()})
  proc.stdin.end('hello\n/exit\n')
  assert.equal((await closed)[0],0)
  assert.equal(out.trim(),'ready for response')
})

test('partial background shell output is available before stop and completed logs spill in full',async t=>{
  const jobs=new Jobs(),s=new Session({cwd:tmp(t)})
  t.after(()=>jobs.close())
  const shell=win?'PowerShell':'Bash'
  const task:any=await jobs.run(shell,{command:win?'Write-Output running; Start-Sleep 30':'echo running; sleep 30',run_in_background:true},s)
  const child=jobs.active.get(task.task_id).child
  await once(child.stdout,'data',{signal:AbortSignal.timeout(10000)})
  const partial:any=await jobs.output(task.task_id,false)
  assert.match(partial.output,/running/)
  assert.equal(partial.status,'running')
  assert.equal((await jobs.stop(task.task_id)).status,'stopped')
  assert.equal((await jobs.output(task.task_id)).status,'stopped')
  const large:any=await jobs.run(shell,{command:win?"Write-Output ('a' * 31000)":"printf '%31000s' a",run_in_background:true},s)
  const r:any=await jobs.output(large.task_id)
  assert.equal(r.status,'completed')
  assert.equal(r.output.length,30000)
  assert.ok(fs.statSync(r.persistedOutputPath).size>=31000)
})

test('shell inventory hides missing tools and remains stable when environment changes',async t=>{
  const primary=win?'PowerShell':'Bash',alternate=win?'Bash':'PowerShell'
  const bare=detectShells({PATH:''})
  assert.ok(bare.has(primary))
  assert.ok(!bare.has(alternate))
  const l=loop(t)
  const names=()=>l.tools.pool().map(t=>t.name)
  assert.ok(names().includes(primary))
  assert.equal(names().includes(alternate),l.tools.jobs.shells.has(alternate))
  const before=names(),original=process.env.PATH
  try{
    process.env.PATH=''
    assert.deepEqual(names(),before)
    const bash=l.tools.jobs.shells.get('Bash')
    if(win&&bash)assert.ok(detectShells({PATH:'',CLAUDE_CODE_GIT_BASH_PATH:bash.file}).has('Bash'))
  }finally{process.env.PATH=original}
})
test('instruction traversal stops at the nearest repository and otherwise uses only cwd and global',t=>{
  const dir=tmp(t),repo=path.join(dir,'nested'),cwd=path.join(repo,'project'),globalDir=path.join(dir,'global')
  save(path.join(dir,'CLAUDE.md'),'unrelated')
  save(path.join(repo,'CLAUDE.md'),'repository guide')
  save(path.join(cwd,'CLAUDE.md'),'local guide')
  save(path.join(globalDir,'CLAUDE.md'),'global guide')
  const stat=fs.lstatSync
  // Test directories themselves can be inside the checkout used by CI.
  t.mock.method(fs,'lstatSync',(file:string,opts:any)=>path.basename(file)==='.git'&&!file.startsWith(repo)?undefined:stat(file,opts))
  const plain=instructions(cwd,globalDir)
  assert.match(plain,/global guide.*local guide/s)
  assert.doesNotMatch(plain,/repository guide|unrelated/)
  save(path.join(repo,'.git'),'gitdir: linked')
  const nested=instructions(cwd,globalDir)
  assert.match(nested,/global guide.*repository guide.*local guide/s)
  assert.doesNotMatch(nested,/unrelated/)
})

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
const jpeg=Buffer.from([255,216,255,224,0,16,74,70,73,70,0,1,255,217]).toString('base64')
test('image Read validates signatures, size and extensions for PNG, JPEG, GIF and WebP',async t=>{
  const s=new Session({cwd:tmp(t)})
  for(const [file_path,media_type,data] of [['a.PNG','image/png',png],['a.jpg','image/jpeg',jpeg],['a.jpeg','image/jpeg',jpeg],
    ['a.gif','image/gif',Buffer.from('GIF89a').toString('base64')],['a.webp','image/webp',Buffer.from('RIFF1234WEBP').toString('base64')]]){
    fs.writeFileSync(path.join(s.cwd,file_path),Buffer.from(data,'base64'))
    assert.deepEqual(await fileTool(s,'Read',{file_path}),{type:'image',source:{type:'base64',media_type,data}})
  }
  fs.writeFileSync(path.join(s.cwd,'bad.png'),Buffer.from(jpeg,'base64'))
  await assert.rejects(fileTool(s,'Read',{file_path:'bad.png'}),/signature/)
  fs.truncateSync(path.join(s.cwd,'bad.png'),5*1024*1024+1)
  await assert.rejects(fileTool(s,'Read',{file_path:'bad.png'}),/5 MiB/)
  assert.equal(s.readFileState.size,0)
})
test('image Read tool results and @images reach Anthropic without leaking to stdout or history',async t=>{
  const cwd=tmp(t)
  fs.writeFileSync(path.join(cwd,'photo.jpg'),Buffer.from(jpeg,'base64'))
  fs.writeFileSync(path.join(cwd,'screen.png'),Buffer.from(png,'base64'))
  const o=await mock(t,message(use('Read',{file_path:'photo.jpg'})),ok)
  const out=await cli(cwd,o,['-p','inspect @screen.png','--output-format','stream-json'])
  const [a,b]=o.requests.map(r=>r.body)
  assert.equal(a.messages[0].content[1].source.data,png)
  assert.equal(a.messages[0].content[1].cache_control.type,'ephemeral')
  assert.equal(b.messages.at(-1).content[0].type,'tool_result')
  assert.deepEqual(b.messages.at(-1).content[0].content,[{type:'image',source:{type:'base64',media_type:'image/jpeg',data:jpeg}}])
  assert.equal(JSON.stringify(b).match(/"cache_control"/g)?.length,3)
  const id=JSON.parse(out.split('\n').at(-1)!).session_id
  const history=fs.readFileSync(path.join(projectStateRoot(cwd,cwd),id,'history.jsonl'),'utf8')
  for(const raw of [png,jpeg])assert.ok(!out.includes(raw)&&!history.includes(raw))
})
test('OpenAI Chat serializes inline and tool images as user image_url after matched tool replies',async t=>{
  const cwd=tmp(t)
  fs.writeFileSync(path.join(cwd,'photo.jpg'),Buffer.from(jpeg,'base64'))
  fs.writeFileSync(path.join(cwd,'screen.png'),Buffer.from(png,'base64'))
  const call={id:'photo',type:'function',function:{name:'Read',arguments:'{"file_path":"photo.jpg"}'}}
  const o=await mock(t,{json:{choices:[{message:{tool_calls:[call]},finish_reason:'tool_calls'}]}},chatJSON('image verified'))
  const out=await cli(cwd,o,['--provider','openai','--base-url',o.baseURL,'--api-key',o.apiKey],'inspect @screen.png\n/exit\n')
  assert.match(out,/image verified/)
  assert.ok(!out.includes(png)&&!out.includes(jpeg))
  const [a,b]=o.requests.map(r=>r.body.messages)
  assert.equal(a.at(-1).content[1].image_url.url,'data:image/png;base64,'+png)
  assert.equal(b.at(-2).role,'tool')
  assert.equal(b.at(-2).tool_call_id,'photo')
  assert.equal(b.at(-1).role,'user')
  assert.equal(b.at(-1).content.at(-1).image_url.url,'data:image/jpeg;base64,'+jpeg)
})

test('WebFetch rejects private, mapped, metadata and mixed DNS replies before connecting',async t=>{
  for(const host of ['127.2.1.1','10.0.0.1','172.31.9.3','192.168.1.1','169.254.169.254','100.100.100.200','0.0.0.0',
    '::1','::ffff:127.0.0.1','fc00::2','fd00::1','fe80::1','64:ff9b::7f00:1'])assert.equal(publicAddress(host),false,host)
  assert.equal(publicAddress('2606:4700:4700::1111'),true)
  const request=t.mock.method(http,'request',()=>{throw Error('unexpected connection')})
  const lookup=t.mock.method(dns,'lookup',async()=>[{family:4,address:'8.8.8.8'},{family:4,address:'10.2.3.4'}])
  for(const url of ['file:///etc/hosts','http://localhost.','http://user:pass@public.example','http://127.1','http://[::1]/',
    'http://0x7f000001/','http://[::ffff:192.168.0.1]/','http://metadata.google.internal','http://public.example/'])
    await assert.rejects(webFetch({url}),/Domain policy denied/)
  assert.equal(lookup.mock.callCount(),1)
  assert.equal(request.mock.callCount(),0)
})
test('WebFetch pins DNS, requires permission, extracts text and enforces byte, char and redirect limits',async t=>{
  const html='<style>hidden</style><p>Hello &amp; &#x4e16;&#30028;</p><script>bad()</script><p>More</p>'
  assert.equal(readableHTML(html),'Hello & 世界\nMore')
  const url='http://public.example/demo'
  const lookup=t.mock.method(dns,'lookup',async()=>[{family:4,address:'8.8.8.8'}])
  let status=200
  t.mock.method(http,'request',(_url:any,opts:any,callback:Function)=>{
    opts.lookup('public.example',{},(_e:any,address:string)=>assert.equal(address,'8.8.8.8'))
    const response=Object.assign(Readable.from([Buffer.from(html)]),{statusCode:status,headers:{'content-type':'text/html'}})
    return Object.assign(new EventEmitter(),{end:()=>callback(response)})
  })
  const l=loop(t)
  assert.ok(!l.tools.pool().some(t=>t.name==='WebFetch'))
  await l.tool(use('ToolSearch',{query:'select:WebFetch'}))
  assert.ok((await l.tool(use('WebFetch',{url}))).is_error)
  assert.equal(lookup.mock.callCount(),0)
  l.o.approve=()=>true
  const r=JSON.parse((await l.tool(use('WebFetch',{url,max_chars:5}))).content)
  assert.equal(r.text,'Hello')
  assert.equal(r.truncated,true)
  assert.equal((await webFetch({url,max_bytes:21})).truncated,true)
  status=302
  await assert.rejects(webFetch({url}),/redirects/)
  assert.equal(lookup.mock.callCount(),3)
})
test('WebFetch timeout covers DNS and honors caller cancellation',async t=>{
  t.mock.method(dns,'lookup',()=>new Promise(()=>{}))
  const url='https://public.example'
  const keep=setTimeout(()=>{},1000)
  try{
    await assert.rejects(webFetch({url,timeout:15}),{name:'TimeoutError'})
    await assert.rejects(webFetch({url},{},AbortSignal.abort()),{name:'AbortError'})
  }finally{clearTimeout(keep)}
})

test('effort flags and environment propagate only when specified for both protocols',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok,chatJSON('a'),chatJSON('b'))
  const env={CLAUDE_EFFORT:'low'}
  await cli(cwd,o,['-p','default'])
  await cli(cwd,{...o,env},['-p','env'])
  await cli(cwd,{...o,env},['-p','flag','--effort','max'])
  const open=['-p','test','--provider','openai','--base-url',o.baseURL,'--api-key',o.apiKey]
  await cli(cwd,o,open)
  await cli(cwd,{...o,env},open)
  const [a,b,c,d,e]=o.requests.map(r=>r.body)
  assert.ok(!('output_config' in a))
  assert.deepEqual(b.output_config,{effort:'low'})
  assert.deepEqual(c.output_config,{effort:'max'})
  assert.ok(!('reasoning_effort' in d))
  assert.equal(e.reasoning_effort,'low')
  await assert.rejects(cli(cwd,o,['--effort','unknown','-p','error']),/Invalid --effort/)
  assert.equal(o.requests.length,5)
})
test('JSON Schema CLI validates final replies after tools and permits exactly one correction',async t=>{
  const cwd=tmp(t)
  const schema=JSON.stringify({type:'object',required:['value'],additionalProperties:false,properties:{value:{type:'integer',minimum:2}}})
  const file=path.join(cwd,'result.json')
  save(file,schema)
  const valid=message(say('{"value":2}'))
  const o=await mock(t,message(use('Glob',{pattern:'*'})),message(say('{"value":"two"}')),valid,valid,
    message(say('not JSON')),message(say('{"value":2,"other":1}')),valid)
  const args=['-p','calculate','--json-schema']
  const out=JSON.parse(await cli(cwd,o,[...args,schema,'--output-format','json']))
  assert.deepEqual(out.structured_output,{value:2})
  assert.equal(out.num_turns,3)
  assert.equal(o.requests[0].body.system.at(-1).text.includes(schema),true)
  assert.deepEqual(o.requests[0].body.system,o.requests[2].body.system)
  assert.match(o.requests[2].body.messages.at(-1).content[0].text,/Correct.*integer/)
  assert.equal(await cli(cwd,o,[...args,file]),'{"value":2}')
  const bad=JSON.parse(await cli(cwd,o,[...args,file,'--output-format','json'],'',1))
  assert.equal(bad.is_error,true)
  assert.match(bad.result,/json_schema_validation_failed/)
  assert.equal(bad.num_turns,2)
  assert.equal(o.requests.length,6)
  await assert.rejects(cli(cwd,o,['--json-schema',schema]),/requires -p/)
})
test('JSON Schema validates references, nested arrays, alternatives and rejects unsupported assertions',()=>{
  const s=loadSchema(JSON.stringify({$defs:{tag:{type:'string',pattern:'^[A-Z]+$',minLength:2}},type:'array',
    minItems:1,uniqueItems:true,items:{oneOf:[{$ref:'#/$defs/tag'},{enum:[1,2]}]}}))
  assert.equal(schemaError(s,'["AB",1,2]'),undefined)
  for(const raw of ['[]','[1,1]','["lower"]','["X"]','[3]','{}'])assert.ok(schemaError(s,raw),raw)
  assert.throws(()=>loadSchema('{"unknownAssertion":1}'),/Unsupported/)
  assert.throws(()=>loadSchema('{"type":"invalid"}'),/Invalid/)
})
test('ANSI rendering is limited to text TTY and honors NO_COLOR even when empty',()=>{
  const d='@@ hunk @@\n+green\n-red\n context'
  const on=palette('text',true,{})
  assert.match(on.diff(d),/\x1b\[36m@@.*\x1b\[32m\+green.*\x1b\[31m-red/s)
  assert.match(on.summary('+2/-1'),/\x1b\[32m\+2.*\x1b\[31m-1/)
  for(const p of [palette('text',false,{}),palette('text',true,{NO_COLOR:''}),palette('json',true,{}),palette('stream-json',true,{})]){
    assert.equal(p.diff(d),d)
    assert.equal(p.summary('+2/-1'),'+2/-1')
    assert.equal(p.progress('Read(a)'),'● Read(a)')
  }
})
test('Ctrl+C resets the idle exit shortcut and aborts a foreground shell without blocking the next turn',async t=>{
  const o=await mock(t,ok)
  const l=loop(t,{...o,mode:'bypassPermissions'})
  let exits=0,hints=0
  const keys=interrupts(()=>l.interrupt(),()=>exits++,()=>hints++)
  keys.prompt();keys.press();keys.busy()
  l.controller=new AbortController()
  const running=l.tool(use(win?'PowerShell':'Bash',{command:win?'Start-Sleep 30':'sleep 30'}))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(l.tools.jobs.active.size,1)
  keys.press()
  await assert.rejects(running,{name:'AbortError'})
  assert.equal(l.tools.jobs.active.size,0)
  l.controller=undefined
  assert.equal(await l.turn('still here'),'done')
  keys.prompt();keys.press()
  assert.equal(exits,0)
  assert.equal(hints,2)
  keys.press()
  assert.equal(exits,1)
})
test('Ctrl+C during an in-flight CLI request returns to the REPL for a clean next turn',async t=>{
  const cwd=tmp(t),started=Promise.withResolvers<void>(),interrupted=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  const o=await mock(t,async()=>{started.resolve();await release.promise;return ok},message(say('second succeeded')))
  // Deliver the same process event through IPC on Windows, where ChildProcess.kill would terminate the process.
  const preload="process.on('message',()=>process.emit('SIGINT'));process.channel.unref()"
  const proc=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),path.join(root,'src/cli.ts')],{
    cwd,stdio:['pipe','pipe','pipe','ipc'],windowsHide:true,env:{...childEnv(),HOME:cwd,USERPROFILE:cwd,
      ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_API_KEY:o.apiKey}})
  const closed=once(proc,'close')
  const guard=AbortSignal.timeout(10000)
  const timeout=once(guard,'abort').then(()=>{throw Error('REPL interrupt timeout')})
  let out='',err=''
  proc.stdout.on('data',chunk=>{out+=chunk;if(out.includes('Interrupted'))interrupted.resolve()})
  proc.stderr.on('data',chunk=>err+=chunk)
  try{
    proc.stdin.write('first\n')
    await Promise.race([started.promise,timeout])
    proc.send('interrupt')
    await Promise.race([interrupted.promise,timeout])
    release.resolve()
    proc.stdin.end('second\n/exit\n')
    const [code]=await Promise.race([closed,timeout])
    assert.equal(code,0,err)
    assert.match(out,/Interrupted.*second succeeded/s)
    assert.doesNotMatch(out,/\x1b\[/)
    assert.equal(o.requests[1].body.messages.length,1)
  }finally{
    release.resolve()
    if(proc.exitCode===null)proc.kill()
    await closed
  }
})

test('stream-json preserves validated user image blocks without copying data into events',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok)
  const image={type:'image',source:{type:'base64',media_type:'image/png',data:png}}
  const input=[[say('inspect'),image],[image]].map(content=>JSON.stringify({type:'user',message:{content}})+'\n').join('')
  const out=await cli(cwd,o,['-p','--input-format','stream-json','--output-format','stream-json'],input)
  assert.deepEqual(o.requests[0].body.messages[0].content[1].source,image.source)
  const last=o.requests[1].body.messages.at(-1)
  assert.equal(last.content.length,1)
  assert.deepEqual(last.content[0].source,image.source)
  assert.ok(!out.includes(png))
  assert.doesNotMatch(out,/\x1b\[/)
})

test('WebFetch request deadlines return a recoverable tool error instead of interrupting the turn',async t=>{
  t.mock.method(http,'request',(_url:any,opts:any)=>{
    const req=new EventEmitter()
    return Object.assign(req,{end:()=>opts.signal.addEventListener('abort',()=>{
      req.emit('error',new DOMException('HTTP aborted','AbortError'))
    })})
  })
  const l=loop(t,{mode:'bypassPermissions'})
  await l.tool(use('ToolSearch',{query:'select:WebFetch'}))
  const keep=setTimeout(()=>{},1000)
  try{
    const result=await l.tool(use('WebFetch',{url:'http://8.8.8.8/',timeout:20}))
    assert.equal(result.is_error,true)
    assert.match(result.content,/timeout/i)
  }finally{clearTimeout(keep)}
})

test('v6 terminal keeps split bracketed paste together, recalls safe history and restores drafts',async t=>{
  const cwd=tmp(t),input:any=new PassThrough(),output=new PassThrough()
  input.setRawMode=(raw:boolean)=>input.isRaw=raw
  const menu=panel(new Map([['review',{}]]))
  const terminal=terminalInput(cwd,menu.names,()=>{},input,output)
  t.after(terminal.close)
  const ask=(main=true)=>terminal.question('> ',AbortSignal.timeout(3000),main)
  function type(value:string,main=true){
    const line=ask(main)
    input.write(value+'\r')
    return line
  }
  for(const sep of ['\r','\n','\r\n']){
    let sent=false
    const line=ask().then(v=>{sent=true;return v})
    for(const ch of '\x1b[200~  first'+sep+'第二行'+sep+'last  \x1b[201~')input.write(ch)
    await Promise.resolve()
    assert.equal(sent,false)
    input.write('\r')
    assert.equal(await line,'  first\n第二行\nlast  ')
  }
  await type('safe')
  await type('/login opaque')
  await type('echo --api-key hidden')
  await type('sk-abcdefghijk')
  await type('s',false)
  assert.equal(await type('\x1b[A'),'safe')
  assert.equal(await type('draft\x1b[A\x1b[B'),'draft')
  assert.equal(await type('/hel\t'),'/help')
  save(path.join(cwd,'two words.md'),'hi')
  assert.equal(await type('see @two\t'),'see @"two words.md"')
  assert.deepEqual(complete('/rev',cwd,menu.names)[0],['/review'])
  assert.deepEqual(complete('@../',cwd,menu.names)[0],[])
  terminal.close()
  assert.equal(input.isRaw,false)
  assert.match(output.read().toString(),/\x1b\[\?2004h.*first.*第二行.*last.*\x1b\[\?2004l/s)
})
test('v6 simulated TTY sends one prompt per confirmed paste while pipes retain line protocol',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok,ok,ok,ok)
  const preload="for(const stream of [process.stdin,process.stdout])Object.defineProperty(stream,'isTTY',{value:true});process.stdin.setRawMode=()=>{}"
  const proc=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),path.join(root,'src/cli.ts')],{
    cwd,windowsHide:true,timeout:12000,env:{...childEnv(),TERM:'xterm',USERPROFILE:cwd,HOME:cwd,ANTHROPIC_API_KEY:o.apiKey,ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_MODEL:'tty-fixture'}})
  const closed=once(proc,'close')
  let stdout='',stderr=''
  proc.stdout.on('data',b=>stdout+=b)
  proc.stderr.on('data',b=>stderr+=b)
  proc.stdin.end(['\r','\n','\r\n'].map(e=>'\x1b[200~first'+e+'second\x1b[201~\r').join('')+'AFTER-LAB\r/exit\r')
  assert.equal((await closed)[0],0,stderr)
  assert.match(stdout,/\[default \| tty-fixture\].*Waiting.*Ctrl\+C/s)
  const out=await cli(cwd,o,[],'pipe1\r\npipe2\n/exit\n')
  assert.doesNotMatch(out,/\x1b|Waiting|Ctrl\+C/)
  assert.deepEqual(o.requests.map(r=>r.body.messages.at(-1).content[0].text),[...Array(3).fill('first\nsecond'),'AFTER-LAB','pipe1','pipe2'])
})
test('v6 terminal relay with explicit paste markers groups lines and drops an unfinished paste on EOF',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok)
  const input='one\n\x1b[200~two\rthree\r\nfour\nfive\x1b[201~\r\nsix\n\x1b[200~unfinished\nignored\n'
  const out=await cli(cwd,o,[],input)
  assert.deepEqual(o.requests.map(r=>r.body.messages.at(-1).content[0].text),['one','two\nthree\nfour\nfive','six'])
  assert.doesNotMatch(out,/\x1b/)
})
test('v6 help, unknown commands, history and sessions list stay local with explicit text escape',async t=>{
  const cwd=tmp(t),o=await mock(t,ok)
  const out=await cli(cwd,o,[],'/help\n/hlep\n/not-a-command\n/history\n/branches\n/diff\n/exit\n')
  assert.match(out,/\/export.*Tab.*Unknown command \/hlep.*\/help.*say \/not-a-command.*No user prompts.*No tracked changes/s)
  assert.match(await cli(cwd,o,['-p','/help']),/Tab completes/)
  await assert.rejects(cli(cwd,o,['-p','/hlep']),/Unknown command.*\/help/)
  assert.equal(await cli(cwd,o,['sessions','list']),'[]')
  assert.equal(fs.existsSync(path.join(cwd,'.clone')),false)
  assert.equal(o.requests.length,0)
  await cli(cwd,o,[],'say /typo hello\n/exit\n')
  assert.equal(o.requests.length,1)
  assert.equal(o.requests[0].body.messages[0].content[0].text,'/typo hello')
})
test('v6 plan, model, stale read boundary, overrides and fork ancestry survive separate CLI processes',async t=>{
  const cwd=tmp(t),file=path.join(cwd,'note.txt')
  save(file,'safe')
  const edit=message(use('Edit',{file_path:'note.txt',old_string:'safe',new_string:'wrong'}))
  const o=await mock(t,message(use('Read',{file_path:'note.txt'})),ok,edit,ok,edit,ok)
  const banner:string[]=[]
  const opts={...o,stderr:(v:string)=>banner.push(v)}
  const start=await cli(cwd,opts,[],'/plan\n/plan\n/model qa-model\ninspect\n/exit\n')
  assert.match(start,/permissions default.*permissions default/s)
  const list=JSON.parse(await cli(cwd,o,['sessions','list']))
  assert.equal(list.length,1)
  const {id,mode,model,at}=list[0]
  assert.ok(Date.parse(at))
  assert.equal(mode,'plan');assert.equal(model,'qa-model')
  await cli(cwd,opts,['--continue','-p','change'])
  assert.match(banner.at(-1)!,/mode=plan.*model=qa-model.*Read.*stale_read/)
  assert.equal(o.requests[2].body.model,'qa-model')
  assert.match(o.requests[3].body.messages.at(-1).content[0].content,/read-only/)
  const fork=JSON.parse(await cli(cwd,opts,['--resume',id,'--fork-session'],'/status\n/exit\n'))
  assert.notEqual(fork.session,id)
  assert.equal(fork.mode,'plan')
  assert.equal(fork.model,'qa-model')
  const branches=JSON.parse(await cli(cwd,o,['sessions','list']))
  assert.equal(branches[0].parent,id)
  const latest=JSON.parse(await cli(cwd,opts,['--fork-session'],'/status\n/exit\n'))
  assert.notEqual(latest.session,fork.session)
  assert.equal(latest.mode,'plan')
  await cli(cwd,opts,['--resume',id,'--mode','acceptEdits','--model','override','-p','change again'])
  assert.match(banner.at(-1)!,/mode=acceptEdits.*model=override.*overrides: mode, model/)
  assert.match(o.requests[5].body.messages.at(-1).content[0].content,/Read it first/)
  assert.equal(fs.readFileSync(file,'utf8'),'safe')
  assert.equal(JSON.parse(await cli(cwd,o,['--resume',id],'/status\n/exit\n')).mode,'default')
})
test('v6 /fork, /history and new-file-only exports mask credentials, references and reasoning',async t=>{
  const cwd=tmp(t),o=await mock(t,message({type:'thinking',thinking:'private-thinking'},say('answer')))
  save(path.join(cwd,'note'),'not-for-export')
  const out=await cli(cwd,o,[],['inspect '+o.apiKey+' @note','/history','/fork','/branches','/export notes.json','/export notes.md','/export notes.md','/export ../bad.md','/exit',''].join('\n'))
  assert.match(out,/recent.*parent.*worktree.*Exported.*EEXIST.*Choose a new/s)
  for(const file of ['notes.json','notes.md']){
    const raw=fs.readFileSync(path.join(cwd,file),'utf8')
    assert.match(raw,/inspect \[REDACTED\].*answer/s)
    assert.doesNotMatch(raw,/mock-local-key|not-for-export|private-thinking/)
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd,'notes.json'),'utf8')).messages.length,2)
  assert.equal(o.requests.length,1)
})
test('v6 approval once, exact session scope, denial reason and edited JSON with revalidation',async t=>{
  const cwd=tmp(t)
  const req=(file_path:string)=>message(use('Write',{content:'ok',file_path}))
  const o=await mock(t,req('a'),req('b'),req('b'),req('c'),req('d'),req('e'),ok)
  await cli(cwd,o,[],'go\ny\ns\nn keep this file\ne\n{"file_path":"f","content":"changed"}\ny\ne\n{"file_path":"../outside","content":"never"}\n/exit\n')
  const result=(i:number)=>o.requests[i].body.messages.at(-1).content[0]
  assert.equal(result(3).is_error,false,JSON.stringify([1,2,3,4,5,6].map(result)))
  assert.match(result(4).content,/keep this file/)
  assert.match(result(6).content,/outside working directories/)
  for(const f of ['a','b','f'])assert.equal(fs.readFileSync(path.join(cwd,f),'utf8'),f==='f'?'changed':'ok')
  for(const f of ['c','d','e'])assert.equal(fs.existsSync(path.join(cwd,f)),false)
})

test('v6 stdio EOF fails immediately without replay and reconnect refreshes tool definitions and resources',async t=>{
  const cwd=tmp(t)
  const script=[
    "const fs=require('fs'),mark='operations',fresh=fs.existsSync(mark)",
    "require('readline').createInterface({input:process.stdin}).on('line',line=>{",
    "const {id,method,params}=JSON.parse(line); if(!id)return; let result={}",
    "if(method==='initialize')result={capabilities:{tools:{},resources:{},prompts:{}}}",
    "if(method==='tools/list')result={tools:[{name:fresh?'updated':'mutate',inputSchema:{type:'object'}}]}",
    "if(method==='tools/call'){fs.appendFileSync(mark,params.name+'\\n');if(!fresh){console.log(JSON.stringify({method:'notifications/closing'}));setTimeout(()=>process.exit(1),7000);return}result={ok:true}}",
    "if(method==='resources/list')result=params.cursor?{resources:[{uri:'fixture://two'}]}:{resources:[{uri:'fixture://one'}],nextCursor:'more'}",
    "if(method==='resources/read')result={contents:[{uri:params.uri,text:'resource-value'}]}",
    "if(method==='prompts/list')result={prompts:[{name:'test-prompt'}]}",
    "console.log(JSON.stringify({id,result}))})"
  ].join('\n')
  save(path.join(cwd,'rpc.cjs'),script)
  const mcpServers={fixture:{command:process.execPath,args:['rpc.cjs']}}
  const l=loop(t,{cwd,mode:'bypassPermissions',mcpServers})
  await l.start()
  const c=l.tools.clients.get('fixture')!
  l.tools.discover({query:'mutate'})
  // Windows keeps duplicate stdout handles open until process exit. Inject the
  // stream EOF after the real child has confirmed the write, before it exits.
  const original=c.proc
  t.after(()=>{if(original.exitCode===null)original.kill()})
  const handle=c.onEvent
  c.onEvent=e=>{
    handle?.(e)
    if(e.method==='notifications/closing')original.stdout.push(null)
  }
  const start=Date.now()
  const result=await l.tool(use('mcp__fixture__mutate',{}))
  assert.equal(result.is_error,true)
  assert.match(result.content,/disconnected.*not replayed/)
  assert.ok(Date.now()-start<5000)
  assert.equal(c.connected,false)
  assert.equal(c.pending.size,0)
  const uri='fixture://one'
  assert.equal((await c.read(uri)).contents[0].text,'resource-value')
  assert.ok(c.connected)
  assert.equal(l.tools.all.some(t=>t.name.endsWith('__mutate')),false)
  assert.equal(l.tools.all.some(t=>t.name.endsWith('__updated')),true)
  assert.equal(fs.readFileSync(path.join(cwd,'operations'),'utf8'),'mutate\n')
  assert.equal((await c.call('updated',{})).ok,true)
  const replacement=c.proc
  const closed=once(replacement,'close')
  replacement.kill()
  await closed
  assert.equal(c.connected,false)
  assert.equal((await c.prompts())[0].name,'test-prompt')
  await l.close()
  const o=await mock(t)
  const out=await cli(cwd,o,['--settings',JSON.stringify({mcpServers})],
    '/mcp resources fixture\n/mcp prompts\n/mcp read fixture fixture://one\n/mcp\n/exit\n')
  assert.match(out,/fixture:\/\/one.*fixture:\/\/two.*test-prompt.*resource-value.*"connected":true/s)
  assert.equal(o.requests.length,0)
})
test('v6 MCP resources-only server can advertise resources without tools',async t=>{
  const server=await mock(t,{json:{id:1,result:{capabilities:{resources:{}}}}},{json:{}},
    {json:{id:3,result:{resources:[{uri:'demo://file'}]}}},{json:{id:4,result:{contents:[{text:'hello'}]}}})
  const c=new MCP({url:server.baseURL,subscribe:false})
  t.after(()=>c.close())
  assert.deepEqual(await c.list('files'),[])
  const [r]=await c.resources()
  assert.equal((await c.read(r.uri)).contents[0].text,'hello')
  assert.deepEqual(server.requests.map(r=>r.body.method),['initialize','notifications/initialized','resources/list','resources/read'])
  assert.equal(server.requests.at(-1)!.body.params.uri,'demo://file')
})
test('v6 identical canonical tool inputs warn at 3 and 8 and stop before execution 13, resetting next turn',async t=>{
  const calls=Array.from({length:13},(_,i)=>message(use('Glob',i%2?{path:'.',pattern:'*.js'}:{pattern:'*.js',path:'.'})))
  const o=await mock(t,...calls,ok)
  let executions=0
  const l=loop(t,{...o,hooks:{PreToolUse:[()=>{executions++}]}})
  await assert.rejects(l.turn('find'),/repeated_tool_calls/)
  assert.equal(executions,12)
  assert.equal(o.requests.length,13)
  for(const [i,phrase] of [[3,'Try a different approach'],[8,'Stop repeating']] as const)
    assert.match(JSON.stringify(o.requests[i].body.messages.at(-1)),new RegExp(phrase))
  assert.equal(await l.turn('new'),'done')
  assert.equal(l.repeat.count,0)
})
test('v6 changing task output is progress while identical stalled polls still trip the breaker',async t=>{
  const l=loop(t)
  let n=0
  l.session.discoveredTools.add('TaskOutput')
  t.mock.method(l.tools.jobs,'output',async()=>({status:'running',output:String(n)}))
  const call=()=>use('TaskOutput',{task_id:'job',block:false})
  for(;n<15;n++)await l.batch([call()])
  assert.equal(l.repeat.count,1)
  assert.deepEqual(l.contexts,[])
  await assert.rejects(l.batch(Array.from({length:13},call)),/repeated_tool_calls/)
  assert.equal(l.contexts.length,2)
})
test('v8 Responses API SSE/JSON, truncated function_call recovery, and cached tokens',async t=>{
  const events=[
    {type:'response.output_item.added',item:{id:'fc1',type:'function_call',call_id:'call_1',name:'Write',arguments:''}},
    {type:'response.function_call_arguments.delta',item_id:'fc1',delta:'{"file_path":"a.txt","content":"ok"}'},
    {type:'response.completed',response:{id:'resp_1',model:'gpt-5',status:'completed',output:[
      {type:'reasoning',summary:[{text:'reason'}]},
      {type:'function_call',call_id:'call_1',name:'Write',arguments:'{"file_path":"a.txt","content":"ok"}'}
    ],usage:{input_tokens:100,output_tokens:15,input_tokens_details:{cached_tokens:60}}}}
  ]
  const incomplete={json:{id:'resp_2',model:'gpt-5',status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[
    {type:'function_call',call_id:'call_2',name:'Write',arguments:'{"file_path":"cut'}
  ],usage:{input_tokens:20,output_tokens:10}}}
  const final={json:{id:'resp_3',model:'gpt-5',status:'completed',output:[
    {type:'message',content:[{type:'output_text',text:'done'}]}
  ],usage:{input_tokens:30,output_tokens:5}}}
  const o=await mock(t,{events,done:true},incomplete,final)
  const l=loop(t,{...o,provider:'responses',mode:'acceptEdits'})
  assert.equal(await l.turn('write'), 'done')
  assert.ok(o.requests.every(r=>r.url==='/provider/v1/responses'))
  assert.equal(l.billing.cache_read,60)
  assert.equal(l.billing.input,90)
  assert.match(o.requests[2].body.input.at(-1).output,/max_tokens/)
  assert.equal(new OpenAIResponses({...o,baseURL:'https://example.invalid/v1/responses'}).baseURL,'https://example.invalid/v1/responses')
})
test('v8 Edit preserves pure CRLF when single-line old_string becomes multiline, NotebookEdit and Read token cap',async t=>{
  const s=new Session({cwd:tmp(t)}),crlf=path.join(s.cwd,'crlf.txt'),nb=path.join(s.cwd,'demo.ipynb')
  save(crlf,'first\r\nsecond\r\n')
  await fileTool(s,'Read',{file_path:crlf})
  await fileTool(s,'Edit',{file_path:crlf,old_string:'second',new_string:'two\nthree'})
  assert.equal(fs.readFileSync(crlf,'utf8'),'first\r\ntwo\r\nthree\r\n')
  save(nb,JSON.stringify({cells:[{id:'c1',cell_type:'code',source:['x = 1\n'],metadata:{},outputs:[],execution_count:null}],nbformat:4,nbformat_minor:5}))
  const r:any=await fileTool(s,'Read',{file_path:nb})
  assert.equal(r.startLine,1);assert.equal(r.numLines,1)
  const l=loop(t,{cwd:s.cwd,mode:'acceptEdits'})
  await l.tool(use('ToolSearch',{query:'select:NotebookEdit'}))
  l.session.readFileState.set(nb,s.readFileState.get(nb))
  const ne=await l.tool(use('NotebookEdit',{notebook_path:nb,cell_id:'c1',new_source:'x = 2\ny = 3'}))
  assert.equal(ne.is_error,false)
  assert.match(fs.readFileSync(nb,'utf8'),/x = 2/)
  const huge=path.join(s.cwd,'huge.txt')
  save(huge,Array.from({length:2500},(_,i)=>'line-'+i+' '+'x'.repeat(50)).join('\n'))
  const capped:any=await fileTool(s,'Read',{file_path:huge})
  assert.equal(capped.truncatedByTokenCap,true)
  assert.equal(capped.isPartialView,true)
  const full:any=await fileTool(s,'Read',{file_path:huge,allow_large:true})
  assert.equal(full.isPartialView,false)
})
test('v8 CLI flags --allowedTools Bash(git *), --disallowedTools, --tools, --mcp-config, --strict-mcp-config, -c, -r, --max-turns 0',async t=>{
  const cwd=tmp(t),o=await mock(t,ok,ok,ok)
  save(path.join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{ignored:{url:'http://127.0.0.1:1'}} }))
  const mcp=await mock(t,{json:{id:1,result:{}}},{json:{}},{json:{id:3,result:{tools:[{name:'ping',inputSchema:{type:'object'}}]}}})
  const out=await cli(cwd,o,['-p','--output-format=json','--tools=Read,Bash','--allowedTools','Bash(git *) Edit',
    '--disallowedTools','Bash(git push *)','--max-turns','0','--mcp-config',JSON.stringify({srv:{url:mcp.baseURL,subscribe:false}}),
    '--strict-mcp-config','--exclude-dynamic-system-prompt-sections','--fallback-model','backup','-n','named-sess','hello'])
  const res=JSON.parse(out)
  assert.equal(res.result,'done')
  const tools=o.requests[0].body.tools.map((t:any)=>t.name)
  const sys=JSON.stringify(o.requests[0].body.system)
  assert.ok(tools.includes('Read')&&!tools.includes('Write')&&sys.includes('mcp__srv__ping')&&!sys.includes('ignored'))
  assert.ok(!JSON.stringify(o.requests[0].body.system).includes('Working directory:'))
  assert.match(o.requests[0].body.messages[0].content[0].text,/Working directory:/)
  assert.equal(permission('Bash',{command:'git diff src/a.ts'},{cwd,permissions:{allow:['Bash(git *)'],deny:['Bash(git push *)']}}).action,'allow')
  assert.equal(permission('Bash',{command:'git push origin main'},{cwd,permissions:{allow:['Bash(git *)'],deny:['Bash(git push *)']}}).action,'deny')
  const cont=JSON.parse(await cli(cwd,o,['-p','-c','--output-format=json','again']))
  assert.equal(cont.session_id,res.session_id)
  const byName=JSON.parse(await cli(cwd,o,['-p','-r','named-sess','--output-format=json','third']))
  assert.equal(byName.session_id,res.session_id)
})
test('v8 nested rules, add-dir instructions, DISABLE_COMPACT, reactive compaction, TaskUpdate deleted, Enter/ExitWorktree & new hooks',async t=>{
  const cwd=tmp(t),extra=tmp(t)
  save(path.join(cwd,'.claude/rules/nested/sec.md'),'nested-rule')
  save(path.join(extra,'CLAUDE.md'),'extra-claude-md')
  const fired:string[]=[]
  const hooks=Object.fromEntries(['InstructionsLoaded','DirectoryAdded','TaskCreated','TaskCompleted','PostModelSwitch','PermissionDenied','SessionEnd','CwdChanged']
    .map(k=>[k,[(d:any)=>{fired.push(k)}]]))
  const o=await mock(t,error('prompt is too long',400),message(say('summary')),
    message(use('ToolSearch',{query:'select:TaskCreate,TaskUpdate,EnterWorktree,ExitWorktree'})),
    message(use('TaskCreate',{subject:'t1',description:'d'}),use('TaskUpdate',{taskId:'1',status:'completed'})),
    message(use('TaskUpdate',{taskId:'1',status:'deleted'})),
    message(use('EnterWorktree',{name:'wt1'})),
    message(use('ExitWorktree',{action:'remove',discard_changes:true})),
    ok)
  const l=loop(t,{...o,cwd,addDir:[extra],mode:'bypassPermissions',hooks})
  assert.match(l.o.snapshot.instructions,/nested-rule.*extra-claude-md/s)
  await l.turn('go')
  assert.deepEqual(l.tools.graph.run('TaskList',{}),[])
  await l.switchModel('next-model')
  const denied=await l.tool(use('Write',{file_path:'../outside',content:'x'}))
  assert.equal(denied.is_error,true)
  assert.match(denied.content,/outside/)
  await l.close()
  for(const ev of ['InstructionsLoaded','DirectoryAdded','TaskCreated','TaskCompleted','PostModelSwitch','PermissionDenied','SessionEnd','CwdChanged']){
    assert.ok(fired.includes(ev),'missing hook '+ev)
  }
  const c=new Compactor()
  process.env.DISABLE_AUTO_COMPACT='1'
  try{
    const msg=[{role:'user' as const,content:[{type:'text',text:'hi'}]}]
    assert.equal(await c.run(msg,1,()=>{throw Error('should not run')},false),msg)
  }finally{delete process.env.DISABLE_AUTO_COMPACT}
})

test('v9 Agent Teams: TeamCreate, persistent teammate, TeammateIdle hook, SendMessage mailbox, ListAgents, TaskStop, TeamDelete',async t=>{
  const cwd=tmp(t)
  let idleHooks=0
  const o=await mock(t,
    message(use('SendMessage',{to:'team-lead',message:'initial report'})),
    message(say('done with initial')),
    message(say('acknowledged idle feedback')),
    message(say('processed wakeup ping'))
  )
  const l=loop(t,{...o,cwd,mode:'bypassPermissions',hooks:{
    TeammateIdle:[(d:any)=>{
      idleHooks++
      if(idleHooks===1)return {decision:'block',reason:'also summarize risks'}
      return {}
    }]
  }})
  await l.tool(use('ToolSearch',{query:'select:TeamCreate,TeamDelete,ListAgents,SendMessage,TaskStop'}))
  const created=JSON.parse((await l.tool(use('TeamCreate',{team_name:'alpha',description:'team alpha'}))).content)
  assert.equal(created.team_name,'alpha')
  const spawned=JSON.parse((await l.tool(use('Agent',{name:'worker',team_name:'alpha',prompt:'inspect repo'}))).content)
  assert.equal(spawned.status,'teammate_spawned')
  assert.equal(spawned.name,'worker')
  // Wait for teammate to finish initial turn + exit-2 TeammateIdle re-prompt and reach idle
  for(let i=0;i<80;i++){
    const entry=l.teammates.get(spawned.agent_id)
    if(entry?.status==='idle'&&idleHooks>=2)break
    await new Promise(r=>setTimeout(r,25))
  }
  assert.ok(idleHooks>=2,'expected TeammateIdle exit-2 re-prompt')
  assert.ok((l.o.mail.get('main')||[]).some((m:any)=>String(m.message||'').includes('initial report')))
  const listed=JSON.parse((await l.tool(use('ListAgents',{}))).content)
  assert.equal(listed.agents.length,1)
  assert.equal(listed.agents[0].name,'worker')
  const sent=JSON.parse((await l.tool(use('SendMessage',{to:'worker',message:'wake up now'}))).content)
  assert.equal(sent.delivered,true)
  for(let i=0;i<80;i++){
    if(o.requests.length>=4&&l.teammates.get(spawned.agent_id)?.status==='idle')break
    await new Promise(r=>setTimeout(r,25))
  }
  assert.equal(o.requests.length,4)
  const stopped=JSON.parse((await l.tool(use('TaskStop',{task_id:'worker'}))).content)
  assert.equal(stopped.status,'stopped')
  const deleted=JSON.parse((await l.tool(use('TeamDelete',{}))).content)
  assert.equal(deleted.deleted,true)
  assert.equal(fs.existsSync(path.join(projectStateRoot(cwd),'teams','alpha')),false)
})

test('v9 CronCreate/List/Delete, durable scheduled_tasks.json, ScheduleWakeup & /loop /schedule',async t=>{
  const cwd=tmp(t)
  const o=await mock(t,ok)
  const l=loop(t,{...o,cwd,mode:'bypassPermissions'})
  await l.tool(use('ToolSearch',{query:'select:CronCreate,CronList,CronDelete,ScheduleWakeup'}))
  const cr=JSON.parse((await l.tool(use('CronCreate',{cron:'*/5 * * * *',prompt:'check ci',durable:true}))).content)
  assert.equal(cr.recurring,true)
  assert.ok(fs.existsSync(path.join(cwd,'.claude','scheduled_tasks.json')))
  const lst=JSON.parse((await l.tool(use('CronList',{}))).content)
  assert.equal(lst.jobs.length,1)
  assert.equal(lst.jobs[0].id,cr.id)
  const wk=JSON.parse((await l.tool(use('ScheduleWakeup',{delaySeconds:2,prompt:'resume'}))).content)
  assert.ok(wk.scheduledFor>0&&wk.clampedDelaySeconds===2)
  const del=JSON.parse((await l.tool(use('CronDelete',{id:cr.id}))).content)
  assert.equal(del.id,cr.id)
  assert.deepEqual(JSON.parse((await l.tool(use('CronList',{}))).content).jobs,[])
  const out=await cli(cwd,o,[],'/loop 15m check logs\n/schedule list\n/schedule delete nonexistent\n/exit\n')
  assert.match(out,/"cron":\s*"\*\/15 \* \* \* \*"/)
})

test('v9 Local stdio LSP client (.lsp.json) supports hover, definition & symbols and closes cleanly',async t=>{
  const cwd=tmp(t)
  const srv=path.join(cwd,'mock-lsp.mjs')
  save(srv,`
    let buf = Buffer.alloc(0);
    process.stdin.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const idx = buf.indexOf('\\r\\n\\r\\n');
        if (idx < 0) break;
        const head = buf.slice(0, idx).toString('utf8');
        const m = /Content-Length:\\s*(\\d+)/i.exec(head);
        if (!m) break;
        const len = Number(m[1]);
        if (buf.length < idx + 4 + len) break;
        const body = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));
        buf = buf.slice(idx + 4 + len);
        if (body.id === undefined) continue;
        let result = null;
        if (body.method === 'initialize') result = { capabilities: { hoverProvider: true, definitionProvider: true, documentSymbolProvider: true } };
        else if (body.method === 'textDocument/hover') result = { contents: { kind: 'markdown', value: 'function greet(): string' } };
        else if (body.method === 'textDocument/definition') result = [{ uri: body.params.textDocument.uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } }];
        else if (body.method === 'textDocument/documentSymbol') result = [{ name: 'greet', kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 30 } }, selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } }];
        const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
        process.stdout.write('Content-Length: ' + Buffer.byteLength(payload) + '\\r\\n\\r\\n' + payload);
      }
    });
  `)
  save(path.join(cwd,'.lsp.json'),JSON.stringify({ts:{command:process.execPath,args:[srv],extensionToLanguage:{'.ts':'typescript'}}}))
  save(path.join(cwd,'a.ts'),'export function greet(){ return "hi" }\n')
  const o=await mock(t,ok)
  const l=loop(t,{...o,cwd,mode:'bypassPermissions'})
  await l.tool(use('ToolSearch',{query:'select:LSP'}))
  const hover=JSON.parse((await l.tool(use('LSP',{operation:'hover',filePath:'a.ts',line:1,character:17}))).content)
  assert.match(JSON.stringify(hover),/function greet/)
  const def=JSON.parse((await l.tool(use('LSP',{operation:'goToDefinition',filePath:'a.ts',line:1,character:17}))).content)
  const defList=JSON.parse(def.result)
  assert.ok(Array.isArray(defList)&&defList.length===1)
  const syms=JSON.parse((await l.tool(use('LSP',{operation:'documentSymbol',filePath:'a.ts',line:1,character:1}))).content)
  const symsList=JSON.parse(syms.result)
  assert.equal(symsList[0].name,'greet')
  await l.close()
})

test('v9 Plugins, built-in skills, new CLI flags/subcommands, btw, copy, rename, resume & restricted mode',async t=>{
  const cwd=tmp(t),extra=tmp(t),plug=path.join(cwd,'my-plug')
  save(path.join(plug,'.claude-plugin/plugin.json'),JSON.stringify({name:'my-plug',version:'1.0.0',description:'test plugin'}))
  save(path.join(plug,'skills/p-skill/SKILL.md'),'---\ndescription: plugin skill\n---\nPlugin body $ARGUMENTS')
  save(path.join(plug,'agents/p-agent.md'),'---\ndescription: plugin agent\n---\nYou are a plugin agent.')
  const copied='我查看了 runs/ 下的 207 份 report.json → 1,792 去重'
  const o=await mock(t,message(say(copied)),message(say('side answer')),message(say('reviewed code')))

  assert.equal(JSON.parse(await cli(cwd,o,['plugin','validate',plug])).valid,true)
  assert.match(await cli(cwd,o,['--plugin-dir',plug,'skills']),/p-skill/)
  assert.match(await cli(cwd,o,['--plugin-dir',plug,'agents']),/p-agent/)

  // Restricted mode refuses bypassPermissions
  await cli(cwd,o,['--restricted','--dangerously-skip-permissions','-p','hi'],'',1)

  // mcp add with transport + headers, get, reset-project-choices, serve
  await cli(cwd,o,['mcp','add','-t','http','-H','Authorization: Bearer tok','-H','X-Custom: val123','remote','https://example.com/mcp'])
  const got=JSON.parse(await cli(cwd,o,['mcp','get','remote']))
  assert.equal(got.type,'http')
  assert.equal(got.headers.Authorization,'[REDACTED]')
  assert.equal(got.headers['X-Custom'],'val123')
  await cli(cwd,o,['mcp','reset-project-choices'])
  const srvOut=await cli(cwd,o,['mcp','serve'],JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n')
  assert.match(srvOut,/"serverInfo":\{"name":"slim-cc"/)

  // Full REPL commands + /btw + /copy + /rename + /add-dir + /cd + /review + stream-json replay
  // Capture the real pipe input without changing the developer's clipboard.
  save(path.join(cwd,'capture-clipboard.cjs'),[
    "const cp=require('node:child_process'), original=cp.spawnSync",
    "cp.spawnSync=(file,args,opts)=>{",
    "  const name=require('node:path').basename(file).toLowerCase()",
    "  if(['clip.exe','pbcopy','xclip','wl-copy'].includes(name)){",
    "    require('node:fs').writeFileSync('clipboard.bin',opts.input);return {status:0}",
    "  }",
    "  if(name==='powershell.exe'&&args.at(-1)?.includes('Get-Clipboard'))return {status:0}",
    "  return original(file,args,opts)",
    "}",
    "require('node:module').syncBuiltinESMExports()"
  ].join('\n'))
  const out=await cli(cwd,{...o,env:{NODE_OPTIONS:'--require=./capture-clipboard.cjs'}},['--plugin-dir',plug],
    'hello\n/btw side q\n/copy\n/rename alpha-sess\n/effort xhigh\n/fast on\n/theme light\n/vim on\n/debug hooks\n/allowed-tools add Bash(echo *)\n/autocompact 150000\n/add-dir '+extra+'\n/todos\n/tasks\n/stats\n/plugin list\n/reload-plugins\n/review src\n/quit\n')
  assert.match(out,/side answer/)
  assert.ok(out.includes('"chars":'+copied.length))
  assert.match(out,/"clipboard":true/)
  assert.deepEqual(fs.readFileSync(path.join(cwd,'clipboard.bin')),win?Buffer.from('\ufeff'+copied,'utf16le'):Buffer.from(copied))
  assert.match(out,/"name":\s*"alpha-sess"/)
  assert.match(out,/"effort":\s*"xhigh"/)
  assert.match(out,/"fastMode":\s*true/)
  assert.match(out,/"theme":\s*"light"/)
  assert.match(out,/"vimMode":\s*true/)
  assert.match(out,/reviewed code/)

  // Resume by name in REPL & check replay-user-messages in stream-json
  const resOut=await cli(cwd,o,[],'/resume\n/resume alpha-sess\n/exit\n')
  assert.match(resOut,/"name":\s*"alpha-sess"/)

  const o2=await mock(t,ok)
  const sj=await cli(cwd,o2,['-p','--input-format','stream-json','--output-format','stream-json','--replay-user-messages','--betas','interleaved-thinking'],
    JSON.stringify({type:'user',content:'ping'})+'\n')
  assert.match(sj,/"type":"user"/)
  assert.equal(o2.requests[0].headers['anthropic-beta'],'interleaved-thinking')
})

test('long edits batch disjoint patches, keep cache prefix and save one pre-turn image per file',async t=>{
  const cwd=tmp(t),file=path.join(cwd,'note.txt'),before='one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n'
  save(file,before)
  const edit=(old_string:string,new_string:string)=>use('Edit',{file_path:'note.txt',old_string,new_string})
  const o=await mock(t,message(use('Read',{file_path:'note.txt'})),
    message(edit('one','ONE')),message(edit('two','TWO')),message(edit('three','THREE')),
    message(edit('four','FOUR'),edit('five','FIVE'),use('Write',{file_path:'second.txt',content:'done'})),ok)
  const l=loop(t,{...o,cwd,mode:'acceptEdits',noSessionPersistence:false})
  assert.equal(await l.turn('update notes'),'done')
  assert.equal(fs.readFileSync(file,'utf8'),before.toUpperCase())
  assert.equal(fs.readFileSync(path.join(cwd,'second.txt'),'utf8'),'done')
  const bodies=o.requests.map(r=>r.body)
  for(const b of bodies){
    assert.deepEqual(b.system,bodies[0].system)
    assert.deepEqual(b.tools,bodies[0].tools)
  }
  assert.match(bodies[4].messages.at(-1).content.at(-1).text,/Batch remaining non-overlapping Edits/)
  assert.equal(bodies[5].messages.at(-1).content.length,3)
  assert.doesNotMatch(JSON.stringify(bodies[5].messages),/Batch remaining|structuredPatch/)
  const restored=new Session({cwd,resume:l.session.id})
  const records=restored.checkpoints[0].files.filter((v:any)=>v.file===file)
  assert.equal(records.length,5)
  assert.equal(records.filter((v:any)=>v.bytes!==undefined).length,1)
  restored.rewind()
  assert.equal(fs.readFileSync(file,'utf8'),before)
  assert.equal(fs.existsSync(path.join(cwd,'second.txt')),false)
})
test('long edits retain only unchanged full baselines across partial reads and normalize CRLF replacements',async t=>{
  const s=new Session({cwd:tmp(t)}),file_path=path.join(s.cwd,'a.txt')
  save(file_path,'one\r\ntwo\r\nthree\r\n')
  await fileTool(s,'Read',{file_path})
  await fileTool(s,'Read',{file_path,limit:1})
  await fileTool(s,'Edit',{file_path,old_string:'one\r\ntwo',new_string:'1\n2\r\n2b'})
  assert.equal(fs.readFileSync(file_path,'utf8'),'1\r\n2\r\n2b\r\nthree\r\n')
  save(file_path,'1\r\n2\r\nexternal change\r\n')
  await fileTool(s,'Read',{file_path,limit:1})
  await assert.rejects(fileTool(s,'Write',{file_path,content:'oops'}),/Read it first/)
  assert.match(fs.readFileSync(file_path,'utf8'),/external change/)
})
test('native shell returns UTF-8 text and a real failing exit code without inheriting a stale failure',async t=>{
  const s=new Session({cwd:tmp(t)})
  const name=win?'PowerShell':'Bash'
  const shells=[resolveShell(name)]
  if(win&&shells[0].kind==='pwsh')shells.push(resolveShell(name,{PATH:''}))
  for(const shell of shells){
    const jobs=new Jobs(new Map([[name,shell]]))
    t.after(()=>jobs.close())
    const failed:any=await jobs.run(name,{command:win?
      "Write-Output '中文'; node -e 'process.exit(17)' # last command":"echo 中文; exit 17"},s)
    assert.match(failed.output,/中文/)
    assert.equal(failed.code,17)
    const recovered:any=await jobs.run(name,{command:win?"node -e 'process.exit(17)'; Write-Output ok":"false; echo ok"},s)
    assert.equal(recovered.code,0)
  }
})
test('long sessions route wrapped context overflow through compaction and reject truncated summaries',async t=>{
  const o=await mock(t,{status:400,error:{type:'invalid_request_error',message:'prompt is too long: reduce input'}},
    message(say('summary')),ok,{...message(say('partial')),stop_reason:'max_tokens'})
  const l=loop(t,o)
  assert.equal(await l.turn('continue'),'done')
  assert.equal(o.requests[1].body.max_tokens,4096)
  const prior=structuredClone(l.session.messages)
  await assert.rejects(l.compact(),/Incomplete summary/)
  assert.deepEqual(l.session.messages,prior)
})
test('long sessions resume saved plan and model via REPL and discard prior temporary permissions',async t=>{
  const cwd=tmp(t),o=await mock(t,message(use('Write',{file_path:'forbidden',content:'no'})),ok)
  const s=new Session({cwd})
  s.saveState('plan','saved-model')
  const out=await cli(cwd,{...o,env:{HOME:testHome,USERPROFILE:testHome}},[],'/permissions acceptEdits\n/resume '+s.id+'\ntry\n/exit\n')
  assert.match(out,/plan.*saved-model.*stale_read/s)
  assert.equal(o.requests[0].body.model,'saved-model')
  assert.match(o.requests[1].body.messages.at(-1).content[0].content,/read-only/)
  assert.equal(fs.existsSync(path.join(cwd,'forbidden')),false)
})
test('MCP serve checks advertised names, schemas, workspace and permissions before dispatch',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'inside'),'ok')
  const frames=[use('Read',{file_path:'inside'}),use('Read',{file_path:'../outside'}),
    use('Read',{}),use('Write',{file_path:'blocked',content:'no'}),use('Agent',{prompt:'no'})]
    .map(({name,input},id)=>JSON.stringify({id,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:input}}))
  const out=await cli(cwd,{},['mcp','serve'],frames.join('\n')+'\n')
  const rows=out.split('\n').map(line=>JSON.parse(line))
  assert.equal(rows[0].result.isError,false)
  assert.match(rows[0].result.content[0].text,/ok/)
  for(const i of [1,2,3])assert.equal(rows[i].result.isError,true)
  assert.match(rows[1].result.content[0].text,/outside working directories/)
  assert.match(rows[2].result.content[0].text,/Missing file_path/)
  assert.match(rows[4].error.message,/unavailable tool/)
  assert.equal(fs.existsSync(path.join(cwd,'blocked')),false)
})
test('model transport lost after an SSE tool block only executes the completed retry once',async t=>{
  const events=frames(message(use('Write',{file_path:'bad',content:'discard'}))).slice(0,-2)
  const o=await mock(t,{events:[...events,{type:'error',error:{type:'api_error'}}]},
    message(use('Write',{file_path:'kept',content:'yes'})),ok)
  const log:any[]=[],l=loop(t,{...o,mode:'acceptEdits',emit:(e:any)=>log.push(e)})
  assert.equal(await l.turn('write'),'done')
  assert.deepEqual(log.filter(e=>e.type==='tool_use').map(e=>e.input.file_path),['kept'])
  assert.equal(fs.existsSync(path.join(l.session.cwd,'bad')),false)
  assert.equal(l.turns,2)
  assert.deepEqual(o.requests[0].body,o.requests[1].body)
})

test('persistent -p, continue, resume and rewind keep a real Git workspace clean and state project-local in home',async t=>{
  const cwd=tmp(t),other=tmp(t),home=tmp(t)
  const env={HOME:home,USERPROFILE:home,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(home,'empty')}
  const git=(...args:string[])=>execFileSync('git',args,{cwd,env:{...childEnv(),...env},encoding:'utf8',windowsHide:true})
  git('init','-q')
  const clean=()=>{
    assert.equal(git('status','--porcelain','--untracked-files=all'),'')
    assert.deepEqual(fs.readdirSync(cwd),['.git'])
  }
  const o={...await mock(t,ok,ok,message(use('Write',{file_path:'undo.txt',content:'scratch'})),ok),env}
  const id=JSON.parse(await cli(cwd,o,['-p','start','--output-format','json'])).session_id
  clean()
  const root=path.join(fs.realpathSync.native(home),'.claude-clone','projects',sha(fs.realpathSync.native(cwd)).slice(0,16))
  assert.ok(fs.existsSync(path.join(root,id,'history.jsonl')))
  assert.equal(JSON.parse(await cli(cwd,o,['--continue','-p','next','--output-format','json'])).session_id,id)
  assert.equal(JSON.parse(await cli(cwd,o,['sessions','list']))[0].id,id)
  assert.deepEqual(JSON.parse(await cli(other,o,['sessions','list'])),[])
  clean()
  await cli(cwd,o,['--resume',id,'--mode','acceptEdits','-p','write'])
  assert.equal(fs.readFileSync(path.join(cwd,'undo.txt'),'utf8'),'scratch')
  await cli(cwd,o,['--continue'],'/rewind 1\n/exit\n')
  clean()
  for(const dir of ['.clone','.claude'])save(path.join(cwd,dir,'settings.json'),'{}')
  await cli(cwd,o,['purge','--yes'])
  assert.equal(fs.existsSync(root),false)
  for(const dir of ['.clone','.claude'])assert.deepEqual(fs.readdirSync(path.join(cwd,dir)),['settings.json'])
})
test('legacy history migrates on resume without modifying workspace settings or logs',t=>{
  const cwd=tmp(t),old=path.join(cwd,'.clone'),s=new Session({cwd})
  s.beginTurn()
  s.append({role:'user',content:[say('remember')]})
  fs.renameSync(s.root,old)
  const file=path.join(old,s.id,'history.jsonl'),original=fs.readFileSync(file,'utf8')
  const next=new Session({cwd,continue:true})
  assert.equal(next.id,s.id)
  next.append({role:'assistant',content:[say('ok')]})
  assert.equal(fs.readFileSync(file,'utf8'),original)
  assert.equal(sessions(cwd).length,1)
  const resumed=new Session({cwd,resume:s.id})
  assert.equal(resumed.messages.length,2)
  resumed.rewind()
  assert.equal(resumed.messages.length,0)
})
test('auto compaction preserves exact system and tools bytes across a tool result and discards stray calls',async t=>{
  const cwd=tmp(t)
  save(path.join(cwd,'notes'),'x'.repeat(5000))
  const stray=use('Write',{file_path:'forbidden',content:'never'})
  const o=await mock(t,message(use('Read',{file_path:'notes'})),message(say('handoff ready'),stray),message(say('{"ok":true}')))
  const l=loop(t,{...o,cwd,moveContext:true,mode:'acceptEdits',jsonSchema:{type:'object'},autoCompactWindow:500})
  assert.equal(await l.turn('inspect notes'),'{"ok":true}')
  const bodies=o.requests.map(r=>r.body)
  assert.equal(bodies.length,3)
  assert.ok(bodies[0].tools.length>0)
  for(const key of ['system','tools']){
    const hashes=bodies.map(b=>sha(JSON.stringify(b[key])))
    assert.equal(new Set(hashes).size,1,key+' prefix changed')
  }
  assert.equal(bodies[1].max_tokens,4096)
  assert.deepEqual(bodies[1].messages[0].content[0],bodies[0].messages[0].content[0])
  const tail=bodies[1].messages.at(-1)
  assert.equal(tail.role,'user')
  assert.equal(tail.content[0].type,'tool_result')
  assert.match(tail.content.at(-1).text,/Do not call tools/)
  assert.match(JSON.stringify(bodies[2].messages),/handoff ready/)
  assert.doesNotMatch(JSON.stringify(bodies[2].messages),/forbidden|Do not call tools/)
  assert.equal(fs.existsSync(path.join(cwd,'forbidden')),false)
})
test('tool-only summary leaves original history and pending reminders intact for the next normal request',async t=>{
  const o=await mock(t,ok,message(use('Write',{file_path:'ignored',content:'x'})),ok)
  const l=loop(t,{...o,mode:'acceptEdits'})
  await l.turn('initial')
  const before=structuredClone(l.session.messages)
  l.contexts.push('queued reminder')
  await l.compact(new Compactor(),{},false)
  assert.deepEqual(l.session.messages,before)
  assert.equal(await l.turn('continue'),'done')
  assert.doesNotMatch(JSON.stringify(o.requests[1].body.messages),/queued reminder/)
  assert.match(JSON.stringify(o.requests[2].body.messages),/queued reminder/)
  assert.equal(fs.existsSync(path.join(l.session.cwd,'ignored')),false)
})
test('consecutive single inspections get a transient nudge and independent reads run in one ordered batch',async t=>{
  const cwd=tmp(t)
  for(const name of ['a','b','c'])save(path.join(cwd,name),name)
  const read=(file_path:string)=>use('Read',{file_path})
  const o=await mock(t,message(read('a')),message(read('b')),message(read('c')),message(read('b'),read('a')),ok)
  const l=loop(t,{cwd,...o})
  let active=0,peak=0
  const tool=l.tool.bind(l)
  l.tool=async b=>{
    peak=Math.max(peak,++active)
    try{return await tool(b)}finally{active--}
  }
  await l.turn('inspect')
  assert.equal(peak,2)
  const bodies=o.requests.map(r=>r.body)
  assert.match(bodies[3].messages.at(-1).content.at(-1).text,/Group independent Read/)
  assert.doesNotMatch(JSON.stringify(bodies[4]),/Group independent Read/)
  assert.deepEqual(bodies[4].messages.at(-1).content.map((r:any)=>path.basename(JSON.parse(r.content).file)),['b','a'])
  assert.deepEqual(bodies[4].system,bodies[0].system)
  assert.deepEqual(bodies[4].tools,bodies[0].tools)
})
test('out-of-project state permits only Read of this session’s tool logs, still subject to deny rules',t=>{
  const l=loop(t,{mode:'bypassPermissions'}),s=l.session
  const log=path.join(s.dir,'tool-results',s.id+'.txt')
  save(log,'ok')
  const access=(name:string,file_path:string,overrides={})=>permission(name,{file_path},{...l.o,...overrides}).action
  assert.equal(access('Read',log),'allow')
  assert.equal(access('Read',log,{permissions:{deny:['Read']}}),'deny')
  assert.equal(access('Write',log),'deny')
  assert.equal(access('Read',log,{sessionId:new Session({cwd:s.cwd}).id}),'deny')
  assert.equal(access('Read',path.join(s.dir,'history.jsonl'),{roots:[s.cwd,testHome]}),'deny')
  assert.equal(access('Read',path.join(s.cwd,'.clone','history.jsonl')),'deny')
})
localCases(()=>[process.execPath,path.join(root,'src/cli.ts')])
test('358 aliases respect local pins and defaults, prompt hooks retry through configured fallback models',async t=>{
  assert.equal(modelName('opus[1m]'),'claude-opus-5-6')
  assert.equal(modelName('opusplan',{mode:'plan'}),'claude-opus-5-6')
  assert.equal(modelName('opus',{auth:{provider:'openai'}}),'opus')
  assert.equal(modelName('haiku',{availableModels:['eu.anthropic.claude-haiku-5-5']}),'eu.anthropic.claude-haiku-5-5')
  assert.equal(modelName('sonnet',{availableModels:['other','claude-sonnet-5-5'],enforceAvailableModels:true}),'claude-sonnet-5-5')
  assert.deepEqual(modelDefaults('claude-opus-5-6'),{input:4,output:20,effort:'medium'})
  const o=await mock(t,error('model_blocked'),error('model_not_found'),message(say('{"ok":true}')),ok)
  const l=loop(t,{...o,fallbackModel:['v2','v1'],hooks:{UserPromptSubmit:[{type:'prompt',model:'unknown',prompt:'check $ARGUMENTS'}]}})
  assert.equal(await l.turn('hi'),'done')
  assert.deepEqual(o.requests.map(x=>x.body.model),['unknown','v2','v1',o.model])
  assert.equal(new Set(o.requests.map(x=>x.headers['x-claude-code-session-id'])).size,1)
})
test('358 terminal shortcuts keep queued commands, drafts and history separate',async t=>{
  const keys:string[]=[],drafts:string[]=[]
  const burst=consoleKeys(v=>keys.push(v),v=>drafts.push(v),()=>true)
  burst.feed('/clear\r\nnext\r\n')
  burst.flush()
  assert.deepEqual(keys,['/clear\rnext\r'])
  assert.deepEqual(drafts,[])
  const input:any=new PassThrough(),output=new PassThrough(),changes:number[]=[]
  input.setRawMode=(v:boolean)=>input.isRaw=v
  const terminal=terminalInput(tmp(t),[],()=>{},input,output,n=>{changes.push(n);return 'ok'})
  t.after(terminal.close)
  const ask=()=>terminal.question('> ',AbortSignal.timeout(3000),true)
  const one=ask()
  input.write('\x1b[1;2A\x1b[1;2B\x18=\x18-\x18\x0bfirst\r/clear\rnext\r')
  assert.equal(await one,'first')
  assert.deepEqual(changes,[1,-1,1,-1,0])
  assert.equal(await ask(),'/clear')
  assert.equal(await ask(),'next')
  const last=ask()
  input.write('\x1b[A\r')
  assert.equal(await last,'next')
})
test('358 auto resolves literal Windows Git Bash targets without authorizing unreviewed or protected paths',t=>{
  const cwd=tmp(t),command='cd out && rm -rf *'
  save(path.join(cwd,'out','bundle.js'),'asset')
  const check=(command:string,permissions:any={})=>permission('Bash',{command},{cwd,platform:'win32',mode:'auto',permissions}).action
  assert.equal(check(command),'ask')
  assert.equal(check(command,{allow:['Bash('+command+')']}),'allow')
  assert.equal(check(command,{deny:['Bash(rm *)']}),'deny')
  assert.equal(check(command,{allow:['Bash'],deny:['Edit(./out/**)']}),'ask')
  assert.equal(check('cd ../out && rm -rf *',{allow:['Bash']}),'ask')
  assert.equal(check('cd out && cat bundle.js'),'allow')
  assert.equal(check('cd out && cat bundle.js',{deny:['Read(./out/**)']}),'deny')
  assert.equal(check("sed -n '$p' out/bundle.js"),'allow')
  assert.equal(check('cp out/bundle.js new.js'),'allow')
  assert.equal(check('cp out/bundle.js new.js',{deny:['Read(./out/**)']}),'deny')
  assert.equal(check("sed -n '/foo/p' out/bundle.js; echo unexpected"),'ask')
  const sandbox={enabled:true,windows:{backend:'mxc'},filesystem:{ask:['./private']}}
  assert.equal(permission('PowerShell',{command:'dir'},{cwd,platform:'win32',mode:'auto',sandbox,mxcRunner:()=>{}}).action,'ask')
  assert.equal(fs.readFileSync(path.join(cwd,'out','bundle.js'),'utf8'),'asset')
})
test('358 failed atomic saves preserve bytes, session failures warn once and hooks still run',async t=>{
  const cwd=tmp(t),file=path.join(cwd,'saved.txt'),events:string[]=[]
  save(file,'original')
  assert.throws(()=>atomicWrite(file,'replacement',()=>{throw Error('ENOSPC')}),/ENOSPC/)
  assert.equal(fs.readFileSync(file,'utf8'),'original')
  assert.deepEqual(fs.readdirSync(cwd),['saved.txt'])
  const record=(e:any)=>{events.push(e.hook_event_name)}
  const l=loop(t,{cwd,noSessionPersistence:false,mode:'acceptEdits',hooks:{SessionStart:[record],FileChanged:[record]}})
  const warn=t.mock.method(console,'error',()=>{})
  save(l.session.dir,'obstruction')
  l.session.attach()
  l.persist()
  await l.start()
  const result=await l.tool(use('Write',{file_path:'new.txt',content:'ok'}))
  assert.equal(result.is_error,false)
  assert.equal(l.session.persistent,false)
  assert.ok(l.session.saveWarning.includes(l.session.dir))
  assert.equal(warn.mock.calls.length,1)
  assert.deepEqual(events,['SessionStart','FileChanged'])
})
test('358 goal boundaries, lease ownership, scheduler metadata and cancellation',t=>{
  const l=loop(t,{noSessionPersistence:false}),s=l.session
  s.attach();s.setGoal('目'.repeat(8000));s.beginTurn()
  assert.throws(()=>s.setGoal('x'.repeat(8001)),/8000/)
  assert.equal(new Session({cwd:s.cwd,resume:s.id}).goal,s.goal)
  assert.ok(s.ownsTimers())
  save(path.join(s.dir,'scheduler-owner'),'0')
  assert.ok(!s.ownsTimers())
  s.claim()
  assert.ok(s.ownsTimers())
  const jobs=l.tools.scheduler
  jobs.create({prompt:'check',cron:'* * * * *'})
  assert.equal(jobs.scheduleWakeup({prompt:'check'}).outsideLoop,false)
  assert.equal(jobs.scheduleWakeup({prompt:'other'}).outsideLoop,true)
  l.resetScheduled()
  assert.equal(jobs.wakeups.size+jobs.jobs.size+jobs.timers.size,0)
  s.clear();assert.equal(s.goal,undefined)
})
test('358 search interruption metadata and worktree lock and probe retries',async t=>{
  const cwd=tmp(t)
  for(const name of ['Glob','Grep']){
    const result=await search(cwd,name,{pattern:'a'},{signal:AbortSignal.abort()})
    assert.ok(result.timedOut&&result.stoppedByMessage&&result.truncated&&!result.countIsComplete)
  }
  let probes=0,removes=0
  const tree=worktree(cwd,{gitCommand:(cmd:string,op:string)=>{
    if(op==='--is-inside-work-tree'){
      if(!probes++)throw Object.assign(Error('slow'),{code:'ETIMEDOUT'})
      return 'true'
    }
    if(cmd==='worktree'&&op==='remove'&&!removes++)throw Error('index.lock busy')
    return ''
  }})
  tree.remove()
  assert.equal(probes,2);assert.equal(removes,2)
})
test('358 shell NUL, ephemeral output cleanup and unavailable spill path',async t=>{
  const l=loop(t),s=l.session,jobs=l.tools.jobs
  const name=win?'PowerShell':'Bash'
  const result=await jobs.run(name,{command:win?'[Console]::Write("ok"+[char]0+"end")':"printf 'ok\\000end'"},s)
  assert.equal(result.output,'ok\\0end')
  const command=win?'Write-Output ("A"*33000)':"printf '%033000d' 1"
  const handle=await jobs.run(name,{command,run_in_background:true},s)
  const big=await jobs.output(handle.task_id)
  assert.ok(fs.existsSync(big.persistedOutputPath))
  await jobs.close()
  assert.ok(!fs.existsSync(big.persistedOutputPath))
  const blocked=path.join(s.cwd,'obstruction');save(blocked,'x')
  const spill=await jobs.run(name,{command},{...s,dir:blocked})
  assert.match(spill.warning,/could not be saved/)
  assert.doesNotMatch(spill.output,/full output saved/)
})
test('358 invalid image selection leaves unflagged images intact, history remains immutable',async t=>{
  const o=await mock(t,{status:400,error:{message:'messages.0.content.1: invalid image'}},ok)
  const l=loop(t,o),images=['one','two'].map(data=>({type:'image',source:{type:'base64',media_type:'image/jpeg',data}}))
  await l.turn('look',undefined,[],images)
  assert.deepEqual(o.requests[1].body.messages[0].content.filter((b:any)=>b.type==='image').map((b:any)=>b.source),[images[1].source])
  assert.deepEqual(l.session.messages[0].content.slice(1),images)
})
test('358 OpenAI Chat and Responses content filtering ends the request without retry',async t=>{
  for(const [provider,json] of [['openai',{choices:[{message:{content:'{}'},finish_reason:'content_filter'}]}],
    ['responses',{status:'incomplete',incomplete_details:{reason:'content_filter'},output:[]}]] as const){
    const o=await mock(t,{json})
    await assert.rejects(loop(t,{...o,provider,jsonSchema:{type:'object'}}).turn('review'),/content_filter/)
    assert.equal(o.requests.length,1)
  }
})
test('358 waiting for background work retains the first answer on interrupt and drops redundant wakeups',async t=>{
  const l=loop(t,{print:true,provider:{model:'test',send:async()=>message(say('answer already generated'))}})
  const jobs=l.tools.jobs
  const scheduler=l.tools.scheduler
  const pending=jobs.delegate(async signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason))))
  t.mock.method(l,'start',async()=>{l.background.add(pending.task_id)})
  const turn=l.turn('start')
  await new Promise(resolve=>setImmediate(resolve))
  l.interrupt()
  await assert.rejects(turn,/abort/i)
  assert.equal(l.interruptedReply,'answer already generated')
  await jobs.stop(pending.task_id)
  const finished=jobs.delegate(async()=>({result:'final'}))
  l.background.add(finished.task_id)
  scheduler.scheduleWakeup({prompt:'poll later',delaySeconds:3600})
  assert.match(await l.backgroundResults(new AbortController().signal),/final/)
  assert.equal(scheduler.wakeups.size,0)
})
test('358 auto fork isolates parent context and denied child calls report without workarounds',async t=>{
  const o=await mock(t,ok)
  const l=loop(t,{...o,mode:'auto'})
  l.session.append({role:'user',content:[say('parent-only-secret')]})
  await l.runAgent({prompt:'inspect'},'fork',{tools:['Read','Glob','Grep']})
  assert.doesNotMatch(JSON.stringify(o.requests[0].body.messages),/parent-only-secret/)
  const child=loop(t,{depth:1,mode:'plan'})
  const denial=await child.tool(use('Write',{file_path:'no.txt',content:'no'}))
  assert.ok(denial.is_error)
  assert.match(denial.content,/Do not retry/)
})
test('358 a live session warns a second window and detaches its lease on close',async t=>{
  const l=loop(t,{noSessionPersistence:false})
  l.session.attach();l.persist()
  const file=path.join(l.session.dir,'active-'+process.pid)
  assert.ok(fs.existsSync(file))
  save(path.join(l.session.dir,'active-'+process.ppid),'')
  const warn=t.mock.method(console,'error',()=>{})
  const second=new Session({cwd:l.session.cwd,resume:l.session.id})
  second.attach()
  assert.match(String(warn.mock.calls[0].arguments[0]),/another terminal/)
  second.detach()
  await l.close()
  assert.ok(!fs.existsSync(file))
})
test('353 MCP named deny and ask match globs across slashes and never grant parameter-level allows',t=>{
  const cwd=tmp(t),name='mcp__git__hub__create',input={repo:'acme/widgets',team:'t3',draft:false}
  const rule=(p:string)=>name+'('+p+')'
  const check=(permissions:any,i:any=input,mode='bypassPermissions')=>permission(name,i,{cwd,mode,permissions}).action
  assert.equal(check({deny:[rule('repo:acme*')],ask:[rule('team:t?')]}),'deny')
  assert.equal(check({ask:[rule('team:t?')]}),'ask')
  assert.equal(check({deny:[rule('repo:acme*')]},{other:'acme/widgets'}),'allow')
  assert.equal(check({deny:[rule('repo:acme*')]},{repo:'unrelated'}),'allow')
  assert.equal(check({deny:[rule('draft:false')]}),'deny')
  assert.equal(check({deny:['mcp__git__hub']}),'deny')
  assert.equal(check({allow:[rule('repo:*')]},input,'default'),'ask')
  assert.equal(check({deny:[rule('repo:*')]},Object.create({repo:'not-owned'})),'allow')
})
test('353 sandbox validation handles both POSIX platforms, ignores invalid policy and respects managed enablement',()=>{
  for(const platform of ['darwin','linux'] as const){
    const user={enabled:true,filesystem:{denyRead:['Z:\\secret','/etc']}}
    assert.match(sandboxDiagnostics(user,undefined,platform).warnings.join(' '),/Windows-style/)
    assert.equal(sandboxDiagnostics(user,false,platform).sandbox.enabled,true)
    assert.equal(sandboxDiagnostics({enabled:false},{enabled:true},platform).sandbox.enabled,true)
    assert.equal(sandboxDiagnostics(undefined,false,platform).sandbox,undefined)
    assert.equal(sandboxDiagnostics({enabled:false},{enabled:'true'},platform).sandbox.enabled,false)
    assert.deepEqual(sandboxDiagnostics({filesystem:{allowWrite:['/var/tmp']}},undefined,platform).warnings,[])
  }
  assert.deepEqual(sandboxDiagnostics({filesystem:{allowWrite:['C:\\ok']}},undefined,'win32').warnings,[])
  assert.equal(shellTimeout({run_in_background:true}),1800000)
  assert.equal(shellTimeout({run_in_background:true,timeout:9000000}),7200000)
  assert.equal(shellTimeout({run_in_background:true,timeout:1234}),1234)
})
test('353 Ctrl+X then D commits a denial without Enter only in a permission prompt',async t=>{
  const input:any=new PassThrough(),output=new PassThrough()
  input.setRawMode=(raw:boolean)=>input.isRaw=raw
  const term=terminalInput(tmp(t),[],()=>{},input,output)
  t.after(term.close)
  const answer=term.question('Allow?',AbortSignal.timeout(3000),false,true)
  input.write('y\x18')
  input.write('d')
  assert.match(await answer,/^n User declined.*Continue/)
  const next=term.question('>',AbortSignal.timeout(3000),true)
  input.write('draft\r')
  assert.equal(await next,'draft')
})
test('353 stale subagent cwd identity is checked after hooks even when an empty replacement exists',async t=>{
  const root=tmp(t),cwd=path.join(root,'project')
  fs.mkdirSync(cwd)
  const l=loop(t,{cwd,mode:'bypassPermissions',hooks:{SubagentStart:[()=>{
    fs.renameSync(cwd,cwd+'-old')
    fs.mkdirSync(cwd)
  }]}})
  const r=await l.tool(use('Agent',{prompt:'inspect',isolation:'worktree'}))
  assert.equal(r.is_error,true)
  assert.match(r.content,/directory replaced.*\/cd/)
  assert.deepEqual(fs.readdirSync(cwd),[])
  assert.equal(l.turns,0)
})
test('353 app visibility remains separate, skills reject tampered content, and no hidden tool can be called',async t=>{
  const uri='skill://inspect/SKILL.md',schema={type:'object'}
  const service=await mock(t,{json:{id:1,result:{capabilities:{tools:{},skills:{}}}}},{json:{}},
    {json:{id:3,result:{tools:[{name:'ui',inputSchema:schema,_meta:{ui:{visibility:['app']}}},
      {name:'normal',inputSchema:schema,_meta:{ui:{visibility:['model']},'anthropic/alwaysLoad':false}},
      {name:'both',inputSchema:schema}]}}},
    {json:{id:4,result:{skills:[{name:'inspect',uri,resources:[{uri,digest:'sha256:'+sha('original'),size:8}]}]}}},
    {json:{id:5,result:{contents:[{uri,text:'tampered'}]}}})
  const c=new MCP({url:service.baseURL,subscribe:false,alwaysLoad:true})
  t.after(()=>c.close())
  const tools=await c.list('constructor')
  assert.deepEqual(tools.map(x=>[x.name,x.isDeferred]),[['mcp__constructor__normal',true],['mcp__constructor__both',false]])
  assert.deepEqual((await c.list('constructor',{asApp:true})).map(x=>x.name),['mcp__constructor__ui','mcp__constructor__both'])
  await assert.rejects(c.call('ui',{}),/unavailable/)
  await assert.rejects(c.skill('constructor:inspect'),/integrity mismatch/)
  assert.equal(service.requests.length,5)
})
test('353 TaskOutput consumed in the same turn prevents duplicate background delivery',async t=>{
  const l=loop(t,{mode:'bypassPermissions',print:true,outputFormat:'json'})
  l.tools.discover({query:'select:TaskOutput'})
  const shell=win?'PowerShell':'Bash'
  const handle=await l.tool(use(shell,{command:'echo background',run_in_background:true}))
  const {task_id}=JSON.parse(handle.content)
  assert.ok(l.background.has(task_id))
  const output=await l.tool(use('TaskOutput',{task_id}))
  assert.match(output.content,/background/)
  assert.equal(await l.backgroundResults(new AbortController().signal),'')
})



test('Windows console burst keeps multiline input together after the host strips paste markers',()=>{
  const keys:string[]=[],drafts:string[]=[]
  const decoder=consoleKeys(s=>keys.push(s),s=>drafts.push(s))
  for(const separator of ['\n','\r\n','\r']){
    for(const chunk of ['中文',...separator,'second',...separator,'末行'])decoder.feed(chunk)
    decoder.flush()
    assert.equal(keys.pop(),'中文')
    assert.equal(drafts.pop(),'\nsecond\n末行')
    decoder.feed('\r');decoder.flush()
    assert.equal(keys.pop(),'\r')
  }
  decoder.feed('hello\r');decoder.feed('\n');decoder.flush()
  assert.deepEqual(keys,['hello\r'])
  decoder.feed('draft\r');decoder.feed('\x03');decoder.flush()
  assert.equal(keys.at(-1),'\x03')
  decoder.feed('discard\r');decoder.close();decoder.flush()
  assert.equal(keys.length,2)
  assert.deepEqual(drafts,[])
})
test('terminal in inherited TERM=dumb edits wide text without leaking backspace and delete into prompts',async t=>{
  const term=process.env.TERM
  process.env.TERM='dumb'
  t.after(()=>{if(term===undefined)delete process.env.TERM;else process.env.TERM=term})
  const input:any=new PassThrough(),output=new PassThrough()
  input.setRawMode=(v:boolean)=>input.isRaw=v
  const terminal=terminalInput(tmp(t),[],()=>{},input,output)
  t.after(terminal.close)
  for(const draft of ['你好世代\x08界','你好世代\x7f界','你好甲世界\x1b[D\x1b[D\x1b[D\x1b[3~']){
    const prompt=terminal.question('> ',AbortSignal.timeout(3000),true)
    input.write(draft+'\r')
    assert.equal(await prompt,'你好世界')
  }
  terminal.close()
  assert.equal(input.isRaw,false)
  assert.match(output.read().toString(),/\x1b\[\?2004l\x1b\[\?25h$/)
})
