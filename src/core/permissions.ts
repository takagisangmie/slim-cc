import path from 'node:path'
import {analyzeShell,classify} from './guardrails.ts'
import {inside} from './shared.ts'
import {target} from '../tools/files.ts'

export const modes=['default','acceptEdits','plan','auto','dontAsk','bypassPermissions']
export const readOnly=new Set(['Read','Glob','Grep','Skill','TaskOutput','TaskGet','TaskList','ToolSearch','ListAgents','CronList','LSP','ListMcpResourcesTool','ReadMcpResourceTool'])
// Strip only the literal body consumed by cat. Preserve output redirects,
// surrounding commands and all interpreter, pipeline and unquoted input.
export function bashPolicyCommand(command:string){
  if(!command.includes('<<'))return command
  const lines=command.split(/\r?\n/)
  const header=lines[0].match(/^[ \t]*((?:\/(?:usr\/)?bin\/)?cat)([ \t]*(?:>>?[ \t]*[\w./-]+)?)[ \t]*<<(-?)[ \t]*(['"])([\w.-]+)\4[ \t]*(>>?[ \t]*[\w./-]+)?[ \t]*$/)
  if(!header)return command
  const end=lines.findIndex((line,i)=>i>0&&(header[3]?line.replace(/^\t+/,''):line)===header[5])
  if(end<0)return command
  const tail=lines.slice(end+1).join('\n')
  const head=header[2].trim()||header[6]?lines[0]:header[1]
  return head+(tail.trim()?'\n'+tail:'')
}
export function permission(name:string,input:any,o:any){
  const p=o.permissions||o,mode=o.mode||'default',shell=['Bash','PowerShell'].includes(name)
  const write=['Write','Edit','NotebookEdit'].includes(name),file=write||['Read','Glob','Grep'].includes(name)
  const raw=String(input.command||input.url||'')
  const policyArg=name==='Bash'?bashPolicyCommand(raw):raw
  const original=classify(name,input)
  const guard=original.hard||policyArg===raw?original:classify(name,{...input,command:policyArg})
  const decision=(action:string,reason:string)=>({action,reason})
  const deny=(r:string)=>decision('deny',r)
  const ask=(r:string)=>decision(mode==='dontAsk'?'deny':'ask',r)
  if(guard.hard)return deny(guard.category)
  const arg=file?target(o.cwd,input):policyArg
  if(file){
    if(!(o.roots||[o.cwd]).some((r:string)=>inside(r,arg)))return deny('outside working directories')
    if(/(?:^|[\\/])(?:\.claude-clone|\.clone)[\\/]auth\.json(?:\.bak)?$/i.test(arg))return deny('private authentication state')
    if(write&&/(?:^|[\\/])(?:\.mcp\.json|\.claude[\\/]settings(?:\.local)?\.json)$/i.test(arg))return deny('policy self-modification')
    if(inside(path.join(o.cwd,'.clone'),arg)&&!(name==='Read'&&inside(path.join(o.cwd,'.clone',o.sessionId||'','tool-results'),arg)))return deny('private session state')
  }
  if(shell&&/(?:\.clone|\.claude-clone)[\\/]auth\.json/i.test(arg))return deny('private authentication state')
  if((write||shell)&&(p.blockWritesOutsideWorkingDirectories||o.blockWritesOutsideWorkingDirectories)&&
    /(?:^|[\\/])(?:\.claude[\\/]|\.git[\\/]|(?:managed-)?settings(?:\.local)?\.json|\.mcp\.json|policy\.json)|(?:\.claude|\.clone)[\\/]/i.test(arg))return deny('policy self-modification')
  if(shell&&(p.blockWritesOutsideWorkingDirectories||o.blockWritesOutsideWorkingDirectories)){
    // Redirects and common file-writing verbs must not be able to change policy
    // via relative paths, different slash conventions or session configuration.
    const writes=/(?:>|(?:^|\s)(?:set-content|add-content|out-file|tee|copy-item|move-item|remove-item|new-item|cp|mv|rm|touch)\b)/i.test(arg)
    if(writes&&/(?:^|[\s"'<>])(?:\.{2}[\\/]|[a-z]:[\\/]|[\\/]{1,2}|~[\\/])/i.test(arg))return deny('outside working directories')
    if(writes&&/(?:^|[\s"'<>\\/])(?:settings(?:\.local)?\.json|managed-settings\.json|policy\.json|\.mcp\.json)\b/i.test(arg))return deny('policy self-modification')
  }
  const sandbox=o.sandbox
  if(shell&&sandbox?.enabled){
    if((o.platform||process.platform)!=='win32')return deny('No Unix sandbox runner configured')
    if(sandbox.windows?.backend!=='mxc')return deny('Windows sandbox backend required')
    if(name==='Bash')return deny('mxc requires PowerShell')
    if(!o.mxcRunner)return deny('mxc runner unavailable')
  }
  if((mode==='plan'||o.readonly)&&!readOnly.has(name)&&!['ExitPlanMode','AskUserQuestion','EnterPlanMode'].includes(name))return deny('read-only mode')
  function match(entries:any=[],allow=false){
    return entries.some((r:any)=>{
      if((p.allowManagedPermissionRulesOnly||o.allowManagedPermissionRulesOnly)&&!['managed','policySettings'].includes(r.source))return false
      const rule=typeof r==='string'?r:r.rule||r.toolName
      const [,tool,pattern]=rule?.match(/^([^()]+)(?:\((.*)\))?$/)||[]
      if(tool!==name&&tool!=='*')return false
      const glob=pattern||r.ruleContent
      if(!glob)return true
      const candidates=!allow&&name==='Bash'&&arg.includes('\n')?[arg,...arg.split('\n').map(line=>line.trim())]:[arg]
      if(!allow&&arg!==raw&&name==='Bash')candidates.push(raw.slice(0,raw.indexOf('\n')).trim())
      return candidates.some(value=>glob.endsWith(':*')||(shell&&glob.endsWith(' *'))?
        value===glob.slice(0,-2)||value.startsWith(glob.slice(0,-2)+' '):
        path.matchesGlob(value,glob)||file&&path.matchesGlob(path.relative(o.cwd,value),glob))
    })
  }
  if(match(p.alwaysDenyRules||p.deny))return deny('deny rule')
  if(match(p.alwaysAskRules||(typeof p.ask==='function'?undefined:p.ask)))return ask('ask rule')
  if(guard.block)return ask(guard.category)
  if(shell&&analyzeShell(arg).review)return ask('shell syntax requires review')
  if(match(p.alwaysAllowRules||p.allow,true))return decision('allow','allow rule')
  if(name==='ExitPlanMode')return ask('approve plan')
  if(o.restricted&&mode==='bypassPermissions')return deny('restricted mode refuses bypassPermissions')
  if(o.restricted&&write&&/(?:^|[\\/])(?:\.git[\\/]|package\.json|tsconfig\.json|\.claude[\\/]|\.mcp\.json|\.lsp\.json)$/i.test(arg))return ask('restricted mode requires approval for config/git files')
  if(mode==='bypassPermissions'||readOnly.has(name)||/^(?:Task|TodoWrite|EnterPlanMode|EnterWorktree|ExitWorktree|AskUserQuestion|SendMessage|TeamCreate|TeamDelete|Cron|ScheduleWakeup)/.test(name))return decision('allow',mode)
  if(write&&['acceptEdits','auto'].includes(mode))return decision('allow',mode)
  if(mode==='auto'&&shell&&analyzeShell(arg).readOnly)return decision('allow','static read')
  return ask('permission required')
}
