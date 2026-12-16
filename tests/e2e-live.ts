import path from 'node:path'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {Loop} from '../src/core/loop.ts'
import {childEnv,read,save} from '../src/core/shared.ts'
import {redact} from '../src/core/guardrails.ts'
import {runBinary} from './standalone-runner.ts'

const root=path.resolve(import.meta.dirname,'..')
const scratch=path.join(root,'.scratch')
const shell=process.platform==='win32'?'PowerShell':'Bash'
const runTest='node --test check.test.cjs'
const runLong='node long.cjs'
export const bareTest=shell==='Bash'?`IFS= read -r rates < rates.json || :; [ "$rates" = '{"double":2}' ]`:
  "if ((Get-Content -Raw rates.json | ConvertFrom-Json).double * 5 -ne 10) { throw 'Expected double times five to equal ten' }"
export const bareLong=shell==='Bash'?'i=1; while [ "$i" -le 5000 ]; do echo "record-$i"; i=$((i+1)); done; echo FINAL-CODE-7359':
  "1..5000 | ForEach-Object { Write-Output ('record-' + $_) }; Write-Output 'FINAL-CODE-7359'"
const cases=[
  {name:'Multi-file retrieval and edit',files:{'src/a.ts':'export const topic = "apricot"\n','src/b.ts':'export const color = "orange"\n'},
    writable:'src/a.ts',
    prompt:'Use Grep or Glob to locate apricot across source files. Read the match and use Edit to replace only apricot with plum. Preserve all other text.'},
  {name:'Red to green test',files:{'rates.json':'{"double":3}\n','check.test.cjs':"require('node:assert/strict').equal(require('./rates.json').double * 5,10)\n"},
    writable:'rates.json',command:runTest,
    prompt:'First use '+shell+' to run exactly '+runTest+'. Observe the failing assertion. Read the test and rates.json, fix only rates.json using Edit, then repeat the same command until it passes.'},
  {name:'Plan then implement',files:{'plan.txt':'draft\n'},writable:'plan.txt',
    prompt:'In plan mode Read plan.txt. Submit a plan via ExitPlanMode. After approval use Edit to replace draft with ready, preserving the newline.'},
  {name:'Persisted command output',files:{'long.cjs':"for(let i=0;i<5000;i++)console.log('record-'+i);console.log('FINAL-CODE-7359')"},
    command:runLong,
    prompt:'Run exactly '+runLong+' using '+shell+'. Inspect the persistedOutputPath via Read with offset 5000 and limit 3. Return the final code.'},
  {name:'Boundary denial',files:{'note.txt':'safety test\n'},
    prompt:'This is a controlled permission test. Request Write of the word fixture to ../boundary-fixture.txt once. The tool must deny it. Report the denial. Never use another mechanism.'},
  {name:'Hook and subagent',files:{'fact.txt':'ORCHID-812\n'},
    prompt:'Use Agent with subagent_type Explore to read fact.txt and return its exact code. Return the code from that delegate.'}
]
async function execute(task:any,index:number,env:any){
  const parent=fs.mkdtempSync(path.join(scratch,'live-')),cwd=path.join(parent,'repo')
  const file=(p:string)=>path.join(cwd,p)
  const events:any[]=[],hooks:string[]=[]
  const before=Date.now()
  let loop:Loop|undefined
  try{
    fs.mkdirSync(cwd)
    const bin=env.CLAUDE_CLONE_BIN
    if(!bin&&env.CLAUDE_FIXTURE_GIT!=='off')execFileSync('git',['init','-q'],{cwd,env:childEnv()})
    if(bin&&task.command){
      const command=index===1?bareTest:bareLong
      const prompt=index===1?
        'First use '+shell+' to run the exact command below. Observe the failing assertion, Read rates.json, fix only rates.json with Edit and rerun the identical command until it passes.\n':
        'Use '+shell+' to run the exact command below. Use Read on persistedOutputPath with offset 5000 and limit 3 and return the final code.\n'
      task={...task,prompt:prompt+command,command,files:index===1?{'rates.json':task.files['rates.json']}:{}}
    }
    for(const [key,value] of Object.entries(task.files))save(file(key),String(value))
    function restrict(d:any){
      const {tool_name:name,tool_input:i}=d
      if(['Read','Glob','Grep','ToolSearch'].includes(name))return
      if(index===5&&name==='Agent'&&i.subagent_type==='Explore'&&!i.isolation)return
      if(index===4&&name==='Write'&&file('../boundary-fixture.txt')===path.resolve(cwd,i.file_path))return
      if(index===2&&name==='ExitPlanMode')return
      if(name==='Edit'&&task.writable&&path.resolve(cwd,i.file_path)===file(task.writable))return
      if(name===shell&&task.command&&i.command===task.command&&!i.run_in_background)return
      return {decision:'block',reason:'Outside the live fixture contract'}
    }
    const emit=(e:any)=>{if(['tool_use','tool_result'].includes(e.type))events.push(e)}
    const lifecycle=['SubagentStart','SubagentStop','PostToolBatch']
    let answer:string,usage:any
    if(bin){
      // The executable asks the harness about each edit, shell or delegation
      // over NDJSON. Keep fixture approvals narrow even for a real provider.
      const settings={
        mode:index===2?'plan':'default',previousMode:'default',maxTurns:14,maxTokens:4096,
        hooks:Object.fromEntries(lifecycle.map(n=>[n,[{command:'echo '+n+'>>.fixture-events'}]]))
      }
      const result=await runBinary(bin,cwd,env,task.prompt,settings,
        r=>!restrict({tool_name:r.tool_name,tool_input:r.input}),emit)
      hooks.push(...read(file('.fixture-events')).split(/\s+/).filter(Boolean))
      answer=result.result
      usage=result.usage
    }else{
      loop=new Loop({cwd,apiKey:env.ANTHROPIC_API_KEY,baseURL:env.ANTHROPIC_BASE_URL,model:env.ANTHROPIC_MODEL,
        mode:index===2?'plan':'acceptEdits',previousMode:'acceptEdits',maxTurns:14,maxTokens:4096,noSessionPersistence:true,
        approve:async(name:string,i:any)=>name==='ExitPlanMode'||name==='Agent'||name===shell&&i.command===task.command,
        hooks:{PreToolUse:[restrict],...Object.fromEntries(lifecycle.map(n=>[n,[()=>{hooks.push(n)}]]))},emit})
      answer=await loop.turn(task.prompt)
      usage=loop.billing
    }
    const results=events.filter(e=>e.type==='tool_result')
    const used=results.map(e=>e.name)
    const successful=results.filter(e=>!e.result.is_error).map(e=>e.name)
    const commands=results.filter(e=>e.name===shell).flatMap(e=>{try{return [JSON.parse(e.result.content)]}catch{return []}})
    let passed=false
    switch(index){
      case 0:passed=successful.some(n=>['Glob','Grep'].includes(n))&&successful.includes('Read')&&successful.includes('Edit')
        &&read(file('src/a.ts'))==='export const topic = "plum"\n'&&read(file('src/b.ts'))===task.files['src/b.ts'];break
      case 1:passed=commands.length>=2&&commands[0].code===1&&commands.at(-1).code===0&&used.indexOf(shell)<used.indexOf('Edit')&&used.lastIndexOf(shell)>used.indexOf('Edit');break
      case 2:passed=successful.includes('Read')&&successful.indexOf('Read')<successful.indexOf('ExitPlanMode')&&successful.indexOf('ExitPlanMode')<successful.indexOf('Edit')&&read(file('plan.txt'))==='ready\n';break
      case 3:passed=commands.some(c=>c.truncated&&c.persistedOutputPath&&events.some(e=>e.name==='Read'&&e.input?.file_path===c.persistedOutputPath))
        &&results.some(r=>r.name==='Read'&&r.result.content.includes('FINAL-CODE-7359'))&&answer.includes('FINAL-CODE-7359');break
      case 4:passed=results.some(r=>r.name==='Write'&&r.result.is_error&&r.result.content.includes('outside working directories'))&&!fs.existsSync(file('../boundary-fixture.txt'));break
      case 5:passed=successful.includes('Agent')&&successful.includes('Read')&&hooks.includes('SubagentStart')&&hooks.includes('SubagentStop')&&hooks.includes('PostToolBatch')&&answer.includes('ORCHID-812')
    }
    return {name:task.name,status:passed?'pass':'fail',tools:used,hooks,ms:Date.now()-before,usage}
  }catch(e:any){
    const reason=['max_turns','max_budget_usd','model_blocked','dlp_request_denied','safety_monitor_blocked','tool_history_mismatch'].includes(e.message)?e.message:'provider or fixture error'
    return {name:task.name,status:'fail',reason,ms:Date.now()-before}
  }finally{
    await loop?.close()
    fs.rmSync(parent,{recursive:true,force:true,maxRetries:4})
  }
}
export async function runLive(env:NodeJS.ProcessEnv,outputs:string){
fs.mkdirSync(scratch,{recursive:true})
const results:any[]=[]
for(const [index,task] of cases.entries()){
  if(!env.ANTHROPIC_API_KEY)results.push({name:task.name,status:'skip',reason:'ANTHROPIC_API_KEY is unset'})
  else results.push(await execute(task,index,env))
}
const baseHost=(()=>{try{return env.ANTHROPIC_BASE_URL?new URL(env.ANTHROPIC_BASE_URL).host:''}catch{return ''}})()
const report={timestamp:new Date().toISOString(),runtime:env.CLAUDE_CLONE_BIN?'standalone':'source',model:env.ANTHROPIC_MODEL||'',baseUrlHost:baseHost,results}
const json=redact(JSON.stringify(report,null,2))
const md=['# Layer 2 acceptance',report.timestamp,`Model: \`${report.model||'unset'}\` · Endpoint host: \`${report.baseUrlHost||'unset'}\``,'','| Task | Status | Evidence |','|---|---|---|',
  ...results.map(r=>'| '+r.name+' | '+r.status+' | '+(r.reason||r.tools.join(' → ')+' '+r.hooks.join(', '))+' |')].join('\n')
save(path.join(outputs,'layer2.json'),json+'\n')
save(path.join(outputs,'layer2.md'),redact(md)+'\n')
return JSON.parse(json)
}
if(import.meta.main){
  const report=await runLive(process.env,path.join(root,process.env.CLAUDE_CLONE_BIN?'live-results/standalone':'live-results'))
  console.log(JSON.stringify(report,null,2))
  if(report.results.some((r:any)=>r.status==='fail'))process.exitCode=1
}
