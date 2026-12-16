import {Session} from './session.ts'
import {createProvider} from '../providers/index.ts'
import {discoverAgents,discoverSkills,loadSkill} from './skills.ts'
import {noReplay} from '../providers/anthropic.ts'
import {Tools,validate} from '../tools/index.ts'
import {agents,worktree} from '../tools/tasks.ts'
import {Compactor,threshold,reserve} from './compaction.ts'
import {assemble,reminder} from './prompt-assembler.ts'
import {Hooks} from './hooks.ts'
import {permission,readOnly,modes} from './permissions.ts'
import {redact} from './guardrails.ts'
import {Telemetry} from './telemetry.ts'
import {canonical,labels,template,tokens,type Message} from './shared.ts'

export const requeueWindow=10000
const text=(text:string)=>({type:'text',text})
const prose=(msg:any)=>msg.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n')
export class Loop {
  o:any
  session:Session
  tools:Tools
  provider:ReturnType<typeof createProvider>
  hooks:Hooks
  telemetry:Telemetry
  diagnostics:any[]=[]
  billing:any
  turns=0
  started=false
  contexts:string[]=[]
  lastPool=''
  controller?:AbortController
  pending?:{prompt:string,at:number}
  constructor(opts:any={}){
    this.session=new Session(opts)
    const s=this.session
    this.o={mode:'default',maxTurns:50,maxBudgetUsd:Infinity,mail:new Map(),...opts,cwd:s.cwd,sessionId:s.id,
      roots:[s.cwd,...(opts.addDir||[]).map(canonical)]}
    if(!modes.includes(this.o.mode))throw Error('Invalid mode')
    this.billing=opts.billing||{cost:0,input:0,output:0}
    this.provider=createProvider({...opts,cwd:s.cwd})
    this.o.skills=discoverSkills(s.cwd)
    this.o.agentDefinitions=opts.agentDefinitions||discoverAgents(s.cwd,opts.agents)
    this.o.effort??=process.env.CLAUDE_EFFORT
    this.tools=new Tools(s,this.o)
    this.hooks=new Hooks(opts.hooks,s,this.o.effort)
    this.telemetry=new Telemetry(opts.telemetry)
  }
  emit(type:string,data:any={}){this.o.emit?.({type,session_id:this.session.id,...data})}
  async log(name:string,fields:any){await this.telemetry.log(name,fields).catch(()=>this.emit('telemetry_error'))}
  async hook(event:string,data:any={}){
    const r=await this.hooks.fire(event,data)
    this.contexts.push(...r.context)
    return r
  }
  async switchModel(model:string){
    if(!model||model===this.provider.model)return
    await this.hook('PreModelSwitch',{from:this.provider.model,to:model})
    await this.hook('ConfigChange',{field:'model',model})
    this.provider.model=model
  }
  async start(){
    if(this.started)return
    await this.tools.connect()
    this.o.deferredNames=this.tools.all.filter(t=>t.isDeferred).map(t=>t.name)
    await this.hook('SessionStart',{source:this.o.resume?'resume':'startup'})
    this.started=true
    this.emit('system',{subtype:'init',tools:this.tools.pool().map(t=>t.name),model:this.o.agentModel||this.provider.model})
  }
  check(){
    this.controller?.signal.throwIfAborted()
    if(this.billing.cost>=this.o.maxBudgetUsd)throw Error('max_budget_usd')
  }
  async request(body:any,ctx:any){
    this.check()
    await this.log('request',{system:body.system,raw:body})
    if(this.o.agentModel)ctx.model??=this.o.agentModel
    if(this.o.effort)body.output_config={effort:this.o.effort}
    const response=await this.provider.send(body,ctx)
    const u=response.usage||{},b=this.billing
    b.input+=u.input_tokens||0;b.output+=u.output_tokens||0
    b.cost+=u.cost_usd??response.cost_usd??((u.input_tokens||0)*(this.o.inputPerMillion??3)+(u.output_tokens||0)*(this.o.outputPerMillion??15))/1e6
    this.check()
    return response
  }
  async compact(c=new Compactor(),ctx:any={},manual=true){
    const s=this.session
    const messages=await c.run(s.messages,this.turns,async (history:Message[])=>{
      await this.hook('PreCompact',{trigger:manual?'manual':'auto'})
      return prose(await this.request({system:template('summary.md'),messages:history,max_tokens:4096},ctx))
    },manual)
    if(messages!==s.messages){
      s.reset(messages)
      await this.hook('PostCompact')
      this.emit('system',{subtype:'compact_boundary',tools:[...s.discoveredTools]})
    }
  }
  build(ctx:any){
    const started=performance.now(),d:any={}
    let prev=started
    function mark(k:string){const now=performance.now();d[k+'_ms']=now-prev;prev=now}
    const s=this.session,o=this.o
    const messages=structuredClone(s.messages)
    mark('records')
    const pool=this.tools.pool(),names=pool.map(t=>t.name),key=names.join(',')
    const make=(names:string[])=>assemble(s,o,names,[...this.tools.jobs.active.keys()])
    let prompt=make(this.lastPool?this.lastPool.split(','):names)
    if(this.lastPool&&key!==this.lastPool){
      const t=performance.now()
      prompt=make(names)
      d.system_prompt_rebuild=performance.now()-t
      this.emit('system',{subtype:'system_prompt_rebuild',tools:names})
    }
    this.lastPool=key
    mark('system')
    const headers={model:ctx.model||o.agentModel||this.provider.model,max_tokens:o.maxTokens||8192}
    mark('headers')
    if(prompt.first)messages[0].content.unshift(text(prompt.first))
    mark('cache_break_record')
    const inbox=o.mail.get(o.agentName||'main')||[]
    const notes=[prompt.last,...this.contexts.splice(0).map(reminder),...inbox.splice(0).map((v:any)=>reminder(JSON.stringify(v)))]
    for(const note of notes.filter(Boolean))messages.at(-1)!.content.push(text(note))
    mark('plans')
    ctx.signal=this.controller?.signal
    ctx.event=(event:any)=>this.emit('stream_event',{event})
    mark('retry_setup')
    const body={...headers,system:prompt.system,messages,tools:pool.map(({isDeferred,...t})=>t)}
    mark('sent_build')
    this.diagnostics.push(d)
    mark('record_attempt')
    mark('other')
    this.emit('request_build',d)
    return body
  }
  async delegate(i:any){
    const type=i.subagent_type||'general-purpose'
    const def=this.o.agentDefinitions.get(type)
    if((!agents.includes(type)&&!def)||(this.o.depth||0)>=3)throw Error('Invalid agent or depth limit')
    if(i.run_in_background||def?.background){
      return this.tools.jobs.delegate(signal=>this.runAgent(i,type,def,signal))
    }
    return this.runAgent(i,type,def,this.controller?.signal)
  }
  async runAgent(i:any,type:string,def:any={},signal?:AbortSignal){
    signal?.throwIfAborted()
    const o=this.o,isolated=def.isolation==='worktree'||i.isolation==='worktree'
    const keep=i.keep??o.keepWorktree??true
    const agentTools=def.tools?.filter((name:string)=>!o.agentTools||o.agentTools.includes(name))??o.agentTools
    const agentModel=def.model&&def.model!=='inherit'?def.model:o.agentModel
    let child:Loop|undefined,workspace:ReturnType<typeof worktree>|undefined
    await this.hook('SubagentStart',{agent_type:type})
    try{
      if(isolated){
        workspace=worktree(this.session.cwd,this.session.dir,{baseRef:o.worktree?.baseRef})
        await this.hook('WorktreeCreate',{worktree_path:workspace.path,backend:workspace.backend})
      }
      child=new Loop({...o,cwd:workspace?.path||this.session.cwd,depth:(o.depth||0)+1,agentName:i.name||type,addDir:isolated?[]:o.addDir,
        resume:undefined,continue:false,forkSession:false,readonly:o.readonly||['Explore','Plan'].includes(type),
        appendSystemPrompt:[o.appendSystemPrompt,labels.delegate,def.prompt].filter(Boolean).join('\n'),
        agentModel,agentTools,effort:def.effort??o.effort,autoCompactWindow:def.autoCompactWindow??o.autoCompactWindow,
        provider:this.provider,billing:this.billing})
      if(type==='fork')child.session.reset(structuredClone(this.session.messages))
      const result=await child.turn(i.prompt,signal)
      return {result,agent:child.o.agentName,worktree:workspace?.path,isolationBackend:workspace?.backend,kept:workspace?keep:undefined}
    }finally{
      try{await child?.close()}
      finally{
        try{
          if(workspace&&!keep){
            await this.hook('WorktreeRemove',{worktree_path:workspace.path,backend:workspace.backend})
            workspace.remove()
          }
        }finally{await this.hook('SubagentStop',{agent_type:type})}
      }
    }
  }
  async tool(b:any){
    const name=b.name,schema=this.tools.pool().find(t=>t.name===name)
    let input=b.input
    const data=()=>({tool_name:name,tool_input:input,tool_use_id:b.id})
    const finish=(content:string,error=false)=>{
      const result={type:'tool_result',tool_use_id:b.id,content:redact(content),is_error:error}
      this.emit('tool_result',{name,result})
      return result
    }
    try{
      this.check()
      if(!schema)throw Error('Unknown or deferred tool. Use ToolSearch first.')
      validate(schema,input)
      const pre=await this.hook('PreToolUse',data())
      input=pre.input??input
      validate(schema,input)
      const decide=()=>permission(name,input,this.o)
      let p=decide()
      if(p.action==='deny')throw Error('Denied: '+p.reason)
      if(p.action==='ask'||pre.decision==='ask'){
        const q=await this.hook('PermissionRequest',{...data(),reason:p.reason})
        if(q.input){
          input=q.input;validate(schema,input);p=decide()
          if(p.action==='deny')throw Error('Denied: '+p.reason)
        }
        const approved=q.decision==='allow'||await this.o.approve?.(name,input,p.reason)
        if(!approved)throw Error('Denied: '+p.reason)
      }
      this.check()
      this.emit('tool_use',{name,input,id:b.id})
      const output=await this.tools.run(name,input,{signal:this.controller?.signal,delegate:(i:any)=>this.delegate(i)})
      await this.hook('PostToolUse',{...data(),tool_response:output})
      await this.log('tool',{tool:name,details:input,content:output})
      return finish(JSON.stringify(output),output?.code!=null&&output.code!==0||!!output?.timedOut)
    }catch(e:any){
      if(noReplay(e)||e.message==='max_budget_usd'||e.name==='AbortError')throw e
      return finish(e.message,true)
    }
  }
  async batch(calls:any[]){
    const results=[]
    for(let j=0;j<calls.length;){
      if(!readOnly.has(calls[j].name)){results.push(await this.tool(calls[j++]));continue}
      const start=j++
      while(j<calls.length&&readOnly.has(calls[j].name))j++
      results.push(...await Promise.all(calls.slice(start,j).map(b=>this.tool(b))))
    }
    await this.hook('PostToolBatch',{tools:calls,results})
    return results
  }
  interrupt(){this.controller?.abort()}
  requeue(now=Date.now()){
    const p=this.pending
    this.pending=undefined
    if(p&&now-p.at<=requeueWindow)return p.prompt
  }
  async turn(prompt:string,signal?:AbortSignal){
    if(signal?.aborted)signal.throwIfAborted()
    await this.start()
    signal?.throwIfAborted()
    const s=this.session,o=this.o,c=new Compactor(),ctx:any={}
    const slash=prompt.match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
    if(slash&&(!o.agentTools||o.agentTools.includes('Skill'))&&o.skills.has(slash[1]))prompt=loadSkill(o.skills,slash[1],slash[2])
    const controller=this.controller=new AbortController()
    const abort=()=>controller.abort()
    signal?.addEventListener('abort',abort,{once:true})
    let fresh=true
    try{
      await this.hook('UserPromptSubmit',{prompt})
      await this.log('prompt',{user:prompt})
      s.append({role:'user',content:[text(prompt)]})
      const W=o.effectiveWindow??((o.contextWindow||200000)-reserve(o.maxTokens||8192))
      for(let step=0;step<o.maxTurns;step++){
        this.turns++
        this.check()
        ctx.signal=controller.signal
        if(tokens(s.messages)>=Math.min(threshold(W,o.compactAtMost),o.autoCompactWindow??Infinity))await this.compact(c,ctx,false)
        const msg=await this.request(this.build(ctx),ctx)
        this.emit('assistant',{message:msg})
        const assistant:Message={role:'assistant',content:msg.content}
        const calls=msg.content.filter((b:any)=>b.type==='tool_use')
        await this.log('response',{assistant:prose(msg)})
        if(!calls.length){
          s.append(assistant)
          await this.hook('Stop',{last_assistant_message:prose(msg)})
          if(o.autoMemory)s.remember(redact(prose(msg).split('\n')[0].slice(0,200)))
          return prose(msg)
        }
        fresh=false
        const results=await this.batch(calls)
        s.append(assistant,{role:'user',content:results})
      }
      throw Error('max_turns')
    }catch(e){
      if(controller.signal.aborted&&fresh){
        this.pending={prompt,at:Date.now()}
        if(s.messages.at(-1)?.content[0]?.text===prompt)s.reset(s.messages.slice(0,-1))
      }
      throw e
    }finally{signal?.removeEventListener('abort',abort);this.controller=undefined}
  }
  async close(){await this.tools.close()}
}
