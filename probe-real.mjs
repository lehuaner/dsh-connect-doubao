import { streamChat } from './lib/index.js'
import { loadDoubaoCredentials } from './lib/index.js'
const c=loadDoubaoCredentials()
console.log('creds ok:',c.ok)
try{
  const r=await streamChat('查看当前工作目录',{taskMode:true,modelKey:'0',declaredTools:[{type:'function',function:{name:'pwsh',description:'run',parameters:{type:'object',properties:{command:{type:'string'}}}}}]})
  console.log('result:',JSON.stringify({text:r.text?.slice(0,100),uniqueKey:r.uniqueKey,conv:r.conversationId,tools:r.toolCalls?.length}))
}catch(e){console.log('ERROR:',e.code,e.message?.slice(0,200))}
