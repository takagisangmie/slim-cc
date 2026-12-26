import {spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {childEnv,positive,save,available,executable} from '../core/shared.ts'

export function limits(env:any=process.env){
  const timeout=Math.min(600000,positive(env.BASH_DEFAULT_TIMEOUT_MS,120000))
  return {timeout,max:Math.min(600000,Math.max(timeout,positive(env.BASH_MAX_TIMEOUT_MS,600000))),length:Math.min(150000,positive(env.BASH_MAX_OUTPUT_LENGTH,30000))}
}
const win=process.platform==='win32'
const system32=path.join(process.env.SystemRoot||'C:\\Windows','System32')
const systemPS=path.join(system32,'WindowsPowerShell','v1.0','powershell.exe')
export function resolveShell(tool:string,env=process.env){
  if(!win){
    if(tool==='Bash'){
      if(available('/bin/bash'))return {kind:'bash',file:'/bin/bash'}
      if(available('/bin/sh'))return {kind:'sh',file:'/bin/sh'}
      throw Error('No executable /bin/bash or /bin/sh')
    }
    const file=executable('pwsh',env)
    if(file)return {kind:'pwsh',file}
    throw Error('PowerShell unavailable. Use Bash or install pwsh.')
  }
  if(tool==='Bash'){
    const dirs=(env.PATH||env.Path||'').split(';').map(p=>p.replace(/^"|"$/g,'')).filter(p=>path.isAbsolute(p))
    const candidates=[
      env.CLAUDE_CODE_GIT_BASH_PATH,
      // System32\bash.exe is the WSL launcher, not a Git Bash installation.
      ...dirs.filter(p=>path.relative(system32,p)!=='').map(p=>path.join(p,'bash.exe')),
      ...dirs.filter(p=>/git[\\/](?:cmd|bin)$/i.test(p)).map(p=>path.resolve(p,'../bin/bash.exe')),
      ...[env.ProgramFiles,env['ProgramFiles(x86)'],env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'Programs')]
        .filter(Boolean).map(p=>path.join(p!,'Git','bin','bash.exe'))
    ]
    // Some Windows toolchains ship a BusyBox alias named bash.exe. Probe
    // compatibility before starting the user's command. Never replay it.
    const file=candidates.filter(available).find(p=>
      spawnSync(p,['--noprofile','--norc','-c','test -n "$BASH_VERSION"'],
        {env:childEnv(),windowsHide:true,stdio:'ignore',timeout:3000}).status===0)
    if(file)return {kind:'bash',file}
    throw Error('Git Bash unavailable. Use PowerShell with Windows syntax, or set CLAUDE_CODE_GIT_BASH_PATH to bash.exe.')
  }
  const pwsh=executable('pwsh',env)
  if(pwsh)return {kind:'pwsh',file:pwsh}
  if(available(systemPS))return {kind:'powershell',file:systemPS}
  const cmd=path.join(system32,'cmd.exe')
  if(available(cmd))return {kind:'cmd',file:cmd}
  throw Error('No PowerShell or Windows command interpreter is installed.')
}
export function killTree(child:any){
  if(!child.pid)return
  if(!win){
    // A detached shell can exit while a grandchild keeps its output pipe open.
    try{process.kill(-child.pid,'SIGKILL')}
    catch{if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL')}
    return
  }
  if(child.exitCode!==null||child.signalCode)return
  spawnSync(path.join(system32,'taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})
}
export function detectShells(env=process.env){
  const shells=new Map<string,ReturnType<typeof resolveShell>>()
  for(const name of ['Bash','PowerShell']){
    try{shells.set(name,resolveShell(name,env))}catch{/* Only advertise available interpreters. */}
  }
  return shells
}
export function shellTimeout(input:any,env=process.env){
  const limitsForShell=limits(env)
  if(input.run_in_background)return Math.min(7200000,positive(input.timeout,1800000))
  return Math.min(limitsForShell.max,positive(input.timeout,limitsForShell.timeout))
}
export class Jobs {
  ephemeral=new Set<string>()
  shells:ReturnType<typeof detectShells>
  constructor(shells=detectShells()){this.shells=shells}
  active=new Map<string,any>()
  completed=new Map<string,any>()
  run(name:string,input:any,s:any,signal?:AbortSignal){
    signal?.throwIfAborted()
    const resolved=this.shells.get(name)
    if(!resolved)throw Error(name==='Bash'?'Git Bash unavailable. Use PowerShell or set CLAUDE_CODE_GIT_BASH_PATH.':'PowerShell unavailable. Use Bash or install pwsh.')
    const {kind,file:interpreter}=resolved
    const id=randomUUID(),l=limits()
    // Console code pages can affect both Windows PowerShell and pwsh. Preserve
    // a failing native command's exit code without reviving a stale LASTEXITCODE
    // after a successful command. A trailing comment must not swallow the check.
    // Source system initialization only for an explicit module command.
    const init=!win&&kind==='bash'&&/^\s*(?:module|ml|spack)\s/.test(input.command)?
      ['/etc/profile.d/modules.sh','/etc/profile.d/lmod.sh','/etc/profile.d/spack.sh'].filter(p=>fs.existsSync(p)&&fs.statSync(p).uid===0)
        .map(p=>'source '+p+'\n').join(''):''
    const command=kind==='powershell'||kind==='pwsh'?
      (win?'[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false); ':'')+
      input.command+'\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }':init+input.command
    const args=kind==='bash'?['--noprofile','--norc','-c',command]:
      kind==='sh'?['-c',command]:
      kind==='cmd'?['/d','/s','/c',command]:['-NoLogo','-NoProfile','-NonInteractive','-Command',command]
    // Windows limits the escaped command line, including the executable path.
    const long=win&&kind!=='cmd'&&interpreter.length+command.length+(command.match(/["\\]/g)?.length||0)>29000
    const launch=long?(kind==='bash'?['--noprofile','--norc','-s']:
      ['-NoLogo','-NoProfile','-NonInteractive','-Command',
        '$src=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8).ReadToEnd(); & ([scriptblock]::Create($src))']):args
    const child=spawn(interpreter,launch,
      {cwd:s.cwd,env:childEnv(),windowsHide:true,detached:!win,stdio:[long?'pipe':'ignore','pipe','pipe']})
    if(long){child.stdin!.on('error',()=>{});child.stdin!.end(command+'\n','utf8')}
    const file=path.join(s.dir,'tool-results',id+'.txt')
    const marker='\n[... middle truncated; full output saved to file ...]\n'
    const usable=Math.max(0,l.length-marker.length),headLimit=Math.floor(usable/2),tailLimit=usable-headLimit
    let raw='',preview='',tail='',size=0,timedOut=false,spilled=false,problem:any,stopped=false,spillFailed=false
    const location=()=>spillFailed?{warning:'Output truncated. The complete log could not be saved.'}:spilled?{persistedOutputPath:file}:{}
    const formatPreview=()=>!spilled?raw:preview+(spillFailed?'\n[... truncated; log unavailable ...]\n':marker)+tail
    const progress=()=>({task_id:id,status:'running',output:formatPreview(),truncated:spilled,...location()})
    const done=new Promise<any>((resolve,reject)=>{
      const stop=()=>killTree(child)
      const timer=setTimeout(()=>{timedOut=true;stop()},shellTimeout(input))
      signal?.addEventListener('abort',stop,{once:true})
      for(const stream of [child.stdout,child.stderr]){
        stream.setEncoding('utf8')
        stream.on('data',(data:string)=>{
          data=data.replaceAll('\0','\\0')
          try{
            if(!spilled&&size+data.length>l.length){
              spilled=true
              if(input.run_in_background&&(!s.persistent||process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY==='1'))this.ephemeral.add(file)
              save(file,raw);raw=''
            }
            if(!spilled)raw+=data
            else if(!spillFailed)save(file,data,true)
          }catch{spillFailed=true}
          if(size<headLimit)preview+=data.slice(0,headLimit-size)
          if(tailLimit>0)tail=(tail+data).slice(-tailLimit)
          size+=data.length
        })
      }
      child.on('error',e=>{problem=e})
      child.on('close',code=>{
        clearTimeout(timer)
        signal?.removeEventListener('abort',stop)
        this.active.delete(id)
        let persistedOutputSize
        if(spilled&&!spillFailed)try{persistedOutputSize=fs.statSync(file).size}catch{spillFailed=true}
        const result={id,task_id:id,status:stopped?'stopped':timedOut?'timed_out':code===0?'completed':'failed',code,shell:kind,interpreter,timedOut,output:formatPreview(),truncated:spilled,
          ...(kind==='cmd'?{diagnostic:'PowerShell is unavailable. Using cmd.exe syntax.'}:{}),
          ...location(),...(spilled&&!spillFailed?{persistedOutputSize,hint:'Use Read with offset and limit to inspect the full output.'}:{})}
        if(input.run_in_background)this.completed.set(id,problem?{error:problem.message}:result)
        problem?reject(problem):resolve(result)
      })
    })
    this.active.set(id,{child,done,progress,stop:()=>{stopped=true;killTree(child)}})
    if(input.run_in_background){done.catch(()=>{});return {task_id:id,status:'running'}}
    return done
  }
  delegate(run:(signal:AbortSignal)=>Promise<any>){
    const id=randomUUID(),controller=new AbortController()
    const finish=(data:any)=>{
      const result={task_id:id,...data}
      this.active.delete(id)
      this.completed.set(id,result)
      return result
    }
    const done=Promise.resolve().then(()=>run(controller.signal)).then(
      value=>finish({...value,status:controller.signal.aborted?'stopped':'completed'}),
      e=>finish({status:controller.signal.aborted?'stopped':'failed',error:e.message}))
    this.active.set(id,{controller,done})
    return {task_id:id,status:'running'}
  }
  async output(id:string,block=true,timeout=30000){
    if(this.completed.has(id))return this.completed.get(id)
    const job=this.active.get(id)
    if(!job)throw Error('unknown background task')
    const pending=()=>job.progress?.()??{task_id:id,status:'running'}
    if(!block)return pending()
    let timer
    try{
      return await Promise.race([job.done,new Promise(resolve=>{
        timer=setTimeout(()=>resolve(pending()),Math.min(600000,Math.max(0,timeout)))
      })])
    }finally{clearTimeout(timer)}
  }
  async stop(id:string){
    const job=this.active.get(id)
    if(!job)throw Error('unknown background task')
    if(job.controller)job.controller.abort()
    else job.stop()
    return job.done
  }
  async close(){
    await Promise.allSettled([...this.active.keys()].map(id=>this.stop(id)))
    for(const file of this.ephemeral)try{fs.unlinkSync(file)}catch{}
    this.ephemeral.clear()
  }
}
