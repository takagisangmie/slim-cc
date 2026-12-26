import {spawn} from 'node:child_process'
import {safeJSON} from './guardrails.ts'
import {childEnv} from './shared.ts'
import {killTree} from '../tools/shell.ts'

async function invoke(h:any,data:any){
  if(typeof h==='function')return await h(data)
  if(h.type==='http'){
    try{
      const response=await fetch(h.url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
        body:safeJSON(data),signal:AbortSignal.timeout(Math.max(1,Math.floor((h.timeout||5)*1000)))})
      if(!response.ok){await response.body?.cancel();return {}}
      return await response.json()
    }catch{return {}}
  }
  return new Promise<any>((resolve,reject)=>{
    const proc=spawn(h.command,{cwd:data.cwd,shell:true,windowsHide:true,detached:process.platform!=='win32',env:{...childEnv(),CLAUDE_EFFORT:data.effort||''}})
    const timer=setTimeout(()=>killTree(proc),(h.timeout||60)*1000)
    timer.unref?.()
    let output='',error=''
    proc.stdout.setEncoding('utf8').on('data',b=>output+=b)
    proc.stderr.setEncoding('utf8').on('data',b=>error+=b)
    proc.once('error',reject)
    proc.once('close',code=>{
      clearTimeout(timer)
      if(code===2)return resolve({decision:'block',reason:error||output||'Hook veto'})
      if(code!==0)return reject(Error('Hook failed '+code))
      try{resolve(JSON.parse(output))}catch{resolve({additionalContext:output.trim()})}
    })
    proc.stdin.on('error',()=>{})
    proc.stdin.end(safeJSON(data)+'\n')
  })
}
export class Hooks {
  mcpTool?:(server:string,name:string,input:any)=>Promise<any>
  prompt?:(prompt:string,model?:string)=>Promise<any>
  async run(h:any,data:any){
    if(h.type==='prompt'){
      const input=safeJSON(data)
      const prompt=String(h.prompt||'')
      return await this.prompt!(prompt.includes('$ARGUMENTS')?prompt.replaceAll('$ARGUMENTS',()=>input):prompt+'\n'+input,h.model)
    }
    if(h.type!=='mcp_tool')return invoke(h,data)
    // Only hooks opt into a second attempt. Ordinary tool calls may have side effects.
    for(let attempt=0;attempt<2;attempt++){
      try{
        const input=JSON.parse(safeJSON(h.input??data))
        const result=await this.mcpTool!(h.server||h.serverName,h.tool||h.toolName,input)
        const output=result.structuredContent??JSON.parse(result.content?.find((c:any)=>c.type==='text')?.text||'null')
        if(!output||typeof output!=='object'||Array.isArray(output))throw Error('Missing MCP hook verdict')
        return output
      }catch(e:any){
        if(!attempt&&/disconnected|fetch failed|timed? ?out|expired|invalid session|ECONN|MCP HTTP (?:404|410|5\d\d)/i.test(e.message))continue
        if(h.onFailure==='block')return {decision:'block',reason:'MCP hook unavailable'}
        console.warn('MCP hook unavailable. Continuing without its verdict.')
        return {}
      }
    }
  }
  config:any
  session:any
  effort:string
  constructor(config:any,session:any,effort=''){this.config=config||{};this.session=session;this.effort=effort}
  async fire(event:string,data:any={}){
    const result:any={context:[]}
    for(const group of this.config[event]||[]){
      const matches=(matcher:string)=>!matcher||matcher==='*'||new RegExp(matcher).test(data.tool_name||data.agent_type||data.source||data.trigger||'')
      if(!matches(group.matcher))continue
      for(const hook of group.hooks||[group]){
        if(hook!==group&&!matches(hook.matcher))continue
        const raw=await this.run(hook,{cwd:this.session.cwd,session_id:this.session.id,hook_event_name:event,effort:this.effort,...data,...(result.input?{tool_input:result.input}:{})})
        const r={...raw,...raw?.hookSpecificOutput}
        if(r.exitCode===2)throw Error(event+' blocked: '+(r.stderr||r.reason||'Hook veto'))
        const decision=r.permissionDecision||r.decision?.behavior||r.decision
        if(r.ok===false||r.continue===false||['deny','block'].includes(decision))throw Error(event+' blocked: '+(r.reason||r.permissionDecisionReason||'veto'))
        if(r.updatedInput||r.decision?.updatedInput)result.input=r.updatedInput||r.decision.updatedInput
        if(decision&&result.decision!=='ask'){
          result.decision=decision
          result.reason=r.permissionDecisionReason||r.reason
        }
        if(r.additionalContext)result.context.push(r.additionalContext)
      }
    }
    return result
  }
}
