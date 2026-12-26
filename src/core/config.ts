import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {canonical,readConfig} from './shared.ts'
import {loadPlugins} from './plugins.ts'

export function globalDirs(){
  return ['.claude-code-clone','.claude'].map(dir=>path.join(canonical(os.homedir()),dir))
}
function config(file:string){
  if(!fs.existsSync(file))return {}
  if(canonical(file)!==file)throw Error('Unsafe configuration path '+file)
  return readConfig(file)
}
function mergeLists(a:any={},b:any={}){
  const result={...a,...b}
  for(const k of Object.keys(b))if(Array.isArray(a[k])&&Array.isArray(b[k]))result[k]=[...a[k],...b[k]]
  return result
}
export function configWarning(){
  return process.env.CLAUDE_CONFIG_DIR?.startsWith('~')?'CLAUDE_CONFIG_DIR starts with a literal ~. Use an absolute path because ~ is not expanded.':''
}
function managedFile(){
  if(process.platform==='win32')return path.join(process.env.ProgramFiles||'C:\\Program Files','ClaudeCode','managed-settings.json')
  return process.platform==='darwin'?'/Library/Application Support/ClaudeCode/managed-settings.json':'/etc/claude-code/managed-settings.json'
}
export function sandboxDiagnostics(user:any,managed:any,platform=process.platform){
  const warnings:string[]=[]
  const valid=(v:any)=>v&&typeof v==='object'&&!Array.isArray(v)&&(v.enabled===undefined||typeof v.enabled==='boolean')
  const base=valid(user)?user:undefined
  const policy=valid(managed)?managed:undefined
  if(managed!==undefined&&!policy)warnings.push('Invalid managed sandbox value ignored. Expected an object with a boolean enabled field.')
  if(policy?.enabled===false&&base?.enabled===true)warnings.push('Managed sandbox.enabled=false overrides the user sandbox configuration.')
  const sandbox=policy?{...base,...policy}:base
  const windowsPath=(v:any):boolean=>typeof v==='string'?/^(?:[a-z]:[\\/]|\\\\)/i.test(v):
    !!v&&typeof v==='object'&&Object.values(v).some(windowsPath)
  if(platform!=='win32'&&windowsPath(sandbox))warnings.push('Windows-style sandbox paths are configured on POSIX. Use absolute POSIX paths.')
  return {sandbox,warnings}
}
export function ruleWarnings(permissions:any={}){
  const warnings:string[]=[]
  for(const kind of ['deny','ask','allow']){
    for(const entry of permissions?.[kind]||[]){
      const rule=typeof entry==='string'?entry:entry?.rule
      const m=rule?.match(/^(mcp__[^()]+)\((.+)\)$/)
      if(m&&(kind==='allow'||!/^[-\w.]+:/.test(m[2])||/^[a-z]:[\\/]/i.test(m[2])))
        warnings.push('Invalid MCP '+kind+' rule '+rule+'. Use deny or ask with a named parameter, e.g. '+m[1]+'(path:C:/work/*).')
      if(/^Write\(path\)$/i.test(rule))warnings.push('Write(path) matches a literal filename. Supply a real file or glob.')
    }
  }
  return warnings
}
export function settingsFor(cwd:string,explicit:any={}){
  cwd=canonical(cwd)
  const safeMode=!!(explicit.safeMode||process.env.CLAUDE_CODE_SAFE_MODE==='1')
  const restricted=!!explicit.restricted
  const sources=explicit.bare||safeMode||restricted?[]:(explicit.settingSources??['user','project','local'])
  const files:string[]=[]
  if(sources.includes('user'))files.push(...globalDirs().map(d=>path.join(d,'settings.json')))
  if(sources.includes('project'))files.push(path.join(cwd,'.clone','settings.json'),path.join(cwd,'.claude','settings.json'))
  if(sources.includes('local'))files.push(path.join(cwd,'.claude','settings.local.json'))
  const settings:any={}
  let hooks:any={},permissions:any={},mcpServers=explicit.strictMcpConfig||explicit.bare||safeMode?{}:config(path.join(cwd,'.clone','mcp.json'))
  let lspServers:any={}
  const seen=new Set<string>()
  for(const file of files){
    if(seen.has(file))continue
    seen.add(file)
    const layer=config(file)
    // Never turn project settings into arbitrary CLI options or a credential endpoint.
    for(const key of ['model','availableModels','enforceAvailableModels','effort','maxTokens','contextWindow','timeout','autoMemory','worktree','sandbox','maxTurns','autoCompactWindow','fallbackModel','moveContext','teammateMode','enabledPlugins','fastMode','theme','vimMode']){
      if(Object.hasOwn(layer,key))settings[key]=layer[key]
    }
    if(layer.excludeDynamicSystemPromptSections!==undefined)settings.moveContext=!!layer.excludeDynamicSystemPromptSections
    if(layer.effortLevel)settings.effort=layer.effortLevel
    if(layer.autoMemoryEnabled!==undefined)settings.autoMemory=layer.autoMemoryEnabled
    hooks=mergeLists(hooks,layer.hooks)
    permissions=mergeLists(permissions,layer.permissions)
    if(!explicit.strictMcpConfig)mcpServers={...mcpServers,...layer.mcpServers}
    if(layer.lspServers)lspServers={...lspServers,...layer.lspServers}
  }
  if(!explicit.strictMcpConfig&&!explicit.bare&&!safeMode){
    const native=config(path.join(cwd,'.mcp.json'))
    mcpServers={...mcpServers,...native.mcpServers}
  }
  if(!explicit.bare&&!safeMode){
    const nativeLsp=config(path.join(cwd,'.lsp.json'))
    lspServers={...lspServers,...(nativeLsp.lspServers||nativeLsp)}
  }
  const pluginData=loadPlugins(cwd,{...settings,...explicit,safeMode})
  hooks=mergeLists(hooks,pluginData.hooks)
  mcpServers={...mcpServers,...pluginData.mcpServers,...explicit.mcpServers}
  lspServers={...lspServers,...pluginData.lspServers,...explicit.lspServers}
  permissions=mergeLists(permissions,explicit.permissions)
  if(permissions.defaultMode)settings.mode=permissions.defaultMode
  if(!Object.keys(permissions).length)permissions=explicit.permissions
  const merged={...settings,...explicit,safeMode,restricted,hooks:Object.keys(hooks).length?mergeLists(hooks,explicit.hooks):explicit.hooks,mcpServers,lspServers,plugins:pluginData.plugins,pluginSkillRoots:pluginData.skillRoots,pluginAgentRoots:pluginData.agentRoots,settingsLoaded:true}
  const system=managedFile()
  const file=fs.existsSync(system)?system:process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH
  const managed=file?config(path.resolve(file)):{}
  const diagnostics=sandboxDiagnostics(merged.sandbox,managed.sandbox)
  merged.sandbox=diagnostics.sandbox
  merged.warnings=[configWarning(),...diagnostics.warnings,...ruleWarnings(permissions)].filter(Boolean)
  if(Array.isArray(managed.availableModels))merged.availableModels=managed.availableModels
  if(managed.enforceAvailableModels===true)merged.enforceAvailableModels=true
  if(managed.disableDirectMcpSkills===true)merged.disableDirectMcpSkills=true
  if(permissions)merged.permissions=permissions
  if((explicit.bare||safeMode)&&merged.autoMemory===undefined)merged.autoMemory=false
  if(restricted&&merged.mode==='bypassPermissions')merged.mode='default'
  return merged
}
