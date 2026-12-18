import {diff} from 'node:util'

const lines=(s:string)=>s?s.replace(/\r?\n$/,'').split(/\r?\n/):[]
export function changeSummary(before:string,after:string){
  const a=lines(before),b=lines(after)
  let start=0,end=0
  while(start<a.length&&a[start]===b[start])start++
  while(end<Math.min(a.length,b.length)-start&&a.at(-1-end)===b.at(-1-end))end++
  const left=a.slice(start,a.length-end),right=b.slice(start,b.length-end)
  // Bound work for whole-file replacements and bound the response even for a huge line.
  const changes=!left.length&&!right.length?[]:left.length*right.length<=4000000?diff(left,right):
    [...left.map(s=>[1,s] as const),...right.map(s=>[-1,s] as const)]
  const added=changes.filter(([kind])=>kind===-1).length
  const removed=changes.filter(([kind])=>kind===1).length
  const context=[...a.slice(Math.max(0,start-2),start).map(l=>' '+l),
    ...changes.slice(0,16).map(([kind,line])=>(kind===1?'-':kind===-1?'+':' ')+line),
    ...(changes.length>16?['…']:a.slice(a.length-end,a.length-end+2).map(l=>' '+l))]
    .map(l=>l.slice(0,220))
  const first=Math.max(1,start-1)
  const summary='+'+added+'/-'+removed
  return {summary,diff:'@@ -'+first+' +'+first+' @@\n'+context.join('\n'),
    structuredPatch:[{oldStart:first,newStart:first,oldLines:removed,newLines:added,lines:context}]}
}
