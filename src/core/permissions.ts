import path from 'node:path'
import {analyzeShell,classify} from './guardrails.ts'
import {inside} from './shared.ts'
import {target} from '../tools/files.ts'

export const modes=['default','acceptEdits','plan','auto','dontAsk','bypassPermissions']
export const readOnly=new Set(['Read','Glob','Grep','Skill','TaskOutput','TaskGet','TaskList','ToolSearch'])
export function permission(name:string,input:any,o:any){
  const p=o.permissions||o,mode=o.mode||'default',shell=['Bash','PowerShell'].includes(name)
  const write=['Write','Edit'].includes(name),file=write||['Read','Glob','Grep'].includes(name)
  const guard=classify(name,input)
  const decision=(action:string,reason:string)=>({action,reason})
  const deny=(r:string)=>decision('deny',r)
  const ask=(r:string)=>decision(mode==='dontAsk'?'deny':'ask',r)
  if(guard.hard)return deny(guard.category)
  const arg=file?target(o.cwd,input):String(input.command||input.url||'')
  if(file){
    if(!(o.roots||[o.cwd]).some((r:string)=>inside(r,arg)))return deny('outside working directories')
    if(/(?:^|[\\/])(?:\.claude-clone|\.clone)[\\/]auth\.json$/i.test(arg))return deny('private authentication state')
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
  function match(entries:any=[]){
    return entries.some((r:any)=>{
      if((p.allowManagedPermissionRulesOnly||o.allowManagedPermissionRulesOnly)&&!['managed','policySettings'].includes(r.source))return false
      const rule=typeof r==='string'?r:r.rule||r.toolName
      const [,tool,pattern]=rule?.match(/^([^()]+)(?:\((.*)\))?$/)||[]
      if(tool!==name&&tool!=='*')return false
      const glob=pattern||r.ruleContent
      if(!glob)return true
      if(glob.endsWith(':*'))return arg===glob.slice(0,-2)||arg.startsWith(glob.slice(0,-2)+' ')
      return path.matchesGlob(arg,glob)||file&&path.matchesGlob(path.relative(o.cwd,arg),glob)
    })
  }
  if(match(p.alwaysDenyRules||p.deny))return deny('deny rule')
  if(match(p.alwaysAskRules||p.ask))return ask('ask rule')
  if(guard.block)return ask(guard.category)
  if(shell&&analyzeShell(arg).review)return ask('shell syntax requires review')
  if(match(p.alwaysAllowRules||p.allow))return decision('allow','allow rule')
  if(name==='ExitPlanMode')return ask('approve plan')
  if(mode==='bypassPermissions'||readOnly.has(name)||/^(?:Task|TodoWrite|EnterPlanMode|AskUserQuestion|SendMessage)/.test(name))return decision('allow',mode)
  if(write&&['acceptEdits','auto'].includes(mode))return decision('allow',mode)
  if(mode==='auto'&&shell&&analyzeShell(arg).readOnly)return decision('allow','static read')
  return ask('permission required')
}
