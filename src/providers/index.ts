import {Anthropic} from './anthropic.ts'
import {OpenAICompat} from './openai.ts'
import {OpenAIResponses} from './responses.ts'
import {resolveAuth} from '../core/auth.ts'

export function createProvider(opts:any={}){
  if(typeof opts.provider?.send==='function')return opts.provider
  const auth=opts.auth||resolveAuth(opts)
  const Provider=auth.provider==='responses'?OpenAIResponses:auth.provider==='openai'?OpenAICompat:Anthropic
  return new Provider({...opts,...auth})
}
