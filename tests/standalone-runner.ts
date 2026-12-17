import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'

const win=process.platform==='win32'
export const barePath=win?'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0':'/__slim_cc_empty_path__'
export function bareEnv(cwd:string,env:NodeJS.ProcessEnv={}){
  // An allowlist prevents accidental inheritance of Path, NODE_OPTIONS, Git
  // helpers, user PowerShell modules, optional command overrides or tokens.
  return {
    PATH:barePath,...(win?{SystemRoot:'C:\\Windows',windir:'C:\\Windows',
    ComSpec:'C:\\Windows\\System32\\cmd.exe',PATHEXT:'.COM;.EXE;.BAT;.CMD'}:{TMPDIR:cwd}),
    TEMP:cwd,TMP:cwd,USERPROFILE:cwd,HOME:cwd,
    CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP:env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP,
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS:env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
    ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,
    ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,
    ANTHROPIC_MODEL:env.ANTHROPIC_MODEL,
    CLAUDE_PROVIDER:env.CLAUDE_PROVIDER,OPENAI_BASE_URL:env.OPENAI_BASE_URL,
    OPENAI_API_KEY:env.OPENAI_API_KEY,OPENAI_MODEL:env.OPENAI_MODEL
  }
}
export async function runBinary(bin:string,cwd:string,env:NodeJS.ProcessEnv,prompt:string,
    settings:any,allow:(request:any)=>boolean,record:(event:any)=>void){
  const args=['-p','--input-format','stream-json','--output-format','stream-json',
    '--no-session-persistence','--settings',JSON.stringify(settings)]
  const proc=spawn(path.resolve(bin),args,{cwd,env:bareEnv(cwd,env),windowsHide:true,timeout:300000})
  const closed=once(proc,'close')
  // Ignore the executable's diagnostic stream here. Live reports intentionally
  // contain no raw API messages, prompts or command line output.
  proc.stderr.resume()
  proc.stdin.on('error',()=>{})
  const send=(frame:any)=>proc.stdin.write(JSON.stringify(frame)+'\n')
  send({type:'user',message:{role:'user',content:prompt}})
  let result:any
  try{
    for await(const line of createInterface({input:proc.stdout,crlfDelay:Infinity})){
      const e=JSON.parse(line)
      if(e.type==='control_request'){
        const approved=e.request?.subtype==='can_use_tool'&&allow(e.request)
        send({type:'control_response',response:{request_id:e.request_id,subtype:'success',
          response:{behavior:approved?'allow':'deny'}}})
      }else if(e.type==='result'){
        result=e
        proc.stdin.end()
      }else record(e)
    }
    const [code]=await closed
    if(code!==0||!result||result.is_error)throw Error('standalone request failed')
    return result
  }finally{
    if(proc.exitCode===null&&!proc.signalCode)proc.kill()
    await closed.catch(()=>{})
  }
}
