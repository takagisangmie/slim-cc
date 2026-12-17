export function palette(format='text',tty=process.stdout.isTTY,env=process.env){
  const enabled=!!tty&&format==='text'&&env.NO_COLOR===undefined
  const paint=(code:number,s:string)=>enabled?'\x1b['+code+'m'+s+'\x1b[0m':s
  return {
    progress:(s:string)=>paint(36,'●')+' '+s,
    summary:(s:string)=>s.replace(/[+-]\d+/g,n=>paint(n[0]==='+'?32:31,n)),
    diff:(s:string)=>s.split('\n').map(line=>line.startsWith('@@')?paint(36,line):
      line.startsWith('+')?paint(32,line):line.startsWith('-')?paint(31,line):line).join('\n')
  }
}

// A busy interrupt never arms the idle exit shortcut.
export function interrupts(cancel:()=>void,exit:()=>void,hint:()=>void){
  let idle=false,armed=false
  return {
    prompt(){idle=true},
    busy(){idle=false;armed=false},
    press(){
      if(!idle){armed=false;cancel()}
      else if(armed)exit()
      else{armed=true;hint()}
    }
  }
}
