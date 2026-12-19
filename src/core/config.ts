import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {canonical,readConfig} from './shared.ts'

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
  const dirs=[...globalDirs(),path.join(cwd,'.clone'),path.join(cwd,'.claude')]
  const files=[...dirs.map(d=>path.join(d,'settings.json')),path.join(cwd,'.claude','settings.local.json')]
  const settings:any={}
  let hooks:any={},permissions:any={},mcpServers=config(path.join(cwd,'.clone','mcp.json'))
  const seen=new Set<string>()
  for(const file of files){
    if(seen.has(file))continue
    seen.add(file)
    const layer=config(file)
    // Never turn project settings into arbitrary CLI options or a credential endpoint.
    for(const key of ['model','effort','maxTokens','contextWindow','timeout','autoMemory','worktree','sandbox','maxTurns','autoCompactWindow']){
      if(Object.hasOwn(layer,key))settings[key]=layer[key]
    }
    if(layer.effortLevel)settings.effort=layer.effortLevel
    if(layer.autoMemoryEnabled!==undefined)settings.autoMemory=layer.autoMemoryEnabled
    hooks=mergeLists(hooks,layer.hooks)
    permissions=mergeLists(permissions,layer.permissions)
    mcpServers={...mcpServers,...layer.mcpServers}
  }
  const native=config(path.join(cwd,'.mcp.json'))
  mcpServers={...mcpServers,...native.mcpServers,...explicit.mcpServers}
  permissions=mergeLists(permissions,explicit.permissions)
  if(permissions.defaultMode)settings.mode=permissions.defaultMode
  if(!Object.keys(permissions).length)permissions=explicit.permissions
  const merged={...settings,...explicit,hooks:Object.keys(hooks).length?mergeLists(hooks,explicit.hooks):explicit.hooks,mcpServers,settingsLoaded:true}
  if(permissions)merged.permissions=permissions
  return merged
}
