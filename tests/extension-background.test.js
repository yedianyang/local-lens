import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
function worker(config={},fetcher=async()=>({ok:true,json:async()=>({translations:['你好']})})){
 let listener;
 const context=vm.createContext({URL,AbortController,setTimeout,clearTimeout,fetch:fetcher,chrome:{runtime:{id:'lens',onMessage:{addListener:fn=>listener=fn}},storage:{local:{get:async defaults=>({...defaults,serverToken:'private-token',...config})}}}});
 context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));
 vm.runInContext(read('background.js'),context);
 return{send:message=>new Promise(resolve=>listener(message,{id:'lens',tab:{id:1}},resolve)),listener};
}
test('background uses stored credentials/model and permits fixed endpoints only',async()=>{
 let captured;
 const w=worker({model:'configured-model'},async(url,options)=>{captured={url,options};return{ok:true,json:async()=>({translations:['你好']})};});
 const response=await w.send({action:'translate',texts:['hello'],path:'/api/config',serverToken:'page-token',model:'page-model'});
 assert.equal(response.ok,true);assert.equal(captured.url,'http://127.0.0.1:47821/api/translate');
 assert.equal(captured.options.headers.Authorization,'Bearer private-token');
 assert.equal(JSON.parse(captured.options.body).model,'configured-model');
 assert.equal(captured.options.redirect,'error');
 assert.equal(response.data.serverToken,undefined);
 assert.equal(w.listener({action:'config'},{id:'lens'},()=>{}),false);
 assert.equal(w.listener({action:'notes'},{id:'other'},()=>{}),false);
});
test('missing pairing token makes no network request and returns recovery instruction',async()=>{
 let calls=0;const w=worker({serverToken:''},()=>{calls++;});
 const response=await w.send({action:'notes'});
 assert.equal(response.ok,false);assert.match(response.error,/连接本机服务/);assert.equal(calls,0);
});
test('invalid translation response fails instead of silently corrupting paragraph mapping',async()=>{
 const w=worker({},async()=>({ok:true,json:async()=>({translations:[]})}));
 const response=await w.send({action:'translate',texts:['hello']});
 assert.equal(response.ok,false);assert.match(response.error,/数量或格式/);
});
test('background ask request uses explicitly saved ask model and blank reuses translation model',async()=>{
 for(const [askModel,expected] of [['qwen3:0.6b','qwen3:0.6b'],['','qwen3:4b']]){
  let captured;
  const w=worker({provider:'ollama',model:'qwen3:4b',askModel},async(url,options)=>{captured={url,body:JSON.parse(options.body)};return{ok:true,json:async()=>({answer:'direct answer'})};});
  const response=await w.send({action:'ask',question:'hello',askModel:'page-supplied-model'});
  assert.equal(response.ok,true);assert.equal(captured.url,'http://127.0.0.1:47821/api/ask');assert.equal(captured.body.model,expected);
 }
});
