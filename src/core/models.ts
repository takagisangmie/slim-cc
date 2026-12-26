// Keep aliases in the session and resolve them only at the request boundary.
export function modelName(name:string,o:any={}){
  const family=name?.replace(/\[1m\]$/i,'')
  if(!['default','opus','sonnet','opusplan','haiku'].includes(family))return name
  if(o.auth?.provider&&o.auth.provider!=='anthropic')return name
  const pick=family==='default'?'sonnet':family==='opusplan'?(o.mode==='plan'?'opus':'sonnet'):family
  const pinned=process.env['ANTHROPIC_DEFAULT_'+pick.toUpperCase()+'_MODEL']
  const preferred=pinned||(pick==='haiku'?'claude-haiku-4-5':'claude-'+pick+'-5-6')
  const list=o.availableModels
  if(!Array.isArray(list)||list.includes(pick)||list.includes(preferred))return preferred
  const allowed=list.filter((m:any)=>typeof m==='string'&&m.includes('claude-'+pick+'-'))
  return allowed.find(m=>m.endsWith(preferred))??allowed.find(m=>m.endsWith('claude-'+pick+'-5-5'))??
    allowed[0]??(o.enforceAvailableModels?list.find(m=>typeof m==='string'&&m):undefined)??preferred
}
export function modelDefaults(name:string){
  if(name==='claude-opus-5-6')return {effort:'medium',input:4,output:20}
  if(name==='claude-sonnet-5-6')return {effort:'medium',input:2,output:10}
  return {effort:undefined,input:3,output:15}
}
