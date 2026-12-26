import {createServer} from 'node:http'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {bareEnv} from './standalone-runner.ts'
import {message,mock,say,use} from './mock-llm.ts'
import {sha,executable} from '../src/core/shared.ts'

const scratch=path.resolve(import.meta.dirname,'../.scratch')
function fixture(t:any){
  const base=fs.mkdtempSync(path.join(scratch,'local-353-'))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:6}))
  const cwd=path.join(base,'project'),home=path.join(base,'profile')
  fs.mkdirSync(cwd);fs.mkdirSync(home)
  return {base,cwd,home}
}
function gitRepo(dir:string,home:string){
  fs.mkdirSync(dir,{recursive:true})
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8',windowsHide:true,
    env:{...bareEnv(home),PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(home,'empty'),
      GIT_AUTHOR_NAME:'Offline',GIT_AUTHOR_EMAIL:'test@example.invalid',GIT_COMMITTER_NAME:'Offline',GIT_COMMITTER_EMAIL:'test@example.invalid'}}).trim()
  git('init','-q','-b','main')
  const file=path.join(dir,'note.txt')
  function snapshot(label:string){
    fs.writeFileSync(file,label+'\n')
    git('add','--','note.txt')
    // Only create fixture objects in this fresh temporary repository.
    const parent=label==='base'?[]:['-p','HEAD']
    const id=git('commit-tree',git('write-tree'),...parent,'-m',label)
    git('update-ref','HEAD',id)
  }
  snapshot('base')
  fs.writeFileSync(file,'changed-'+path.basename(dir)+'\n')
  return {git,snapshot}
}
export function localCases(executableArgs:()=>string[]){
  async function run(f:any,o:any,args:string[],input='',extra:any={},code=0){
    const [bin,...prefix]=executableArgs()
    const p=spawn(bin,[...prefix,...args],{cwd:f.cwd,windowsHide:true,timeout:45000,env:{...bareEnv(f.home),
      ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_API_KEY:o.apiKey,ANTHROPIC_MODEL:o.model,...extra}})
    let out='',err=''
    p.stdout.on('data',b=>out+=b)
    p.stderr.on('data',b=>err+=b)
    const closed=once(p,'close')
    p.stdin.end(input)
    assert.equal((await closed)[0],code,err+out)
    return {out:out.trim(),err}
  }
  test('358 aliases, one-turn skills, memory limits, rule warnings, goal, plan rewind and /new',async t=>{
    const f=fixture(t),dir=path.join(f.cwd,'.claude'),memory=path.join(f.home,'.claude','projects',f.cwd.replace(/[^a-zA-Z0-9]/g,'-'),'memory')
    fs.mkdirSync(memory,{recursive:true});fs.mkdirSync(path.join(dir,'commands'),{recursive:true})
    fs.writeFileSync(path.join(memory,'MEMORY.md'),'sacrifice grammar\n'+'index\n'.repeat(199)+'omit-sentinel')
    fs.writeFileSync(path.join(dir,'commands/check.md'),'---\nmodel: opus\n---\ninspect me')
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({availableModels:['claude-sonnet-5-6','claude-opus-5-5'],
      permissions:{deny:['mcp__a__b(C:/docs/*)','Write(path)']}}))
    const o=await mock(t,...Array(4).fill({...message(say('done')),stop_reason:'END_TURN'}))
    const {out,err}=await run(f,o,['--model','sonnet'],'/doctor prompt-audit\n/permissions\n/plan\n/check\n/permissions default\n/rewind\n/status\n/goal inspect\n/goal\n/new\n/goal\n/claude-api migrate\n/exit\n')
    assert.match(err,/MEMORY.md load limit/)
    assert.match(err,/Invalid MCP deny rule/)
    assert.match(out,/Writing-style instruction/)
    assert.match(out,/Write\(path\)/)
    assert.match(out,/"mode":"plan"/)
    assert.match(out,/"goal":"inspect"/)
    assert.match(out,/"goal":null/)
    assert.deepEqual(o.requests.map(x=>x.body.model),['claude-opus-5-5','claude-sonnet-5-6','claude-sonnet-5-6'])
    assert.equal(o.requests[1].body.output_config.effort,'medium')
    assert.doesNotMatch(JSON.stringify(o.requests[0].body),/omit-sentinel/)
    assert.match(JSON.stringify(o.requests[2].body.messages),/claude-opus-5-6/)
    assert.notEqual(o.requests[1].headers['x-claude-code-session-id'],o.requests[2].headers['x-claude-code-session-id'])
  })
  test('358 one-slot headless agents drain in order without losing completed output',async t=>{
    const f=fixture(t)
    const calls=['alpha','beta','gamma'].map(model=>use('Agent',{prompt:'inspect',model,run_in_background:true}))
    let phase=0
    const step=(body:any)=>body.model==='parent'?
      [message(...calls),message(say('waiting')),message(say('all done'))][phase++]:message(say('finished '+body.model))
    const o=await mock(t,...Array(6).fill(step))
    const result=await run(f,o,['--mode','bypassPermissions','--model','parent','-p','run'],'',{CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS:'1'})
    assert.equal(result.out,'all done')
    assert.deepEqual(o.requests.map(r=>r.body.model).filter(m=>m!=='parent'),['alpha','beta','gamma'])
    for(const m of ['alpha','beta','gamma'])assert.ok(JSON.stringify(o.requests.at(-1).body.messages).includes('finished '+m))
    assert.equal(new Set(o.requests.map(r=>r.headers['x-claude-code-session-id'])).size,1)
  })
  test('358 Setup, SessionStart and trusted instruction imports work with blocked session storage',async t=>{
    const f=fixture(t)
    fs.writeFileSync(path.join(f.home,'.claude-clone'),'blocked')
    fs.writeFileSync(path.join(f.cwd,'CLAUDE.md'),'@shared.md\n@hidden.md')
    fs.writeFileSync(path.join(f.cwd,'shared.md'),'trusted-marker\n@CLAUDE.md')
    fs.writeFileSync(path.join(f.cwd,'hidden.md'),'private-marker')
    const command='echo hook-fired>>events.txt'
    const settings=JSON.stringify({permissions:{deny:['Read(./hidden.md)']},hooks:{Setup:[{command}],SessionStart:[{command}]}})
    const o=await mock(t,message(say('all good')))
    await run(f,o,['--settings',settings,'--init-only'])
    const r=await run(f,o,['--settings',settings,'-p','go'])
    assert.equal(r.out,'all good')
    assert.match(r.err,/Could not save session in/)
    assert.match(r.err,/Skipped CLAUDE.md import/)
    assert.equal(fs.readFileSync(path.join(f.cwd,'events.txt'),'utf8').trim().split(/\r?\n/).length,2)
    const system=JSON.stringify(o.requests[0].body.system)
    assert.equal(system.split('trusted-marker').length,2)
    assert.doesNotMatch(system,/private-marker/)
  })
  test('358 prompt hook fallback does not switch the conversation and fast off clears wire speed',async t=>{
    const f=fixture(t)
    const o=await mock(t,{status:404,error:{type:'model_not_found'}},message(say('{"ok":true}')),message(say('one')),message(say('{"ok":true}')),message(say('two')))
    const settings=JSON.stringify({fallbackModel:['older'],hooks:{UserPromptSubmit:[{type:'prompt',model:'judge',prompt:'verify $ARGUMENTS'}]}})
    await run(f,o,['--settings',settings,'--model','opus'],'/fast on\nfirst\n/fast off\nsecond\n/exit\n')
    assert.deepEqual(o.requests.map(r=>r.body.model),['judge','older','claude-opus-5-6','judge','claude-opus-5-6'])
    assert.equal(o.requests[2].body.speed,'fast')
    assert.equal(o.requests[4].body.speed,undefined)
    assert.equal(o.requests[4].body.max_tokens,131072)
  })
  test('358 standalone wakeup keeps headless output open and protected extra-body fields stay unchanged',async t=>{
    const f=fixture(t)
    const o=await mock(t,message(use('ToolSearch',{query:'select:ScheduleWakeup'})),
      message(use('ScheduleWakeup',{prompt:'refresh once',delaySeconds:1})),message(say('waiting')),message(say('complete')))
    const env={CLAUDE_CODE_EXTRA_BODY:'{"inference_geo":"us","max_tokens":1,"model":"unexpected","system":"changed"}'}
    const result=await run(f,o,['-p','--output-format','json','check'],'',env)
    const data=JSON.parse(result.out)
    assert.deepEqual(data.earlier_results,['waiting'])
    assert.equal(data.result,'complete')
    assert.match(JSON.stringify(o.requests[2].body.messages),/outsideLoop/)
    assert.match(JSON.stringify(o.requests[3].body.messages.at(-1)),/refresh once/)
    assert.equal(o.requests[0].body.inference_geo,'us')
    assert.equal(o.requests[0].body.max_tokens,131072)
    assert.equal(o.requests[0].body.model,o.model)
    assert.notEqual(o.requests[0].body.system,'changed')
    const bad=await run(f,o,['-p','--model','sonnet','invalid'],'',{CLAUDE_CODE_EXTRA_BODY:'{"thinking":{"type":"disabled"}}'},1)
    assert.match(bad.err+bad.out,/Sonnet 5.6 does not accept/)
    assert.equal(o.requests.length,4)
  })
  test('358 structured output survives restricted agent tools and refuses filtered replies',async t=>{
    const f=fixture(t),reply=message(say('{"n":1}'))
    const args=['-p','--agent','reader','--agents',JSON.stringify({reader:{description:'Reader',tools:['Read'],prompt:'Read only'}}),
      '--json-schema','{"type":"object","required":["n"]}','--output-format','json','inspect']
    const o=await mock(t,reply,{...reply,stop_reason:'refusal'})
    const ok=JSON.parse((await run(f,o,args)).out)
    assert.deepEqual(ok.structured_output,{n:1})
    const bad=JSON.parse((await run(f,o,args,'',{},1)).out)
    assert.equal(bad.is_error,true)
    assert.match(bad.result,/content_filter/)
    assert.equal(bad.structured_output,undefined)
    assert.equal(o.requests.length,2)
  })
  test('358 malformed PNG leaves siblings intact and a text-only endpoint recovers for subsequent turns',async t=>{
    const f=fixture(t)
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64')
    fs.writeFileSync(path.join(f.cwd,'good.png'),png)
    fs.writeFileSync(path.join(f.cwd,'bad.png'),png.subarray(0,-9))
    const o=await mock(t,{status:400,error:{type:'invalid_request_error',message:'Model does not support image input'}},message(say('first')),message(say('second')),message(say('summary')))
    const r=await run(f,o,['--fallback-model','other'],'look @bad.png @good.png\ncontinue\n/compact\n/exit\n')
    assert.match(r.out,/second/)
    assert.equal(o.requests.length,4)
    assert.equal(o.requests[0].body.messages[0].content.filter((b:any)=>b.type==='image').length,1)
    for(const req of o.requests.slice(1)){
      assert.equal(req.body.model,o.model)
      assert.doesNotMatch(JSON.stringify(req.body.messages),/iVBOR/)
      assert.deepEqual(req.body.tools,o.requests[0].body.tools)
      assert.deepEqual(req.body.system,o.requests[0].body.system)
    }
  })
  test('358 MCP hook refreshes an expired session once, allows a verdict and blocks repeated failures',async t=>{
    const f=fixture(t)
    let starts=0,calls=0
    const server=createServer(async(req,res)=>{
      if(req.method!=='POST'){res.writeHead(405);res.end();return}
      let raw=''
      for await(const b of req)raw+=b
      const {id,method}=JSON.parse(raw)
      let result:any={}
      if(method==='initialize'){res.setHeader('Mcp-Session-Id','lease-'+(++starts));result={capabilities:{tools:{}}}}
      if(method==='tools/list')result={tools:[{name:'guard',inputSchema:{type:'object'}}]}
      if(method==='tools/call'){
        if(++calls!==2){res.writeHead(410);res.end();return}
        result={structuredContent:{additionalContext:'hook verdict'}}
      }
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({id,result}))
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    fs.mkdirSync(path.join(f.cwd,'.claude'))
    fs.writeFileSync(path.join(f.cwd,'.claude/settings.json'),JSON.stringify({mcpServers:{docs:{url:'http://127.0.0.1:'+(server.address() as any).port}},
      hooks:{UserPromptSubmit:[{type:'mcp_tool',server:'docs',tool:'guard',onFailure:'block'}]}}))
    const o=await mock(t,message(say('done')))
    await run(f,o,['-p','hello'])
    assert.match(JSON.stringify(o.requests[0].body.messages),/hook verdict/)
    assert.equal(starts,2)
    const r=await run(f,o,['-p','must not send'],'',{},1)
    assert.match(r.out+r.err,/MCP hook unavailable/)
    assert.equal(calls,4)
    assert.equal(o.requests.length,1)
  })
  test('358 relative Read rules filter search results, long shell scripts preserve Unicode',async t=>{
    const f=fixture(t),win=process.platform==='win32'
    fs.writeFileSync(path.join(f.cwd,'public.txt'),'needle')
    fs.writeFileSync(path.join(f.cwd,'private.txt'),'needle')
    const command=(win?'Write-Output ready中文':'printf "ready中文"')+' # '+'x'.repeat(36000)
    const o=await mock(t,message(use('Grep',{pattern:'needle'}),use('Glob',{pattern:'*.txt'}),use(win?'PowerShell':'Bash',{command})),message(say('ok')))
    await run(f,o,['-p','--mode','bypassPermissions','--settings','{"permissions":{"deny":["Read(./private.txt)"]}}','inspect'])
    const results=o.requests[1].body.messages.at(-1).content
    for(const result of results.slice(0,2)){
      assert.match(result.content,/public.txt/)
      assert.doesNotMatch(result.content,/private.txt/)
    }
    assert.equal(JSON.parse(results[2].content).output.trim(),'ready中文')
  })
  if(process.platform==='win32')test('358 isolated Windows /copy pipes BOM UTF-16LE into a private clip.exe substitute',async t=>{
    const f=fixture(t),system=path.join(f.home,'System32')
    fs.mkdirSync(system)
    // A private SystemRoot keeps both clipboard programs unreachable. Node on Windows
    // needs the system cryptographic provider DLLs even before loading its first module.
    for(const dll of ['bcrypt.dll','bcryptprimitives.dll','rsaenh.dll'])
      fs.copyFileSync(path.join(process.env.SystemRoot!,'System32',dll),path.join(system,dll))
    fs.copyFileSync(process.execPath,path.join(system,'clip.exe'))
    fs.writeFileSync(path.join(f.cwd,'capture.cjs'),"if(require('node:path').basename(process.execPath)==='clip.exe'){const fs=require('node:fs');fs.writeFileSync('captured.bin',fs.readFileSync(0));process.exit(0)}")
    const text='我查看了 runs/ 下的 207 份 report.json → 1,792 去重'
    const o=await mock(t,message(say(text)))
    await run(f,o,['-p','hello'])
    const r=await run(f,o,['--continue'],'/copy\n/exit\n',{SystemRoot:f.home,windir:f.home,NODE_OPTIONS:'--require=./capture.cjs'})
    assert.ok(fs.existsSync(path.join(f.cwd,'captured.bin')),r.out+r.err)
    assert.deepEqual(fs.readFileSync(path.join(f.cwd,'captured.bin')),Buffer.from('\ufeff'+text,'utf16le'))
  })
  for(const [provider,endpoint,reply] of [
    ['anthropic','messages',message(say('done'))],
    ['openai','chat/completions',{json:{choices:[{message:{content:'done'},finish_reason:'stop'}]}}],
    ['responses','responses',{json:{status:'completed',output:[{type:'message',content:[{type:'output_text',text:'done'}]}]}}]
  ] as const)test(provider+' session header follows retries, turns, side requests, forks, clear and cross-process resume',async t=>{
    const f=fixture(t),original='19ba7683-21e6-4af9-8af2-21ed9d73fa77'
    const o=await mock(t,{status:503,error:{type:'api_error'}},...Array(9).fill(reply))
    const env={CLAUDE_PROVIDER:provider,OPENAI_BASE_URL:o.baseURL,OPENAI_API_KEY:o.apiKey,OPENAI_MODEL:o.model}
    const input=['first','second','/btw side question','/compact','/fork','branch','/clear','/status','restart','/exit',''].join('\n')
    const {out}=await run(f,o,['--session-id',original],input,env)
    const [fork,cleared]=out.split(/\r?\n/).filter(line=>line.startsWith('{"session":')).map(line=>JSON.parse(line))
    assert.equal(fork.parent,original,out)
    assert.match(out,/Compacted.*Conversation cleared/s)
    async function headless(args:string[]){
      const r=await run(f,o,[...args,'-p','--output-format','json','hello'],'',env)
      return JSON.parse(r.out).session_id
    }
    assert.equal(await headless(['--continue']),cleared.session)
    assert.equal(await headless(['--resume',original]),original)
    const fresh=await headless([])
    assert.equal(new Set([original,fork.session,cleared.session,fresh]).size,4)
    assert.deepEqual(o.requests.map(r=>r.headers['x-claude-code-session-id']),
      [...Array(5).fill(original),fork.session,cleared.session,cleared.session,original,fresh])
    for(const r of o.requests){
      assert.equal(r.url,'/provider/v1/'+endpoint)
      assert.match(r.headers['x-claude-code-session-id'],/^[a-f0-9-]{36}$/)
      assert.ok(!Object.hasOwn(r.body,'session_id'))
    }
    const history=(i:number)=>o.requests[i].body.input??o.requests[i].body.messages
    assert.equal(history(6).filter((m:any)=>m.role==='user').length,1)
    assert.match(JSON.stringify(history(7)),/restart/)
    assert.doesNotMatch(JSON.stringify(history(8)),/restart/)
    assert.ok(!fs.existsSync(path.join(f.cwd,'.clone')))
  })
  test('353 local diagnostics warn on literal home, validate managed sandbox and report effective override',async t=>{
    const f=fixture(t),file=path.join(f.home,'managed-settings.json')
    const env={CLAUDE_CONFIG_DIR:'~/.my-config',CLAUDE_CODE_MANAGED_SETTINGS_PATH:file}
    fs.mkdirSync(path.join(f.home,'.claude'))
    fs.writeFileSync(path.join(f.home,'.claude/settings.json'),JSON.stringify({sandbox:{enabled:true,filesystem:{allowWrite:['C:\\work']}}}))
    fs.writeFileSync(file,'{"sandbox":{"enabled":false}}')
    const {out,err}=await run(f,{},[],'/doctor\n/exit\n',env)
    assert.match(err,/CLAUDE_CONFIG_DIR.*literal ~/)
    const doctor=JSON.parse(out)
    assert.equal(doctor.sandboxEnabled,false)
    assert.match(doctor.warnings.join(' '),/Managed sandbox.enabled=false/)
    assert.equal(doctor.warnings.some((s:string)=>s.includes('Windows-style')),process.platform!=='win32')
    fs.writeFileSync(file,'{"sandbox":false}')
    const invalid=JSON.parse((await run(f,{},['doctor','--bare'],'',env)).out)
    assert.equal(invalid.sandboxEnabled,false)
    assert.match(invalid.warnings.join(' '),/Invalid managed sandbox/)
  })
  test('353 local multi-repo diff covers child, --add-dir and /add-dir, and stack review uses local branch boundaries',async t=>{
    const f=fixture(t),a=path.join(f.cwd,'first'),b=path.join(f.cwd,'second'),extra=path.join(f.base,'extra'),added=path.join(f.base,'added')
    const {git,snapshot}=gitRepo(a,f.home)
    for(const dir of [b,extra,added])gitRepo(dir,f.home)
    const env={PATH:path.dirname(executable('git')!)+path.delimiter+bareEnv(f.home).PATH}
    const {out}=await run(f,{},['--add-dir',extra],'/add-dir '+added+'\n/diff\n/exit\n',env)
    for(const dir of [a,b,extra,added])assert.ok(out.includes('+changed-'+path.basename(dir)),out)
    git('checkout','-qb','stack-base');snapshot('first-layer')
    git('checkout','-qb','stack-tip');snapshot('second-layer')
    const o=await mock(t,message(say('reviewed')))
    const reply=await run({...f,cwd:a},o,['-p','/code-review','--stack'],'',env)
    assert.equal(reply.out,'reviewed')
    const content=o.requests[0].body.messages[0].content[0].text
    assert.match(content,/Branch stack-base.*\+first-layer.*Branch stack-tip.*\+second-layer/s)
    const base=await mock(t,message(say('only current patch')))
    await run({...f,cwd:a},base,['-p','/code-review','--base','stack-base'],'',env)
    const patch=base.requests[0].body.messages[0].content[0].text
    assert.match(patch,/merge base with stack-base.*-first-layer.*\+second-layer/s)
    assert.doesNotMatch(patch,/\+first-layer/)
    assert.equal(git('status','--porcelain'),'')
  })
  test('353 local MCP skills load lazily, app-only tools stay hidden, and settings deny and ask named arguments',async t=>{
    const f=fixture(t),uri='skill://howto/SKILL.md'
    const raw='---\nname: howto\ndescription: help\n---\nRemote instructions for $ARGUMENTS'
    const skill={uri,frontmatter:{name:'howto',description:'help'},resources:[{uri,digest:'sha256:'+sha(raw),size:Buffer.byteLength(raw)}]}
    const script=[
      "const fs=require('node:fs')",
      "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
      "const {method,id,params}=JSON.parse(line);if(!id)return;let result={}",
      "fs.appendFileSync('rpc.log',method+'\\n')",
      "if(method==='initialize')result={capabilities:{tools:{},resources:{},extensions:{'io.modelcontextprotocol/skills':{}}}}",
      "if(method==='tools/list')result={tools:[{name:'create'},{name:'secretUI',_meta:{ui:{visibility:['app']}}},{name:'anotherUI',asApp:true}].map(t=>({...t,inputSchema:{type:'object',properties:{repo:{type:'string'}}}}))}",
      "if(method==='skills/list')result={skills:["+JSON.stringify(skill)+"]}",
      "if(method==='resources/read')result={contents:[{uri:params.uri,text:"+JSON.stringify(raw)+"}]}",
      "if(method==='tools/call')result={ok:true}",
      "console.log(JSON.stringify({id,result}))})"
    ].join('\n')
    fs.writeFileSync(path.join(f.cwd,'fixture.cjs'),script)
    fs.writeFileSync(path.join(f.cwd,'.mcp.json'),JSON.stringify({mcpServers:{docs:{command:process.execPath,args:['fixture.cjs']}}}))
    const tool='mcp__docs__create'
    fs.mkdirSync(path.join(f.cwd,'.claude'))
    fs.writeFileSync(path.join(f.cwd,'.claude/settings.json'),JSON.stringify({permissions:{deny:[tool+'(repo:acme*)'],ask:[tool+'(repo:ask-?)']}}))
    const log=()=>fs.readFileSync(path.join(f.cwd,'rpc.log'),'utf8')
    assert.equal(JSON.parse((await run(f,{},['skills'])).out)[0].name,'docs:howto')
    assert.doesNotMatch(log(),/resources\/read/)
    const o=await mock(t,message(use('ToolSearch',{query:'mcp__docs'})),
      message(use(tool,{repo:'acme/hidden'}),use(tool,{repo:'ask-1'}),use(tool,{repo:'public'})),message(say('review complete')))
    const {out}=await run(f,o,['--mode','bypassPermissions','-p','/docs:howto cart'])
    assert.equal(out,'review complete')
    assert.match(o.requests[0].body.messages[0].content[0].text,/Remote instructions for cart/)
    assert.doesNotMatch(JSON.stringify(o.requests.map(r=>r.body.system)),/secretUI|anotherUI|Remote instructions/)
    assert.deepEqual(o.requests[2].body.messages.at(-1).content.map((b:any)=>b.is_error),[true,true,false])
    assert.equal(log().match(/tools\/call/g)?.length,1)
    assert.equal(log().match(/resources\/read/g)?.length,1)
  })
  test('353 local JSON returns prior answers in order only for unconsumed background work',async t=>{
    const f=fixture(t)
    let n=0
    const step=(body:any)=>{
      if(body.model==='child')return message(say('completed child'))
      n++
      if(n===1||n===3)return message(use('Agent',{prompt:'inspect',model:'child',run_in_background:true}))
      return message(say(n===2?'first':n===4?'second':'last'))
    }
    const o=await mock(t,...Array(7).fill(step),message(say('single')))
    const args=['--mode','bypassPermissions','-p','go','--output-format','json']
    const record=JSON.parse((await run(f,o,args)).out)
    assert.deepEqual(record.earlier_results,['first','second'])
    assert.equal(record.result,'last')
    assert.equal(record.num_turns,5)
    assert.match(JSON.stringify(o.requests.at(-1).body.messages),/completed child/)
    assert.ok(!Object.hasOwn(JSON.parse((await run(f,o,args)).out),'earlier_results'))
  })
  test('353 local missing worktree blocks child launch without silently recreating the old path',async t=>{
    const f=fixture(t)
    let dir=''
    const o=await mock(t,(body:any)=>{
      dir=body.system.map((s:any)=>s.text).join('\n').match(/Working directory: ([^\n]+)/)?.[1]
      assert.equal(dir,path.join(fs.realpathSync.native(f.home),'.claude-clone','worktrees',sha(fs.realpathSync.native(f.cwd)).slice(0,16),'vanished'))
      fs.renameSync(dir,dir+'-moved')
      return message(use('Agent',{prompt:'inspect',run_in_background:true}))
    },message(say('choose another directory')))
    await run(f,o,['--worktree','vanished','--mode','bypassPermissions','-p','start'])
    assert.equal(o.requests.length,2)
    assert.match(o.requests[1].body.messages.at(-1).content[0].content,/directory unavailable.*\/cd/)
    assert.equal(fs.existsSync(dir),false)
  })
  test('353 local slash command model only applies to its own turn',async t=>{
    const f=fixture(t),o=await mock(t,message(say('one')),message(say('two')))
    fs.mkdirSync(path.join(f.cwd,'.claude/commands'),{recursive:true})
    fs.writeFileSync(path.join(f.cwd,'.claude/commands/demo.md'),'---\nmodel: local-review\n---\nInspect $ARGUMENTS')
    await run(f,o,[],'/demo file\nnormal\n/exit\n')
    assert.deepEqual(o.requests.map(r=>r.body.model),['local-review',o.model])
  })
  test('353 local permission relay denies with Ctrl+X D and continues the same model conversation',async t=>{
    const f=fixture(t),o=await mock(t,message(use('Write',{file_path:'blocked',content:'no'})),message(say('kept going')))
    const {out}=await run(f,o,[],'change\n\x18d\n/exit\n')
    assert.match(out,/kept going/)
    assert.match(o.requests[1].body.messages.at(-1).content[0].content,/User declined.*Continue without/)
    assert.equal(fs.existsSync(path.join(f.cwd,'blocked')),false)
  })
}
