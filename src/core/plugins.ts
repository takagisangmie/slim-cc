import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {canonical,readConfig,save} from './shared.ts'

export function pluginRegistryPath(){
  return path.join(canonical(os.homedir()),'.claude','plugins','installed_plugins.json')
}
function isPluginRoot(dir:string){
  return ['plugin.json','.claude-plugin/plugin.json','commands','skills','agents','hooks/hooks.json','.mcp.json','.lsp.json']
    .some(p=>fs.existsSync(path.join(dir,p)))
}
export function expandPluginDirs(cwd:string,dirs:string[]=[]){
  const out:string[]=[],seen=new Set<string>()
  const add=(p:string)=>{
    const resolved=canonical(path.resolve(cwd,p))
    if(!fs.existsSync(resolved)||!fs.statSync(resolved).isDirectory()||seen.has(resolved))return
    if(isPluginRoot(resolved)){seen.add(resolved);out.push(resolved);return}
    for(const entry of fs.readdirSync(resolved,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(!entry.isDirectory()||entry.isSymbolicLink())continue
      const sub=path.join(resolved,entry.name)
      if(isPluginRoot(sub)&&!seen.has(sub)){seen.add(sub);out.push(sub)}
    }
  }
  for(const d of dirs)add(d)
  const envDirs=(process.env.CLAUDE_CODE_PLUGIN_DIRS||'').split(path.delimiter).filter(Boolean)
  for(const d of envDirs)add(d)
  return out
}
export function readInstalledPlugins(){
  const file=pluginRegistryPath()
  if(!fs.existsSync(file))return {} as Record<string,any>
  const data=readConfig(file,true)
  return (data.plugins&&typeof data.plugins==='object'?data.plugins:data) as Record<string,any>
}
function writeInstalledPlugins(plugins:Record<string,any>){
  save(pluginRegistryPath(),JSON.stringify({version:1,plugins},null,2)+'\n')
}
export function validatePlugin(target:string){
  const dir=canonical(path.resolve(target))
  const errors:string[]=[],warnings:string[]=[],components:Record<string,any>={}
  if(!fs.existsSync(dir)||!fs.statSync(dir).isDirectory()){
    return {valid:false,path:dir,errors:['Plugin path is not a directory'],warnings,components}
  }
  const manifestPath=fs.existsSync(path.join(dir,'.claude-plugin','plugin.json'))
    ?path.join(dir,'.claude-plugin','plugin.json'):path.join(dir,'plugin.json')
  let manifest:any={}
  if(fs.existsSync(manifestPath)){
    try{
      manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8').replace(/^\uFEFF/,''))
      if(!manifest.name||typeof manifest.name!=='string')errors.push('plugin.json missing string name')
    }catch(e:any){errors.push('Invalid plugin.json: '+e.message)}
  }else warnings.push('Missing .claude-plugin/plugin.json')
  for(const [key,rel] of [['hooks','hooks/hooks.json'],['mcpServers','.mcp.json'],['lspServers','.lsp.json']] as const){
    const f=path.join(dir,rel)
    if(fs.existsSync(f)){
      try{JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''))}
      catch(e:any){errors.push('Invalid '+rel+': '+e.message)}
      components[key]=rel
    }
  }
  for(const kind of ['commands','skills','agents']){
    const sub=path.join(dir,kind)
    if(fs.existsSync(sub)&&fs.statSync(sub).isDirectory())components[kind]=fs.readdirSync(sub).length
  }
  if(!Object.keys(components).length&&!fs.existsSync(manifestPath))errors.push('No plugin content found')
  return {valid:errors.length===0,name:manifest.name||path.basename(dir),version:manifest.version,description:manifest.description,path:dir,errors,warnings,components}
}
export function loadPlugins(cwd:string,opts:any={}){
  if(opts.bare||opts.safeMode)return {plugins:[] as any[],hooks:{} as any,mcpServers:{} as any,lspServers:{} as any,skillRoots:[] as string[],agentRoots:[] as string[]}
  const installed=readInstalledPlugins()
  const enabledMap=opts.enabledPlugins||{}
  const installedDirs=Object.entries(installed)
    .filter(([id,info]:any)=>info?.path&&(enabledMap[id]??info.enabled??true)!==false)
    .map(([,info]:any)=>info.path)
  const dirs=expandPluginDirs(cwd,[...(opts.pluginDirs||opts.pluginDir||[]),...installedDirs])
  const plugins:any[]=[],skillRoots:string[]=[],agentRoots:string[]=[]
  let hooks:any={},mcpServers:any={},lspServers:any={}
  for(const dir of dirs){
    const info=validatePlugin(dir)
    if(!info.valid){plugins.push({...info,enabled:false});continue}
    plugins.push({...info,enabled:true})
    if(fs.existsSync(path.join(dir,'commands'))||fs.existsSync(path.join(dir,'skills')))skillRoots.push(dir)
    if(fs.existsSync(path.join(dir,'agents')))agentRoots.push(path.join(dir,'agents'))
    const hooksFile=path.join(dir,'hooks','hooks.json')
    if(fs.existsSync(hooksFile)){
      const raw=readConfig(hooksFile,true)
      const map=raw.hooks&&typeof raw.hooks==='object'?raw.hooks:raw
      for(const [ev,list] of Object.entries(map)){
        if(Array.isArray(list))hooks[ev]=[...(hooks[ev]||[]),...list]
      }
    }
    const mcpFile=path.join(dir,'.mcp.json')
    if(fs.existsSync(mcpFile)&&!opts.strictMcpConfig){
      const raw=readConfig(mcpFile,true)
      mcpServers={...mcpServers,...(raw.mcpServers||raw)}
    }
    const lspFile=path.join(dir,'.lsp.json')
    if(fs.existsSync(lspFile)){
      const raw=readConfig(lspFile,true)
      lspServers={...lspServers,...(raw.lspServers||raw)}
    }
  }
  return {plugins,hooks,mcpServers,lspServers,skillRoots,agentRoots}
}
export function managePlugin(action:string,arg?:string,cwd=process.cwd()){
  const plugins=readInstalledPlugins()
  if(action==='list')return Object.entries(plugins).map(([id,p]:any)=>({id,...p}))
  if(action==='validate'){if(!arg)throw Error('Expected plugin path');return validatePlugin(path.resolve(cwd,arg))}
  if(action==='init'){
    if(!arg||!/^[a-zA-Z0-9_-]+$/.test(arg))throw Error('Invalid plugin name')
    const target=path.join(canonical(os.homedir()),'.claude','skills',arg)
    save(path.join(target,'.claude-plugin','plugin.json'),JSON.stringify({name:arg,version:'0.1.0',description:arg+' plugin'},null,2)+'\n')
    save(path.join(target,'SKILL.md'),'---\nname: '+arg+'\ndescription: '+arg+' skill\n---\nInstructions for '+arg+'\n')
    return {initialized:target}
  }
  if(action==='install'){
    if(!arg)throw Error('Expected local plugin path')
    const check=validatePlugin(path.resolve(cwd,arg))
    if(!check.valid)throw Error('Invalid plugin: '+check.errors.join('; '))
    const id=check.name+'@local'
    plugins[id]={name:check.name,path:check.path,version:check.version||'0.1.0',enabled:true}
    writeInstalledPlugins(plugins)
    return {installed:id,path:check.path}
  }
  if(!arg)throw Error('Expected plugin id or name')
  const key=Object.keys(plugins).find(k=>k===arg||plugins[k]?.name===arg)
  if(!key)throw Error('Unknown plugin '+arg)
  if(action==='enable'){plugins[key].enabled=true;writeInstalledPlugins(plugins);return {enabled:key}}
  if(action==='disable'){plugins[key].enabled=false;writeInstalledPlugins(plugins);return {disabled:key}}
  if(action==='uninstall'||action==='remove'){delete plugins[key];writeInstalledPlugins(plugins);return {uninstalled:key}}
  throw Error('Unknown plugin action '+action)
}
