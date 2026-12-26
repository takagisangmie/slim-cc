import {template,type Schema} from '../core/shared.ts'
import {MCP} from '../core/mcp.ts'
import {fileTool,notebookEdit,search} from './files.ts'
import {webFetch} from './web.ts'
import {Jobs} from './shell.ts'
import {TaskGraph,TeamStore} from './tasks.ts'
import {Scheduler} from './cron.ts'
import {LSPManager} from './lsp.ts'

const types:Record<string,string>={s:'string',n:'integer',a:'array',b:'boolean',o:'object'}
const deferredRe=/^(Task|WebFetch|TodoWrite|SendMessage|NotebookEdit|EnterWorktree|ExitWorktree|ListMcpResourcesTool|ReadMcpResourceTool|TeamCreate|TeamDelete|ListAgents|CronCreate|CronDelete|CronList|ScheduleWakeup|LSP)/
export const schemas:Schema[]=template('tools.txt').split(/\r?\n/).map(line=>{
  const [name,description,spec]=line.split('|')
  const required=[],properties:any={}
  for(const field of spec.split(' ').filter(Boolean)){
    const [key,t='s']=field.replace('!','').split(':')
    if(field.endsWith('!'))required.push(key)
    properties[key]={type:types[t],...(t==='a'?{items:{}}:{})}
  }
  return {name,description,input_schema:{type:'object',properties,required,additionalProperties:false},
    isDeferred:name==='LSP'?process.env.ENABLE_LSP_TOOL!=='1':deferredRe.test(name)}
})
export function validate(schema:Schema,i:any){
  if(!i||typeof i!=='object'||Array.isArray(i))throw Error('Expected object input')
  const spec=schema.input_schema
  for(const k of spec.required||[])if(!Object.hasOwn(i,k))throw Error('Missing '+k)
  for(const [k,v] of Object.entries(i)){
    const field=spec.properties?.[k]
    if(!field&&spec.additionalProperties===false)throw Error('Unknown field '+k)
    const t=field?.type
    if(!t||typeof t!=='string')continue
    if(!(t==='integer'?Number.isSafeInteger(v):t==='array'?Array.isArray(v):t==='object'?(v!==null&&typeof v==='object'&&!Array.isArray(v)):typeof v===t))throw Error('Invalid '+k)
    if(field.enum&&!field.enum.includes(v))throw Error('Invalid '+k)
  }
}
export class Tools {
  all=[...schemas]
  clients=new Map<string,MCP>()
  jobs:Jobs
  graph=new TaskGraph()
  teams:TeamStore
  scheduler:Scheduler
  lsp:LSPManager
  s:any
  o:any
  onMCP?:(event:any)=>void
  constructor(session:any,opts:any,onMCP?:(event:any)=>void,onCron?:(job:any)=>void){
    this.onMCP=onMCP
    this.s=session;this.o=opts
    this.jobs=new Jobs(opts.shells)
    this.teams=new TeamStore(session.root)
    this.scheduler=new Scheduler(session.cwd,onCron)
    this.lsp=new LSPManager(session.cwd,opts.lspServers||{})
    this.all=this.all.filter(t=>!['Bash','PowerShell'].includes(t.name)||this.jobs.shells.has(t.name))
    if(opts.restricted&&!opts.builtInTools)this.all=this.all.filter(t=>!['Bash','PowerShell','WebFetch'].includes(t.name))
    if(opts.builtInTools)this.all=this.all.filter(t=>opts.builtInTools.includes(t.name))
    if(opts.agentTools)this.all=this.all.filter(t=>opts.agentTools.includes(t.name))
  }
  syncSkills(){
    if(!this.o.skills||this.o.disableSlashCommands)return
    for(const [name,skill] of this.o.skills)if(skill.server)this.o.skills.delete(name)
    for(const client of this.clients.values())for(const [name,skill] of client.skills){
      if(!this.o.skills.has(name))this.o.skills.set(name,skill)
    }
  }
  async client(name:string){
    if(!Object.hasOwn(this.o.mcpServers||{},name))throw Error('Unknown MCP server '+name)
    let client=this.clients.get(name)
    if(!client){
      const server=this.o.mcpServers[name]
      client=new MCP({...server,disableDirectMcpSkills:server.disableDirectMcpSkills||this.o.disableDirectMcpSkills||this.o.disableSlashCommands},this.s.cwd,this.onMCP)
      let previous:Schema[]=[]
      client.onTools=tools=>{
        this.syncSkills()
        this.all=this.all.filter(t=>!previous.includes(t))
        previous=tools
        this.all.push(...tools.filter(t=>!this.o.agentTools||this.o.agentTools.includes(t.name)))
      }
      this.clients.set(name,client)
    }
    await client.list(name)
    return client
  }
  async connect(){
    for(const name of Object.keys(this.o.mcpServers||{})){
      if(this.o.agentTools&&!this.o.agentTools.includes('Skill')&&!this.o.agentTools.some((tool:string)=>tool.startsWith('mcp__'+name+'__')))continue
      try{await this.client(name)}
      catch(e:any){this.clients.get(name)?.warn(e.message)}
    }
  }
  pool(){
    const pool=this.all.filter(t=>!t.isDeferred||this.o.agentTools||this.s.discoveredTools.has(t.name))
    // Nested agents can cancel their own delegates even without ToolSearch.
    if(this.o.depth&&[...this.jobs.active.values()].some(job=>job.controller)&&!pool.some(t=>t.name==='TaskStop')){
      pool.push(schemas.find(t=>t.name==='TaskStop')!)
    }
    // Team members can always message team-lead / teammates without calling ToolSearch first.
    if(this.o.isTeammate&&!pool.some(t=>t.name==='SendMessage')){
      const sm=this.all.find(t=>t.name==='SendMessage')
      if(sm)pool.push(sm)
    }
    return pool
  }
  discover(i:any){
    const q=i.query.toLowerCase()
    const list=this.all.filter(t=>q.startsWith('select:')?q.slice(7).split(',').map(x=>x.trim()).includes(t.name.toLowerCase()):
      q.split(/\s+/).every(w=>(t.name+' '+t.description).toLowerCase().includes(w))).slice(0,i.max_results??5)
    for(const t of list)this.s.discoveredTools.add(t.name)
    return list
  }
  async run(name:string,i:any,ctx:any){
    const s=this.s,o=this.o
    switch(name){
      case 'Read':case 'Edit':case 'Write':return fileTool(s,name,i)
      case 'NotebookEdit':return notebookEdit(s,i)
      case 'Glob':case 'Grep':return search(s.cwd,name,i,{canRead:ctx.canRead,signal:ctx.searchSignal})
      case 'Bash':case 'PowerShell':
        if(o.sandbox?.enabled){
          if(name!=='PowerShell'||typeof o.mxcRunner!=='function')throw Error('Sandbox runner unavailable')
          return o.mxcRunner(i,s.cwd)
        }
        return this.jobs.run(name,i,s,ctx.signal)
      case 'ToolSearch':
        for(const [server,client] of this.clients){
          if(!client.connected)try{await this.client(server)}catch(e:any){client.warn(e.message)}
        }
        return this.discover(i)
      case 'EnterPlanMode': if(o.mode!=='plan'){o.previousMode=o.mode;o.mode='plan'}return {mode:o.mode}
      case 'ExitPlanMode':
        if(o.mode!=='plan'||o.readonly)throw Error('Cannot exit plan mode')
        o.mode=o.previousMode||'default'
        return {mode:o.mode,allowedPrompts:i.allowedPrompts||[]}
      case 'EnterWorktree':return ctx.enterWorktree(i)
      case 'ExitWorktree':return ctx.exitWorktree(i)
      case 'AskUserQuestion':
        if(!o.ask)throw Error('No interactive user')
        return {answer:await o.ask(i.question||JSON.stringify(i.questions))}
      case 'Skill':return {skill:i.skill,content:await ctx.skill(i)}
      case 'TaskOutput':return this.jobs.output(i.task_id,i.block,i.timeout)
      case 'TaskStop':return ctx.stopTask(i)
      case 'TaskGet':if(this.jobs.completed.has(i.taskId))return this.jobs.completed.get(i.taskId)
        if(this.jobs.active.has(i.taskId))return {status:'running'}
        break
      case 'WebFetch':return webFetch(i,o,ctx.signal)
      case 'Agent':return ctx.delegate(i)
      case 'TeamCreate':return this.teams.create(i)
      case 'TeamDelete':return ctx.deleteTeam(i)
      case 'ListAgents':return ctx.listAgents(i)
      case 'SendMessage':return ctx.sendMessage(i)
      case 'CronCreate':return this.scheduler.create(i)
      case 'CronDelete':return this.scheduler.delete(i.id)
      case 'CronList':return {jobs:this.scheduler.list()}
      case 'ScheduleWakeup':return this.scheduler.scheduleWakeup(i)
      case 'LSP':return this.lsp.run(i)
      case 'ListMcpResourcesTool':{
        const servers=i.server?[i.server]:Object.keys(o.mcpServers||{})
        const resources=[]
        for(const srv of servers)resources.push({server:srv,resources:await (await this.client(srv)).resources()})
        return resources
      }
      case 'ReadMcpResourceTool':return (await this.client(i.server)).read(i.uri)
    }
    if(name.startsWith('mcp__')){
      const client=[...this.clients.values()].find(c=>c.tools.some(t=>t.name===name))
      if(!client)throw Error('Unknown MCP tool')
      return client.call(name.slice(('mcp__'+client.server+'__').length),i,validate)
    }
    return this.graph.run(name,i)
  }
  async close(){
    this.scheduler.close()
    for(const c of this.clients.values())c.close()
    await this.lsp.close()
    await this.jobs.close()
  }
}
