import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {readConfig,save} from '../core/shared.ts'

function parseField(expr:string,min:number,max:number){
  const set=new Set<number>()
  for(const part of expr.split(',')){
    const [range,stepStr]=part.split('/')
    const step=stepStr?Number(stepStr):1
    if(!Number.isInteger(step)||step<1)throw Error('Invalid cron step '+part)
    let lo=min,hi=max
    if(range!=='*'){
      if(range.includes('-')){
        const [a,b]=range.split('-').map(Number)
        if(!Number.isInteger(a)||!Number.isInteger(b)||a<min||b>max||a>b)throw Error('Invalid cron range '+part)
        lo=a;hi=b
      }else{
        const v=Number(range)
        if(!Number.isInteger(v)||v<min||v>max)throw Error('Invalid cron value '+part)
        lo=hi=v
      }
    }
    for(let n=lo;n<=hi;n+=step)set.add(n)
  }
  return set
}
export function parseCron(expr:string){
  const parts=expr.trim().split(/\s+/)
  if(parts.length!==5)throw Error('Invalid cron expression (expected 5 fields)')
  return {
    min:parseField(parts[0],0,59),
    hour:parseField(parts[1],0,23),
    dom:parseField(parts[2],1,31),
    month:parseField(parts[3],1,12),
    dow:parseField(parts[4],0,7),
    wildcardDom:parts[2]==='*',
    wildcardDow:parts[4]==='*'
  }
}
export function nextCronTime(expr:string,from=Date.now()){
  const c=parseCron(expr)
  const d=new Date(from)
  d.setSeconds(0,0)
  d.setMinutes(d.getMinutes()+1)
  for(let i=0;i<525960;i++){
    const dow=d.getDay()
    const dowHit=c.dow.has(dow)||(dow===0&&c.dow.has(7))
    const domHit=c.dom.has(d.getDate())
    const dayHit=(c.wildcardDom&&c.wildcardDow)||(!c.wildcardDom&&!c.wildcardDow?(domHit||dowHit):(c.wildcardDom?dowHit:domHit))
    if(c.month.has(d.getMonth()+1)&&dayHit&&c.hour.has(d.getHours())&&c.min.has(d.getMinutes()))return d.getTime()
    d.setMinutes(d.getMinutes()+1)
  }
  throw Error('No matching cron occurrence within 1 year')
}
export function intervalToCron(spec:string){
  const m=spec.trim().match(/^(\d+)([smhd])$/i)
  if(!m)return
  const n=Number(m[1]),unit=m[2].toLowerCase()
  if(!n)return
  if(unit==='s')return {delayMs:Math.max(1000,n*1000),human:'every '+n+'s'}
  if(unit==='m'){
    if(n<60)return {cron:'*/'+n+' * * * *',delayMs:n*60000,human:'every '+n+'m'}
    const h=Math.max(1,Math.round(n/60))
    return {cron:'0 */'+h+' * * *',delayMs:n*60000,human:'every '+n+'m'}
  }
  if(unit==='h')return {cron:'0 */'+Math.min(23,n)+' * * *',delayMs:n*3600000,human:'every '+n+'h'}
  return {cron:'0 9 */'+Math.min(28,n)+' * *',delayMs:n*86400000,human:'every '+n+'d'}
}
export class Scheduler {
  cwd:string
  jobs=new Map<string,any>()
  timers=new Map<string,any>()
  wakeups=new Map<string,any>()
  onFire?:(job:any)=>void
  constructor(cwd:string,onFire?:(job:any)=>void){this.cwd=cwd;this.onFire=onFire}
  durablePath(){return path.join(this.cwd,'.claude','scheduled_tasks.json')}
  loadDurable(){
    const file=this.durablePath()
    if(!fs.existsSync(file))return [] as any[]
    try{
      const data=readConfig(file,true)
      return Array.isArray(data.tasks)?data.tasks:[]
    }catch{return []}
  }
  saveDurable(tasks:any[]){
    save(this.durablePath(),JSON.stringify({tasks},null,2)+'\n')
  }
  arm(job:any){
    const old=this.timers.get(job.id)
    if(old){clearTimeout(old);this.timers.delete(job.id)}
    if(!job.nextFireAt)return
    const delay=Math.min(0x7fffffff,Math.max(10,job.nextFireAt-Date.now()))
    const timer=setTimeout(()=>{
      this.timers.delete(job.id)
      if(Date.now()<job.nextFireAt){this.arm(job);return}
      this.onFire?.(job)
      if(job.recurring){
        job.nextFireAt=job.intervalMs?Date.now()+job.intervalMs:nextCronTime(job.cron,Date.now())
        if(job.durable)this.saveDurable(this.list().filter(j=>j.durable))
        this.arm(job)
      }else{
        this.delete(job.id)
      }
    },delay)
    timer.unref?.()
    this.timers.set(job.id,timer)
  }
  create(i:any){
    const nextFireAt=i.intervalMs?Date.now()+i.intervalMs:nextCronTime(i.cron)
    const recurring=i.recurring!==false
    const durable=!!i.durable
    const id=randomUUID().slice(0,8)
    const job={id,cron:i.cron,humanSchedule:i.cron,prompt:i.prompt,recurring,durable,nextFireAt,intervalMs:i.intervalMs}
    if(durable){
      const all=this.loadDurable().filter((j:any)=>j.id!==id)
      all.push(job)
      this.saveDurable(all)
    }else this.jobs.set(id,job)
    this.arm(job)
    return {id,cron:i.cron,humanSchedule:job.humanSchedule,recurring,durable,nextFireAt}
  }
  list(){
    const all=[...this.jobs.values(),...this.loadDurable()]
    return all
  }
  delete(id:string){
    const t=this.timers.get(id)
    if(t){clearTimeout(t);this.timers.delete(id)}
    const hadSession=this.jobs.delete(id)
    const durable=this.loadDurable()
    const next=durable.filter((j:any)=>j.id!==id)
    if(next.length!==durable.length)this.saveDurable(next)
    else if(!hadSession&&!this.wakeups.has(id))throw Error('Unknown scheduled task '+id)
    const w=this.wakeups.get(id)
    if(w){clearTimeout(w);this.wakeups.delete(id);return {id,endedLoopWakeup:true}}
    return {id}
  }
  scheduleWakeup(i:any){
    const outsideLoop=![...this.jobs.values()].some(job=>job.prompt===i.prompt)
    if(i.stop){
      const cancelledWakeups=this.wakeups.size
      for(const t of this.wakeups.values())clearTimeout(t)
      this.wakeups.clear()
      return {scheduledFor:Date.now(),clampedDelaySeconds:0,wasClamped:false,stopped:true,cancelledWakeups,outsideLoop}
    }
    const raw=Number(i.delaySeconds??60)
    const clampedDelaySeconds=Math.max(1,Math.min(86400,Number.isFinite(raw)?Math.round(raw):60))
    const wasClamped=clampedDelaySeconds!==raw
    const scheduledFor=Date.now()+clampedDelaySeconds*1000
    if(!i.noop&&i.prompt){
      const id='wake-'+randomUUID().slice(0,8)
      const timer=setTimeout(()=>{
        this.wakeups.delete(id)
        this.onFire?.({id,prompt:i.prompt,reason:i.reason,isWakeup:true})
      },clampedDelaySeconds*1000)
      timer.unref?.()
      this.wakeups.set(id,timer)
    }
    return {scheduledFor,clampedDelaySeconds,wasClamped,outsideLoop}
  }
  close(){
    for(const t of this.timers.values())clearTimeout(t)
    for(const t of this.wakeups.values())clearTimeout(t)
    this.timers.clear()
    this.wakeups.clear()
  }
}
