import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import {createServer} from 'node:http'
import path from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {stripVTControlCharacters} from 'node:util'
import {childEnv,executable} from '../src/core/shared.ts'
import {frames,message,say,use} from './mock-llm.ts'

const plain=(s:string)=>stripVTControlCharacters(s).replace(/[\r\n]/g,'')
const root=path.resolve(import.meta.dirname,'..')
const bridge=path.join(root,'tests','conpty.py')
const python=()=>executable('python')||executable('python3')||'python.exe'

// The shell, SEA and its children all run inside the pseudoconsole. Its pipe
// transports UTF-8 VT data, while the attached console itself stays on CP936.
export async function interactiveAudit(t:any,bin:string,shell:'cmd'|'pwsh',configured=true){
  const base=fs.mkdtempSync(path.join(root,'.scratch','conpty-'))
  const home=path.join(base,'home'),cwd=path.join(base,'中文项目')
  for(const dir of [home,cwd])fs.mkdirSync(dir)
  const env:any={...childEnv(),HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
    TEMP:home,TMP:home,TMPDIR:home,POWERSHELL_TELEMETRY_OPTOUT:'1',POWERSHELL_UPDATECHECK:'Off',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(home,'empty'),PYTHONDONTWRITEBYTECODE:'1'}
  if(shell==='cmd'){
    env.TERM='dumb'
    // Exercise the stock Windows PowerShell 5.1 fallback even on a pwsh developer host.
    for(const k of Object.keys(env))if(k.toLowerCase()==='path')delete env[k]
    const system=path.join(process.env.SystemRoot!,'System32')
    env.PATH=[system,path.join(system,'WindowsPowerShell','v1.0'),path.dirname(executable('git')!)].join(';')
  }else delete env.TERM
  const git=(...args:string[])=>execFileSync('git',args,{cwd,env,windowsHide:true,encoding:'utf8'}).trim()
  git('init','-q')
  const file=path.join(cwd,'中文.txt')
  fs.writeFileSync(file,'旧值\r\n')
  const before=git('status','--porcelain')
  const requests:any[]=[],results:any[]=[]
  let streamClosed=false
  const server=createServer(async(req,res)=>{
    let body=''
    req.setEncoding('utf8')
    for await(const chunk of req)body+=chunk
    const b=JSON.parse(body)
    requests.push(b)
    const last=b.messages.at(-1).content[0]
    const prompt=last.text
    let reply=message(say('Hello 你好世界，完成！'))
    if(b.max_tokens===4096)reply=message(say('摘要完成'))
    else if(last.type==='tool_result'){
      results.push(last)
      reply=message(say(last.is_error?'已拒绝，继续':'工具已完成'))
    }else if(prompt==='read')reply=message(use('Read',{file_path:'中文.txt'}))
    else if(prompt==='edit')reply=message(use('Edit',{file_path:'中文.txt',old_string:'旧值',new_string:'新值'}))
    else if(prompt==='deny'||prompt==='plan')reply=message(use('Write',{file_path:'blocked.txt',content:'no'}))
    else if(prompt==='shell')reply=message(use('PowerShell',{command:"Write-Output '中文工具正常'"}))
    else if(prompt==='bash')reply=message(use('Bash',{command:"printf '中文 Bash 正常'"}))
    else if(prompt==='interrupt')reply=message(say('正在输出 你好世界'))
    res.writeHead(200,{'content-type':'text/event-stream'})
    for(const event of frames(reply)){
      const payload=Buffer.from('data: '+JSON.stringify(event)+'\r\n\r\n')
      const i=payload.findIndex(v=>v>127)
      if(i>=0)res.write(payload.subarray(0,i+1))
      res.write(i>=0?payload.subarray(i+1):payload)
      if(prompt==='interrupt'&&event.type==='content_block_delta'){
        res.on('close',()=>{streamClosed=true})
        return
      }
    }
    res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  if(configured)Object.assign(env,{ANTHROPIC_MODEL:'audit',ANTHROPIC_API_KEY:'private-tty-fixture',
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+(server.address() as any).port})
  const p=spawn(python(),['-B',bridge,shell,bin],{cwd,env,windowsHide:true})
  const closed=once(p,'close')
  t.after(async()=>{
    server.closeAllConnections();server.close()
    if(p.exitCode===null&&p.signalCode===null)p.kill()
    await closed.catch(()=>{})
    fs.rmSync(base,{recursive:true,force:true,maxRetries:5})
  })
  let out='',err=''
  p.stdin.on('error',()=>{})
  p.stdout.setEncoding('utf8').on('data',v=>out+=v)
  p.stderr.on('data',v=>err+=v)
  const send=(keys:string)=>{const at=out.length;p.stdin.write(keys);return at}
  async function wait(at:number,value:string,follow=''){
    const until=Date.now()+30000
    while(Date.now()<until){
      const view=plain(out.slice(at))
      const match=view.indexOf(value)
      if(match>=0&&view.includes(follow,match+value.length))return view
      if(p.exitCode!==null)break
      await pause(15)
    }
    throw Error(shell+' missing '+JSON.stringify(value)+' in '+JSON.stringify(plain(out.slice(at)).slice(-650))+' '+err)
  }
  let label='[default | audit] >'
  async function step(keys:string,expected:string,answer?:string){
    let at=send(keys+'\r')
    if(answer){
      await wait(at,'[n] deny')
      at=send(answer+'\r')
    }
    await wait(at,expected,expected===label?'':label)
  }
  await wait(0,configured?label:'[default | claude-sonnet-5-6] >')
  assert.match(plain(out),/MODE 936 936 \d+ \d+ cursor 1/)
  assert.doesNotMatch(plain(out),/OAuth|sign in|Exception|Traceback/i)
  if(!configured){
    assert.match(plain(out),/No API key configured.*ANTHROPIC_API_KEY.*\/login/)
    send('/exit\r')
  }else{
    const answer='Hello 你好世界，完成！'
    await step('hello 你好世代\x08界',answer)
    assert.equal(requests.at(-1).messages.at(-1).content[0].text,'hello 你好世界')
    await step('你好甲世界\x1b[D\x1b[D\x1b[D\x1b[3~',answer)
    assert.equal(requests.at(-1).messages.at(-1).content[0].text,'你好世界')
    for(const sep of ['\r','\r\n','\n']){
      const count=requests.length
      const at=send('\x1b[200~第一行'+sep+'line two'+sep+'末行\x1b[201~')
      await wait(at,'末行')
      await pause(100)
      assert.equal(requests.length,count,'paste submitted before Enter')
      await step('',answer)
      assert.equal(requests.length,count+1)
      assert.equal(requests.at(-1).messages.at(-1).content[0].text,'第一行\nline two\n末行')
    }
    await step('\x1b[A',answer)
    assert.equal(requests.at(-1).messages.at(-1).content[0].text,'第一行\nline two\n末行')
    await step('draft\x1b[A\x1b[B',answer)
    assert.equal(requests.at(-1).messages.at(-1).content[0].text,'draft')
    await step('/statu\t','"session"')
    await step('/help','/permissions')
    await step('/status','"turns"')
    await step('/mode','default')
    await step('/model','audit')
    label='[default | switched] >'
    await step('/model switched',label)
    await step('/effort','"effort":"auto"')
    await wait(send('\x18='),'Effort high',label)
    await wait(send('\x18-'),'Effort medium',label)
    await step('/effort high','"effort":"high"')
    await step('read','工具已完成')
    assert.match(results.at(-1).content,/旧值/)
    assert.equal(requests.at(-1).model,'switched')
    assert.equal(requests.at(-1).output_config.effort,'high')
    await step('edit','工具已完成','y')
    assert.equal(fs.readFileSync(file,'utf8'),'新值\r\n')
    await step('/diff','+新值')
    await step('deny','已拒绝，继续','n 不允许')
    assert.match(results.at(-1).content,/不允许/)
    await wait(send('deny\r'),'[n] deny')
    await wait(send('\x18d'),'已拒绝，继续',label)
    assert.match(results.at(-1).content,/User declined/)
    await wait(send('deny\r'),'[n] deny')
    await wait(send('\x03'),'Interrupted',label)
    assert.ok(!fs.existsSync(path.join(cwd,'blocked.txt')))
    label='[plan | switched] >'
    await step('/permissions plan',label)
    await step('plan','已拒绝，继续')
    assert.match(results.at(-1).content,/read-only/)
    assert.ok(!fs.existsSync(path.join(cwd,'blocked.txt')))
    label='[default | switched] >'
    await step('/permissions default',label)
    await step('shell','工具已完成','y')
    const shellResult=JSON.parse(results.at(-1).content)
    assert.equal(shellResult.output.trim(),'中文工具正常')
    assert.equal(shellResult.shell,shell==='cmd'?'powershell':'pwsh')
    const bash=requests.at(-1).tools.some((x:any)=>x.name==='Bash')
    if(bash){
      await step('bash','工具已完成','y')
      assert.equal(JSON.parse(results.at(-1).content).output,'中文 Bash 正常')
    }
    await step('/compact','Compacted')
    await step('/cost','cache_hit_rate')
    await step('/doctor','apiKeyConfigured')
    const sleeping=send('!Start-Sleep -Seconds 90\r')
    await wait(sleeping,'● PowerShell(Start-Sleep -Seconds 90)')
    await pause(400)
    await wait(send('\x03'),'Interrupted',label)
    const n=requests.length
    const at=send('interrupt\r')
    await wait(at,'正在')
    const stop=send('\x03')
    await wait(stop,'Interrupted')
    await wait(stop,label)
    await step('after interrupt',answer)
    assert.ok(streamClosed)
    assert.equal(requests.length,n+2)
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages),/正在输出/)
    assert.ok(requests.every(r=>r.stream===true))
    assert.match(plain(out),/● Read\(中文\.txt\)/)
    assert.match(plain(out),/● Edit\(中文\.txt\) \+1\/-1/)
    if(shell==='pwsh'){
      await wait(send('\x03'),'Press Ctrl+C again')
      send('\x03')
    }else send('/exit\r')
    t.diagnostic(shell+' CP936, '+shellResult.shell+', Bash='+bash+', '+requests.length+' local SSE requests, interrupted stream closed')
  }
  await wait(0,'CLI-RETURN=0')
  p.stdin.end()
  assert.equal((await closed)[0],0,err)
  if(!configured)assert.equal(requests.length,0)
  assert.match(err,/job: total=\d+ active=0/)
  const modes=[...plain(out).matchAll(/MODE 936 936 (\d+) (\d+) cursor 1/g)].map(m=>m[0])
  assert.equal(modes.length,2,plain(out).slice(-400))
  assert.equal(modes[0],modes[1])
  assert.ok(out.includes('\x1b[?2004h')&&out.includes('\x1b[?2004l'))
  assert.doesNotMatch(plain(out),/private-tty-fixture|�|浣犲ソ|涓栫晫|â€|\x1b|\[\?2004[lh]/)
  assert.equal(git('status','--porcelain'),before)
  assert.ok(!fs.existsSync(path.join(cwd,'.clone')))
  t.diagnostic(shell+' '+modes[1]+' restored, '+err.trim())
}
