import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import {BlockList,isIP} from 'node:net'
import {positive} from '../core/shared.ts'

const reserved=new BlockList()
for(const prefix of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15',
  '198.51.100.0/24','203.0.113.0/24','224.0.0.0/3','168.63.129.16/32','2001::/23','2001:db8::/32','2002::/16','3fff::/20']){
  const [ip,bits]=prefix.split('/')
  reserved.addSubnet(ip,+bits,isIP(ip)===6?'ipv6':'ipv4')
}
const global6=new BlockList()
global6.addSubnet('2000::',3,'ipv6')
export function publicAddress(ip:string){
  if(isIP(ip)===4)return !reserved.check(ip,'ipv4')
  return isIP(ip)===6&&!ip.includes('%')&&global6.check(ip,'ipv6')&&!reserved.check(ip,'ipv6')
}

export function readableHTML(html:string){
  const named:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g,' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,' ')
    .replace(/<\/?(?:p|div|h[1-6]|br|li|tr|section|article|blockquote|pre)\b[^>]*>/gi,'\n')
    .replace(/<[^<>]*>/g,' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi,(raw,key)=>{
      if(key[0]!=='#')return named[key.toLowerCase()]
      const n=Number(key.slice(1).replace(/^x/i,'0x'))
      return n>0&&n<=0x10ffff?String.fromCodePoint(n):raw
    }).replace(/[^\S\n]+/g,' ').replace(/ *\n[ \n]*/g,'\n').trim()
}

async function resolveHost(host:string,signal:AbortSignal){
  if(isIP(host))return [{address:host,family:isIP(host)}]
  signal.throwIfAborted()
  return new Promise<{address:string,family:number}[]>((resolve,reject)=>{
    const abort=()=>reject(signal.reason)
    signal.addEventListener('abort',abort,{once:true})
    dns.lookup(host,{all:true,verbatim:true}).then(resolve,reject)
      .finally(()=>signal.removeEventListener('abort',abort))
  })
}
export async function webFetch(input:any,opts:any={},parent?:AbortSignal){
  const u=new URL(input.url)
  const host=u.hostname.toLowerCase().replace(/^\[|\]$|\.$/g,'')
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password||!host||
    /(^|\.)(localhost|local|internal|invalid)$/.test(host)||host==='metadata.google.internal'||
    opts.deniedDomains?.includes(host)||(opts.allowedDomains&&!opts.allowedDomains.includes(host)))
    throw Error('Domain policy denied')
  const timeout=AbortSignal.timeout(Math.min(60000,positive(input.timeout,15000)))
  const signal=parent?AbortSignal.any([parent,timeout]):timeout
  // Node HTTP reports both cancellation and timeout as AbortError. Preserve the
  // distinction so a fetch timeout returns a tool error without ending the turn.
  try{return await retrieve(u,host,input,signal)}
  catch(error){signal.throwIfAborted();throw error}
}
async function retrieve(u:URL,host:string,input:any,signal:AbortSignal){
  const addresses=await resolveHost(host,signal)
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw Error('Domain policy denied: non-public address')
  const {address,family}=addresses[0]
  signal.throwIfAborted()
  // Keep the URL hostname for Host and certificate verification, but never resolve it twice.
  const client=u.protocol==='https:'?https:http
  const response=await new Promise<http.IncomingMessage>((resolve,reject)=>{
    const req=client.request(u,{agent:false,signal,family,autoSelectFamily:false,
      lookup:(_host,_options,callback)=>callback(null,address,family),
      headers:{accept:'text/html, text/plain, application/json','accept-encoding':'identity'}},resolve)
    req.once('error',reject)
    req.end()
  })
  const status=response.statusCode||0
  if(status>=300&&status<400){response.destroy();throw Error('WebFetch redirects are disabled')}
  const type=response.headers['content-type']||''
  if(type&&!/^(text\/|application\/(?:json|xhtml\+xml|xml))/i.test(type)){
    response.destroy()
    throw Error('WebFetch expected a text response')
  }
  const maxBytes=Math.min(5*1024*1024,positive(input.max_bytes,512*1024))
  const maxChars=Math.min(150000,positive(input.max_chars,30000))
  const chunks:Buffer[]=[]
  let bytes=0,truncated=false
  for await(const chunk of response){
    const keep=Math.min(chunk.length,maxBytes-bytes)
    chunks.push(chunk.subarray(0,keep))
    bytes+=keep
    if(bytes===maxBytes){
      truncated=keep<chunk.length||Number(response.headers['content-length'])!==bytes
      break
    }
  }
  signal.throwIfAborted()
  const raw=Buffer.concat(chunks).toString('utf8')
  const value=/html/i.test(type)||!type&&/<[a-z!]/i.test(raw)?readableHTML(raw):raw
  const offset=Math.max(0,Number.isSafeInteger(input.offset)?input.offset:0)
  return {url:u.href,status,text:value.slice(offset,offset+maxChars),offset,totalChars:value.length,truncated:truncated||value.length>offset+maxChars}
}
