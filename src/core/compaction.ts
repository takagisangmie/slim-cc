import {labels,template,type Message} from './shared.ts'
import {noReplay} from '../providers/transport.ts'

export const keepToolUses=12
export const reserve=(n:number)=>Math.min(n,20000)
const off=(key:string)=>['1','true','yes','on'].includes(String(process.env[key]||'').toLowerCase())
export function threshold(W:number,compactAtMost=Infinity,p=Number(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)){
  const t0=Math.min(W-13000,compactAtMost)
  return p>0&&p<=100?Math.min(t0,Math.floor(W*p/100)):t0
}
export function micro(messages:Message[],keep=keepToolUses){
  const ids=messages.flatMap(m=>m.content.filter(b=>b.type==='tool_use').map(b=>b.id))
  const old=new Set(ids.slice(0,Math.max(0,ids.length-keep)))
  return messages.map(m=>({...m,content:m.content.map(b=>b.type==='tool_result'&&old.has(b.tool_use_id)?{...b,content:'[cleared]'}:b)}))
}
// micro() has already copied the message arrays. Keep tool results before the instruction.
export function summaryMessages(history:Message[],focus:string){
  const instruction=template('summary.md')+(focus?'\nSummary focus requested by the user: '+focus:'')+
    '\nReturn only the handoff as plain text. Do not call tools or continue the task.'
  const block={type:'text' as const,text:instruction}
  const last=history.at(-1)
  if(last?.role==='user')last.content.push(block)
  else history.push({role:'user',content:[block]})
  return history
}
export class Compactor {
  consecutiveFailures=0
  consecutiveRapidRefills=0
  last=-Infinity
  async run(messages:Message[],turn:number,summarize:Function,manual=false){
    if(off('DISABLE_COMPACT')||(!manual&&off('DISABLE_AUTO_COMPACT')))return messages
    if(!manual&&this.consecutiveFailures>=3)return messages
    if(!manual&&turn-this.last<3&&this.consecutiveRapidRefills>=2){
      this.consecutiveRapidRefills++
      throw Error('rapid_refill_breaker: autocompact_thrashing')
    }
    try{
      const text=await summarize(micro(messages))
      if(!text?.trim())throw Error('empty_summary')
      this.consecutiveFailures=0
      this.consecutiveRapidRefills=!manual&&turn-this.last<3?this.consecutiveRapidRefills+1:0
      this.last=turn
      const summary:Message={role:'user',content:[{type:'text',text:labels.summary+'\n'+text}]}
      const last=messages.at(-1)
      return last?.role==='user'&&!last.content.some(b=>b.type==='tool_result')?[summary,last]:[summary]
    }catch(e:any){
      if(manual||noReplay(e)||e.name==='AbortError'||e.message==='model_blocked'||e.message==='max_budget_usd')throw e
      this.consecutiveFailures++
      return messages
    }
  }
}
