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
    for(const key of ['model','effort','maxTokens','contextWindow','timeout','autoMemory','worktree','sandbox','maxTurns','autoCompactWindow','fallbackModel','moveContext','teammateMode','enabledPlugins','fastMode','theme','vimMode']){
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
  if(permissions)merged.permissions=permissions
  if((explicit.bare||safeMode)&&merged.autoMemory===undefined)merged.autoMemory=false
  if(restricted&&merged.mode==='bypassPermissions')merged.mode='default'
  return merged
}
