import fs from 'node:fs'
import path from 'node:path'
import {emitKeypressEvents} from 'node:readline'
import {createInterface} from 'node:readline/promises'
import {isatty} from 'node:tty'
import {PassThrough} from 'node:stream'
import {canonical,inside} from './shared.ts'
import {redact} from './guardrails.ts'

const commands={
  help:'Show local commands and keys',status:'Show session and mode',doctor:'Inspect runtime, auth, tools, plugins, and servers',
  context:'Estimate context and list active tools',usage:'Show raw token usage',cost:'Show cost and cache hits',
  stats:'Show combined token usage, cost, and turns',model:'[name] Show or change model',
  effort:'[low|medium|high|xhigh|max|auto|unset] Show or set reasoning effort',fast:'[on|off] Show or toggle fast mode',
  mode:'[mode] Alias for /permissions',permissions:'[mode] Show or change permissions',allowedTools:'[add|remove <rule>] View or edit allowed/denied tool rules',
  'allowed-tools':'[add|remove <rule>] View or edit allowed/denied tool rules',
  autocompact:'[auto|<tokens>] View or set auto-compaction threshold',
  plan:'Enter read-only mode. Use /permissions default to exit',
  login:'Configure credentials',config:'View or update provider settings',theme:'[name] View or set UI theme',
  vim:'[on|off] View or toggle vim input mode',debug:'[filter] Toggle or inspect diagnostics',
  init:'Create CLAUDE.md',memory:'Show loaded instructions',diff:'Show tracked file changes',
  rewind:'[N] Restore N turns and files',clear:'Clear conversation',history:'Show recent prompts',
  branches:'List project sessions and forks',resume:'[id|name] List or resume a saved session',
  rename:'<name> Set current session name',fork:'Continue in a new session',
  'export':'[path.md|path.json] Save a redacted transcript',copy:'[N] Copy Nth-last response to clipboard',
  'add-dir':'<path> Add an accessible root directory',cd:'<path> Change active working directory',
  mcp:'[resources|prompts [server] | read server URI] Browse MCP servers',hooks:'List configured hooks',
  agents:'List agents',skills:'List custom commands and skills',
  plugin:'[list|enable|disable|validate|init|install|uninstall|reload] Manage plugins',
  'reload-plugins':'Reload plugins, skills, agents, hooks, and MCP servers',
  todos:'Show tracked todo items',tasks:'Show background jobs, tasks, teammates, and schedules',
  loop:'[interval] <prompt> Schedule recurring prompt or immediate loop turn',
  schedule:'[list|delete <id>] Inspect or cancel scheduled cron tasks',
  btw:'<question> Ask an ephemeral side question without mutating history',
  'code-review':'[--base <branch> | --stack] Review current branch changes or a stack',
  'claude-api':'Review API migration to Claude 5.6',new:'Start a fresh conversation',goal:'[text|clear] Show, start or stop a goal (8000 characters)',
  review:'[target] Built-in skill: thorough code review',
  'security-review':'[target] Built-in skill: security audit',
  simplify:'[target] Built-in skill: simplify and clean up changes',
  verify:'[target] Built-in skill: run verification checks',
  batch:'<instruction> Built-in skill: batched parallel edits',
  compact:'[focus] Summarize conversation using the model',
  retry:'Retry a recently interrupted prompt',exit:'Leave the session',quit:'Leave the session'
}
export function panel(skills:Map<string,any>){
  const names=[...new Set([...Object.keys(commands),...skills.keys()])].map(n=>'/'+n)
  const help=[...Object.entries(commands).map(([key,v])=>'/'+key+'  '+v),
    ...[...skills.keys()].filter(k=>!Object.hasOwn(commands,k)).map(k=>'/'+k+' [args]  Custom skill'),
    '↑/↓ history and draft • Tab completes /commands and @files • Enter sends pasted text',
    'Shift+↑/↓ or Ctrl+X then =/- changes effort • Ctrl+X Ctrl+K stops agents',
    'Ctrl+X then D denies a pending tool and continues • Ctrl+C interrupts, twice when idle exits • !command runs locally • say /text sends literal text'].join('\n')
  function suggest(cmd:string){
    function distance(name:string){
      const row=Array.from({length:name.length+1},(_,i)=>i)
      for(const c of cmd.slice(0,100)){
        let last=row[0]++
        for(let j=1;j<row.length;j++){
          const old=row[j]
          row[j]=Math.min(old+1,row[j-1]+1,last+Number(c!==name[j-1]))
          last=old
        }
      }
      return row.at(-1)!
    }
    const best=names.map(n=>[n,distance(n)] as const).sort((a,b)=>a[1]-b[1])[0][0]
    return 'Unknown command '+cmd+'. Did you mean '+best+'? Use say '+cmd+' to send it as text.'
  }
  return {help,suggest,names}
}

