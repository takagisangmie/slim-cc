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
  async function run(f:any,o:any,args:string[],input='',extra:any={}){
    const [bin,...prefix]=executableArgs()
    const p=spawn(bin,[...prefix,...args],{cwd:f.cwd,windowsHide:true,timeout:45000,env:{...bareEnv(f.home),
      ANTHROPIC_BASE_URL:o.baseURL,ANTHROPIC_API_KEY:o.apiKey,ANTHROPIC_MODEL:o.model,...extra}})
    let out='',err=''
    p.stdout.on('data',b=>out+=b)
    p.stderr.on('data',b=>err+=b)
    const closed=once(p,'close')
    p.stdin.end(input)
    assert.equal((await closed)[0],0,err+out)
    return {out:out.trim(),err}
  }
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
