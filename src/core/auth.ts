import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {canonical,read} from './shared.ts'
import {protectKey} from './guardrails.ts'

function authPath(cwd:string,global:boolean){
  const file=path.join(canonical(global?os.homedir():cwd),global?'.claude-clone':'.clone','auth.json')
  if(canonical(file)!==file)throw Error('Unsafe authentication path')
  return file
}
function credentials(file:string){
  const raw=read(file)
  if(!raw)return {}
  try{
    const data=JSON.parse(raw)
    if(!data||Array.isArray(data)||typeof data!=='object')throw Error()
    for(const field of ['provider','baseURL','apiKey','model'])if(field in data&&typeof data[field]!=='string')throw Error()
    protectKey(data.apiKey)
    return data
  }catch{throw Error('Invalid authentication file: '+file)}
}
function endpoint(value?:string){
  if(!value)return
  let url
  try{url=new URL(value)}catch{throw Error('Invalid base URL')}
  if(!/^https?:$/.test(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('Invalid base URL')
  return url
}
const compat=(url?:URL)=>url&&(['api.openai.com','api.deepseek.com','openrouter.ai'].includes(url.hostname)||url.pathname.includes('/chat/completions'))
function inferred(config:any){
  return config.provider||(compat(endpoint(config.baseURL))?'openai':undefined)
}
export function resolveAuth(opts:any={},env=process.env){
  const cwd=opts.cwd||process.cwd()
  protectKey(opts.apiKey)
  const local=opts.global?{}:credentials(authPath(cwd,false))
  const global=credentials(authPath(cwd,true))
  const deep=!!env.DEEPSEEK_API_KEY&&!env.OPENAI_API_KEY
  const openKey=env.OPENAI_API_KEY||env.DEEPSEEK_API_KEY
  const provider=opts.provider||env.CLAUDE_PROVIDER||inferred(opts)||
    (openKey&&!env.ANTHROPIC_API_KEY||compat(endpoint(env.OPENAI_BASE_URL))||compat(endpoint(env.ANTHROPIC_BASE_URL))?'openai':
      env.ANTHROPIC_API_KEY?'anthropic':inferred(local)||inferred(global)||'anthropic')
  if(!['anthropic','openai'].includes(provider))throw Error('Invalid provider')
  const open=provider==='openai'
  const api=open?openKey:env.ANTHROPIC_API_KEY
  const envURL=open?env.OPENAI_BASE_URL||(compat(endpoint(env.ANTHROPIC_BASE_URL))&&env.ANTHROPIC_BASE_URL)||(deep?'https://api.deepseek.com':undefined):env.ANTHROPIC_BASE_URL
  const envModel=open?env.OPENAI_MODEL:env.ANTHROPIC_MODEL
  const matches=(c:any)=>!inferred(c)||inferred(c)===provider
  const project=matches(local)?local:{},user=matches(global)?global:{}
  const apiKey=opts.apiKey||api||project.apiKey||user.apiKey||''
  const source=opts.apiKey?'cli':api?'env':project.apiKey?'workspace':user.apiKey?'global':'none'
  const baseURL=(opts.baseURL||envURL||project.baseURL||user.baseURL||(open?'https://api.openai.com':'https://api.anthropic.com')).replace(/\/+$/,'')
  const isDeep=endpoint(baseURL)?.hostname==='api.deepseek.com'
  const model=opts.model||envModel||(isDeep&&deep&&!env.OPENAI_BASE_URL?'deepseek-chat':undefined)||
    project.model||user.model||(open?(isDeep?'deepseek-chat':'gpt-4o-mini'):'claude-sonnet-4-6')
  protectKey(apiKey)
  return {provider,apiKey,model,baseURL,source}
}
export function status({provider,apiKey,model,baseURL,source}:any){
  return {provider,baseURL,model,apiKeyConfigured:!!apiKey,source}
}
export function saveAuth(cwd:string,config:any,global=false,includeKey=true){
  const {provider,apiKey,baseURL,model}=config
  const file=authPath(cwd,global),temp=file+'.'+randomUUID()
  const saved=includeKey?{}:credentials(file)
  const persistedKey=includeKey?apiKey:saved.provider===provider?saved.apiKey:undefined
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  try{
    fs.writeFileSync(temp,JSON.stringify({provider,apiKey:persistedKey,baseURL,model},null,2)+'\n',{mode:0o600,flag:'wx'})
    if(process.platform!=='win32')fs.chmodSync(temp,0o600)
    fs.renameSync(temp,file)
  }finally{fs.rmSync(temp,{force:true})}
}
export function logout(cwd:string,global=false){
  fs.rmSync(authPath(cwd,global),{force:true})
}
