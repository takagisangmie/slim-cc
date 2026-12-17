import fs from 'node:fs'
import {isDeepStrictEqual as equal} from 'node:util'

const kinds=['object','array','string','number','integer','boolean','null']
const object=(v:any)=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const keywords=new Set(('$schema $id $comment title description default examples deprecated readOnly writeOnly '+
  '$defs definitions $ref type properties patternProperties additionalProperties required items prefixItems '+
  'enum const allOf anyOf oneOf not minLength maxLength pattern minimum maximum exclusiveMinimum exclusiveMaximum '+
  'multipleOf minItems maxItems uniqueItems minProperties maxProperties').split(' '))

function resolve(root:any,ref:string){
  if(ref==='#')return root
  if(typeof ref!=='string'||!ref.startsWith('#/'))throw Error('Only local JSON Schema references are supported')
  let node=root
  for(const part of ref.slice(2).split('/')){
    const key=part.replace(/~1/g,'/').replace(/~0/g,'~')
    if(!node||!Object.hasOwn(node,key))throw Error('Unresolved JSON Schema reference '+ref)
    node=node[key]
  }
  return node
}
export function loadSchema(input:string){
  const raw=/^\s*(?:\{|true$|false$)/.test(input)?input:fs.readFileSync(input,'utf8')
  const root=JSON.parse(raw.replace(/^\uFEFF/,''))
  const seen=new Set()
  function inspect(s:any){
    if(typeof s==='boolean'||seen.has(s))return
    if(!object(s))throw Error('Expected a JSON Schema object or boolean')
    seen.add(s)
    for(const [key,v] of Object.entries<any>(s)){
      if(!keywords.has(key))throw Error('Unsupported JSON Schema keyword '+key)
      const invalid=()=>{throw Error('Invalid JSON Schema '+key)}
      if(key==='type'&&(![v].flat().length||[v].flat().some(t=>!kinds.includes(t))))invalid()
      if(key==='required'&&(!Array.isArray(v)||v.some(k=>typeof k!=='string')))invalid()
      if(key==='pattern'){if(typeof v!=='string')invalid();new RegExp(v,'u')}
      if(key==='enum'&&(!Array.isArray(v)||!v.length))invalid()
      if(key==='uniqueItems'&&typeof v!=='boolean')invalid()
      if(/^(min|max)(Items|Length|Properties)$/.test(key)&&(!Number.isSafeInteger(v)||v<0))invalid()
      if(/^(maximum|minimum|exclusiveMaximum|exclusiveMinimum|multipleOf)$/.test(key)&&
        (!Number.isFinite(v)||key==='multipleOf'&&v<=0))invalid()
      if(key==='$ref')inspect(resolve(root,v))
      if(['properties','patternProperties','$defs','definitions'].includes(key)){
        if(!object(v))invalid()
        for(const [name,child] of Object.entries(v)){
          if(key==='patternProperties')new RegExp(name,'u')
          inspect(child)
        }
      }
      if(['items','additionalProperties','not'].includes(key))inspect(v)
      if(['anyOf','oneOf','allOf','prefixItems'].includes(key)){
        if(!Array.isArray(v)||!v.length)invalid()
        v.forEach(inspect)
      }
    }
  }
  inspect(root)
  return root
}

export function schemaError(root:any,raw:string):string|undefined{
  let value
  try{value=JSON.parse(raw)}catch{return 'Expected one valid JSON value without Markdown'}
  let remaining=100000
  function check(s:any,v:any,path:string,depth:number):string|undefined{
    if(--remaining<0||depth>128)throw Error('JSON Schema evaluation limit exceeded')
    if(s===true)return
    if(s===false)return path+' is not allowed'
    const sub=(child:any)=>check(child,v,path,depth+1)
    if(s.$ref){const error=sub(resolve(root,s.$ref));if(error)return error}
    const kind=v===null?'null':Array.isArray(v)?'array':typeof v
    if(s.type&&![s.type].flat().some(t=>t===kind||t==='integer'&&Number.isInteger(v)))return path+' expected '+s.type
    if(Object.hasOwn(s,'const')&&!equal(v,s.const))return path+' differs from const'
    if(s.enum&&!s.enum.some((x:any)=>equal(v,x)))return path+' is outside enum'
    if(s.allOf?.some(sub)||s.anyOf?.every(sub)||s.oneOf&&s.oneOf.filter((c:any)=>!sub(c)).length!==1||
      s.not!==undefined&&!sub(s.not))return path+' violates schema alternatives'
    if(typeof v==='number'&&(!Number.isFinite(v)||v<s.minimum||v>s.maximum||v<=s.exclusiveMinimum||v>=s.exclusiveMaximum||
      s.multipleOf&&Math.abs(v/s.multipleOf-Math.round(v/s.multipleOf))>1e-10))return path+' violates numeric constraints'
    if(typeof v==='string'){
      const n=Array.from(v).length
      if(n<s.minLength||n>s.maxLength||s.pattern&&!new RegExp(s.pattern,'u').test(v))return path+' violates string constraints'
    }
    if(Array.isArray(v)){
      if(v.length<s.minItems||v.length>s.maxItems)return path+' violates array length'
      for(const [i,item] of v.entries()){
        if(s.uniqueItems&&v.slice(0,i).some(x=>equal(x,item)))return path+' contains duplicate values'
        const rule=s.prefixItems?.[i]??s.items
        if(rule!==undefined){const error=check(rule,item,path+'['+i+']',depth+1);if(error)return error}
      }
    }
    if(object(v)){
      const keys=Object.keys(v)
      if(keys.length<s.minProperties||keys.length>s.maxProperties)return path+' violates property count'
      for(const k of s.required||[])if(!Object.hasOwn(v,k))return path+' missing '+k
      for(const key of keys){
        const rules=[]
        if(Object.hasOwn(s.properties??{},key))rules.push(s.properties[key])
        for(const [pattern,rule] of Object.entries(s.patternProperties??{}))if(new RegExp(pattern,'u').test(key))rules.push(rule)
        if(!rules.length&&s.additionalProperties!==undefined)rules.push(s.additionalProperties)
        for(const rule of rules){
          const error=check(rule,v[key],path+'.'+key,depth+1)
          if(error)return error
        }
      }
    }
  }
  return check(root,value,'$',0)
}
