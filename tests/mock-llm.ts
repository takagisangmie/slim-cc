import {createServer} from 'node:http'
import {once} from 'node:events'
export const say=(text:string)=>({type:'text',text})
let serial=0
export const use=(name:string,input:any)=>({type:'tool_use',name,input,id:'call_'+(++serial)})
export function message(...content:any[]){
  return {id:'msg',role:'assistant',type:'message',content,usage:{input_tokens:10,output_tokens:2},stop_reason:content.some(b=>b.type==='tool_use')?'tool_use':'end_turn'}
}
export const error=(type:string,status=400)=>({status,error:{type}})
export function frames(msg:any){
  const events:any[]=[{type:'message_start',message:{...msg,usage:{input_tokens:10},content:[]}}]
  for(const [index,b] of msg.content.entries()){
    const key=b.type==='tool_use'?'input':b.type
    const value=key==='input'?JSON.stringify(b.input):b[key]
    events.push({type:'content_block_start',index,content_block:{...b,[key]:key==='input'?{}:''}})
    for(const part of [value.slice(0,2),value.slice(2)]){
      events.push({type:'content_block_delta',index,delta:key==='input'?{type:'input_json_delta',partial_json:part}:{type:key+'_delta',[key]:part}})
    }
    events.push({type:'content_block_stop',index})
  }
  return [...events,{type:'message_delta',delta:{stop_reason:msg.stop_reason},usage:{output_tokens:2}},{type:'message_stop'}]
}
export async function mock(t:any,...script:any[]){
  const requests:any[]=[]
  const server=createServer(async(req,res)=>{
    if(req.method==='GET'){res.writeHead(405);res.end();return}
    let body=''
    req.setEncoding('utf8')
    for await(const b of req)body+=b
    const data=JSON.parse(body)
    requests.push({body:data,url:req.url,headers:req.headers})
    const step=script.shift()
    const m=typeof step==='function'?await step(data):step??error('unexpected_request')
    if(m.disconnect){res.destroy();return}
    if(m.status||m.json||(!m.events&&!data.stream)){
      res.writeHead(m.status||200,{'content-type':'application/json'})
      res.end(JSON.stringify(m.json||m))
    }else{
      res.writeHead(200,{'content-type':'text/event-stream'})
      for(const event of m.events||frames(m)){
        const line=Buffer.from('event: '+event.type+'\r\ndata: '+JSON.stringify(event)+'\r\n\r\n')
        res.write(line.subarray(0,19))
        res.write(line.subarray(19))
      }
      if(m.done)res.write("data: [DONE]\r\n\r\n")
      res.end()
    }
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address() as any
  const baseURL='http://127.0.0.1:'+addr.port+'/provider'
  return {requests,baseURL,apiKey:'mock-local-key',model:'deepseek/deepseek-v4.1-flash',backoffMs:1}
}
