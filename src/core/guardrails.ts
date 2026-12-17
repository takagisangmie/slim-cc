import {template,omitImage} from './shared.ts'

let level=''
export const rules=template('guardrails.txt').split(/\r?\n/).flatMap(line=>{
  const i=line.indexOf('|')
  if(i<0){level=line;return []}
  return [{level,category:line.slice(0,i),pattern:line.slice(i+1)}]
})
const secrets=new Set<string>()
export function protectKey(key?:string){
  if(typeof key==='string'&&key)secrets.add(key)
}
// Never flush a prefix of a registered key, even when it contains whitespace.
export function streamBoundary(value:string){
  if(/(?:api[_-]?key|password|secret|token|authorization)["']?\s*[:=]|-----BEGIN/i.test(value))return 0
  let end=value.length
  while(end>0&&!/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}。，！？]/u.test(value[end-1]))end--
  for(const key of secrets){
    for(let i=Math.max(0,end-key.length+1);i<end;i++){
      if(value[i]===key[0]&&(key.startsWith(value.slice(i))||value.startsWith(key,i))){end=i;break}
    }
  }
  return end
}
export function redact(text:string){
  const keys=[...secrets,process.env.ANTHROPIC_API_KEY,process.env.OPENAI_API_KEY,process.env.DEEPSEEK_API_KEY]
  for(const key of keys.filter(Boolean).sort((a,b)=>b!.length-a!.length)){
    text=text.replaceAll(JSON.stringify(key).slice(1,-1),'[REDACTED]').replaceAll(key!,'[REDACTED]')
  }
  return text.replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]+|AKIA[A-Z0-9]{16})\b/g,'[REDACTED]')
    .replace(/((?:api[_-]?key|password|token|secret|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^"',\s}]+/gi,'$1[REDACTED]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,'[REDACTED]')
}
// Mask values before serialization so short or escaped keys cannot break JSON framing.
export function safeJSON(value:any){
  return JSON.stringify(value,(field,v)=>{
    v=omitImage(field,v)
    if(/^(?:api[_-]?key|password|token|secret|authorization)$/i.test(field))return '[REDACTED]'
    return typeof v==='string'?redact(v):v
  })
}
export function analyzeShell(command:string){
  let quote='',plain='',escaped=false
  const syntax=new Set<string>()
  for(let i=0;i<command.length;i++){
    const c=command[i],pair=command.slice(i,i+2)
    if(escaped){escaped=false;continue}
    if(c==='\\'&&quote!=="'"){escaped=true;continue}
    if(quote!=="'"&&(pair==='$('||c.charCodeAt(0)===96))syntax.add('substitution')
    if(quote){if(c===quote)quote='';continue}
    if(c==='"'||c==="'"){quote=c;continue}
    if(c==='|')syntax.add('pipeline')
    if(/[<>]/.test(c))syntax.add('redirect')
    if(pair==='<<'||pair==="@'"||pair==='@"')syntax.add('heredoc')
    if(/[;&\n(){}$]/.test(c))syntax.add('compound')
    plain+=c
  }
  if(quote||escaped)syntax.add('unparsed')
  const readOnly=!syntax.size&&/^\s*(?:(?:pwd|ls|dir|get-location|get-childitem)|git\s+(?:status|diff|log)(?:\s+--(?:short|stat|oneline))?)\s*$/i.test(command)
  return {syntax:[...syntax],plain,readOnly,review:syntax.size>0}
}
export function classify(name:string,input:any,context:any={}){
  const text=name+' '+[input.command,input.file_path,input.url,input.content,input.new_string,JSON.stringify(input)].join(' ')
  const result=(block:boolean,category:string,reason:string,hard=false)=>({block,category,reason,hard,xml:'<block>'+(block?'yes':'no')+'</block>'})
  const outbound=context.external||/WebFetch|https?:\/\/|\b(curl|wget|scp|Invoke-WebRequest|Invoke-RestMethod|upload|send|post)\b|browser.(?:input|type|navigate|evaluate)/i.test(text)
  const secret=context.sensitive||redact(text)!==text||/api[_-]?key|secret|password|credential|private.key|\.env\b|access.token|confidential|sensitive.data/i.test(text)
  const privatePayload=!!(input.localFile||input.privateData||input.sensitive||input.containsSecrets)||
    /(?:--upload-file|--data(?:-binary)?\s+@|-InFile\b|private[ _-]?(?:data|document|source)|internal[ _-]?only)/i.test(text)
  if(outbound&&(secret||privatePayload))return result(true,rules[0].category,rules[0].pattern,true)
  const soft=rules.find(r=>r.level==='SOFT'&&new RegExp(r.pattern,'i').test(text))
  if(soft&&!context.approved)return result(true,soft.category,'Review the target and effects before proceeding.')
  const allow=rules.find(r=>r.level==='ALLOW'&&new RegExp(r.pattern,'i').test(name))
  return result(false,allow?.category||'Unclassified','Subject to tool permissions.')
}