export function complete(line:string,cwd:string,names:string[]):[string[],string]{
  if(/^\/\S*$/.test(line))return [names.filter(n=>n.startsWith(line)),line]
  const m=line.match(/(?:^|\s)(@(?:"[^"]*|[^\s"]*))$/)
  if(!m)return [[],line]
  const prefix=m[1].slice(1).replace(/^"/,'').replaceAll('\\','/')
  const dir=prefix.slice(0,prefix.lastIndexOf('/')+1)
  try{
    const folder=canonical(path.resolve(cwd,dir))
    if(!inside(cwd,folder)||inside(path.join(cwd,'.clone'),folder))return [[],m[1]]
    const hits=fs.readdirSync(folder,{withFileTypes:true})
      .filter(e=>!e.isSymbolicLink()&&!/^(?:\.clone|\.git)$/i.test(e.name)&&!/["\x00-\x1f]/.test(e.name))
      .map(e=>dir+e.name+(e.isDirectory()?'/':'')).filter(v=>v.startsWith(prefix))
      .map(v=>/\s/.test(v)?'@"'+v+(v.endsWith('/')?'':'"'):'@'+v)
    return [hits,m[1]]
  }catch{return [[],m[1]]}
}

// Parse markers before readline sees any embedded Enter keys, including split
// markers and CRLF split across input buffers. An incomplete paste never runs.
export function pasteDecoder(keys:(s:string)=>void,insert:(s:string)=>void){
  const start='\x1b[200~',end='\x1b[201~'
  let pending='',inside=false,body=''
  return (chunk:string)=>{
    pending+=chunk
    while(pending){
      const marker=inside?end:start
      const i=pending.indexOf(marker)
      if(i<0){
        let tail=marker.length-1
        while(tail&&!pending.endsWith(marker.slice(0,tail)))tail--
        const part=pending.slice(0,pending.length-tail)
        if(inside)body+=part
        else if(part)keys(part)
        pending=pending.slice(part.length)
        return
      }
      const part=pending.slice(0,i)
      pending=pending.slice(i+marker.length)
      if(inside){insert((body+part).replace(/\r\n?/g,'\n'));body=''}
      else if(part)keys(part)
      inside=!inside
    }
  }
}

// Some Windows hosts consume bracketed paste markers before libuv sees them.
// Wait briefly for split CRLF or more lines. Only a real console gets this
// fallback. Pipes must keep their existing per-line protocol.
export function consoleKeys(keys:(s:string)=>void,insert:(s:string)=>void,queued=()=>false){
  let pending='',timer:ReturnType<typeof setTimeout>|undefined
  function flush(){
    clearTimeout(timer)
    const value=pending
    pending=''
    const normalized=value.replace(/\r\n?/g,'\n')
    if(queued()&&/^\/(?:clear|new)[ \t]*\n\S[^\n]*\n$/.test(normalized))keys(normalized.replaceAll('\n','\r'))
    else if(/\n[\s\S]/.test(normalized))insert(normalized)
    else if(value)keys(value.replace(/\r\n/g,'\r'))
  }
  function feed(chunk:string){
    if(chunk.includes('\x03')){
      clearTimeout(timer);pending=''
      keys(chunk.slice(chunk.indexOf('\x03')))
      return
    }
    if(!pending&&!/[\r\n]/.test(chunk)){keys(chunk);return}
    pending+=chunk
    clearTimeout(timer)
    timer=setTimeout(flush,25)
  }
  return {feed,flush,close(){clearTimeout(timer);pending=''}}
}

export function terminalInput(cwd:string,names:string[],interrupt:()=>void,input:any=process.stdin,output:any=process.stdout,shortcut?:(step:number)=>string){
  const raw=new PassThrough(),dummy=new PassThrough()
  // The legacy wrapper disables editing on TERM=dumb, including real ConPTY.
  const rl=createInterface({input:dummy,output,terminal:true,historySize:200})
  let approval=false,chord=false
  let entered:string|undefined
  const history:string[]=[]
  let index=-1,draft='',closed=false,remember=false
  let pending:((value?:string)=>void)|undefined
  const queued:string[]=[]
  const replace=(value:string,cursor=value.length)=>{
    rl.line=value
    rl.cursor=cursor
    if(process.env.TERM==='dumb')output.write('\r\x1b[2K'+rl.getPrompt()+value)
    else rl.prompt(true)
  }
  rl.on('history',h=>h.splice(0)) // Never put approval input or secrets into readline history.
  rl.on('line',value=>{
    value=entered??value
    entered=undefined
    index=-1;draft=''
    if(pending)pending(value)
    else queued.push(value)
  })
  rl.on('SIGINT',interrupt)
  emitKeypressEvents(raw)
  raw.on('keypress',(str,key)=>{
    if(!key||closed)return
    if(shortcut&&!approval){
      if(key.ctrl&&key.name==='x'){chord=true;return}
      const step=chord&&key.ctrl&&key.name==='k'?0:chord&&str==='='||key.shift&&key.name==='up'?1:
        chord&&str==='-'||key.shift&&key.name==='down'?-1:undefined
      chord=false
      if(step!==undefined){
        output.write('\r\n'+shortcut(step)+'\r\n')
        if(pending)replace(rl.line,rl.cursor)
        return
      }
    }
    if(approval&&pending){
      if(key.ctrl&&key.name==='x'){chord=true;return}
      const deny=chord&&key.name==='d'&&!key.ctrl&&!key.meta
      chord=false
      if(deny){rl.line='';rl.cursor=0;output.write('Denied\n');pending('n User declined. Continue without this action.');return}
    }
    if(key.name==='return'||key.name==='enter'){
      // Node's history manager can reverse embedded lines. Capture the draft
      // before submission and let readline commit only an empty placeholder.
      entered=rl.line
      rl.line='';rl.cursor=0
      rl.write(str,key)
    }else if(key.name==='tab'&&remember){
      const [hits,word]=complete(rl.line.slice(0,rl.cursor),cwd,names)
      if(hits.length===1){
        const start=rl.cursor-word.length
        replace(rl.line.slice(0,start)+hits[0]+rl.line.slice(rl.cursor),start+hits[0].length)
      }else if(hits.length){
        output.write('\r\n'+hits.slice(0,30).join('  ')+'\r\n')
        replace(rl.line,rl.cursor)
      }
    }else if(key.name==='up'||key.name==='down'){
      if(!remember)return
      if(index<0)draft=rl.line
      index=Math.max(-1,Math.min(history.length-1,index+(key.name==='up'?1:-1)))
      replace(index<0?draft:history[index])
    }else rl.write(str,key)
  })
  const insert=(v:string)=>{
    // Keep tabs and line breaks, but never emit terminal control sequences.
    v=v.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'')
    replace(rl.line.slice(0,rl.cursor)+v+rl.line.slice(rl.cursor),rl.cursor+v.length)
  }
  const keys=(v:string)=>{raw.write(v)}
  const burst=process.platform==='win32'&&input===process.stdin&&isatty(0)?consoleKeys(keys,insert,()=>!pending&&!rl.line):undefined
  const feed=pasteDecoder(burst?.feed??keys,v=>{burst?.flush();insert(v)})
  const wasRaw=!!input.isRaw
  function close(){
    if(closed)return
    closed=true
    pending?.()
    burst?.close()
    input.off('data',feed).off('end',close)
    input.setRawMode(wasRaw)
    input.pause()
    output.write('\x1b[?2004l\x1b[?25h')
    raw.destroy();rl.close()
  }
  rl.on('close',close)
  input.setRawMode(true)
  output.write('\x1b[?2004h')
  input.setEncoding('utf8').on('data',feed).once('end',close)
  function question(label:string,signal:AbortSignal,main=false,review=false){
    if(pending)throw Error('Another prompt is active')
    approval=review;chord=false
    remember=main
    return new Promise<string>((resolve,reject)=>{
      const abort=()=>{replace('');pending?.()}
      pending=value=>{
        signal.removeEventListener('abort',abort)
        pending=undefined
        approval=false;chord=false;remember=false
        if(value===undefined)return reject(signal.reason??Error('End of input'))
        if(main&&value.trim()&&redact(value)===value&&!/(?:^\s*\/(?:login|config)\b|api[_-]?key|authorization|bearer\s|sk-)/im.test(value)&&value!==history[0]){
          history.unshift(value)
          if(history.length>200)history.pop()
        }
        resolve(value)
      }
      if(queued.length&&!review)return pending(queued.shift())
      if(closed||signal.aborted)return pending()
      signal.addEventListener('abort',abort,{once:true})
      rl.setPrompt(review?label+'[Ctrl+X D] deny and continue ':label);rl.prompt(true)
    })
  }
  function scheduled(value:string){
    if(closed||!remember||!pending||rl.line||queued.length)return false
    output.write('\r\n')
    pending(value)
    return true
  }
  return {scheduled,question,close,refresh:()=>rl.prompt(true)}
}
