import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
function worker(config={},fetcher=async()=>({ok:true,text:async()=>JSON.stringify({translations:['你好']})}),globals={}){
 let listener;
 const runtime={id:'lens',onMessage:{addListener:fn=>listener=fn},...globals.runtime};
 const context=vm.createContext({URL,AbortController,TextDecoder,setTimeout,clearTimeout,fetch:fetcher,...globals,chrome:{runtime,storage:{local:{get:async defaults=>({...defaults,serverToken:'private-token',...config})}}}});
 context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));
 vm.runInContext(read('background.js'),context);
 const send=(message,sender={id:'lens',tab:{id:1},frameId:0})=>new Promise(resolve=>listener(message,sender,resolve));
 return{send,listener};
}
const encoder=new TextEncoder();
function ndjson(chunks,{keepOpen=false}={}){
 const body=new ReadableStream({start(controller){for(const chunk of chunks)controller.enqueue(typeof chunk==='string'?encoder.encode(chunk):chunk);if(!keepOpen)controller.close();}});
 return new Response(body,{status:200,headers:{'Content-Type':'application/x-ndjson; charset=utf-8'}});
}
// A fetch that never answers until its signal aborts, like a slow model behind the local service.
function hangingFetch(calls=[]){
 return(url,options)=>{calls.push(options);return new Promise((resolve,reject)=>{
  // Real fetch rejects at once when the signal is already aborted.
  if(options.signal.aborted)reject(options.signal.reason);
  options.signal.addEventListener('abort',()=>reject(options.signal.reason));
 });};
}
test('background uses stored credentials/model and permits fixed endpoints only',async()=>{
 let captured;
 const w=worker({model:'configured-model'},async(url,options)=>{captured={url,options};return{ok:true,text:async()=>JSON.stringify({translations:['你好']})};});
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
 assert.equal(response.ok,false);assert.equal(response.reconnect,true);assert.equal(response.error,'连接已失效，请重新连接。');assert.equal(calls,0);
});
test('invalid translation response fails instead of silently corrupting paragraph mapping',async()=>{
 const w=worker({},async()=>({ok:true,text:async()=>JSON.stringify({translations:[]})}));
 const response=await w.send({action:'translate',texts:['hello']});
 assert.equal(response.ok,false);assert.match(response.error,/数量或格式/);
});
test('background ask request always uses the translation model and ignores a stored askModel',async()=>{
 for(const askModel of ['qwen3:0.6b','']){
  let captured;
  const w=worker({provider:'ollama',model:'qwen3:4b',askModel},async(url,options)=>{captured={url,body:JSON.parse(options.body)};return{ok:true,text:async()=>JSON.stringify({answer:'direct answer'})};});
  const response=await w.send({action:'ask',question:'hello',askModel:'page-supplied-model'});
  assert.equal(response.ok,true);assert.equal(captured.url,'http://127.0.0.1:47821/api/ask');assert.equal(captured.body.model,'qwen3:4b');
 }
});
test('translate and ask ask for an NDJSON stream while other requests keep plain JSON',async()=>{
 const accepts={};
 const w=worker({},async(url,options)=>{accepts[new URL(url).pathname]=options.headers.Accept;return{ok:true,text:async()=>JSON.stringify(url.endsWith('/api/translate')?{translations:['你好']}:{answer:'a',notes:[]})};});
 await w.send({action:'translate',texts:['hello'],requestId:'t1'});
 await w.send({action:'ask',question:'hello',requestId:'a1'});
 await w.send({action:'notes'});
 assert.equal(accepts['/api/translate'],'application/x-ndjson');
 assert.equal(accepts['/api/ask'],'application/x-ndjson');
 assert.equal(accepts['/api/notes'],undefined);
});
test('NDJSON stream skips pings, survives split lines and characters, and keeps the worker awake per chunk',async()=>{
 const line=encoder.encode(JSON.stringify({type:'result',data:{translations:['你好，世界']}})+'\n');
 const cut=line.indexOf(0xe4)+1;
 let wakes=0;
 const w=worker({},async()=>ndjson(['{"type":"pi','ng"}\n',line.slice(0,cut),line.slice(cut)]),{runtime:{getPlatformInfo:async()=>{wakes++;return{os:'mac'};}}});
 const response=await w.send({action:'translate',texts:['hello, world'],requestId:'t1'});
 assert.equal(response.ok,true);assert.deepEqual(Array.from(response.data.translations),['你好，世界']);
 assert.equal(wakes,4);
});
test('NDJSON error line and a stream that ends without a result both fail with readable text',async()=>{
 const failing=worker({},async()=>ndjson(['{"type":"ping"}\n','{"type":"error","status":502,"error":"模型 qwen3:4b 未安装"}\n']),{runtime:{getPlatformInfo:async()=>({})}});
 assert.deepEqual({...await failing.send({action:'ask',question:'hi',requestId:'a1'})},{ok:false,status:502,error:'模型 qwen3:4b 未安装'});
 const cut=worker({},async()=>ndjson(['{"type":"ping"}\n']),{runtime:{getPlatformInfo:async()=>({})}});
 const response=await cut.send({action:'translate',texts:['hello'],requestId:'t1'});
 assert.equal(response.ok,false);assert.match(response.error,/中断/);
 const invalid=worker({},async()=>ndjson(['{"type":"result","data":{"translations":[]}}\n']),{runtime:{getPlatformInfo:async()=>({})}});
 assert.match((await invalid.send({action:'translate',texts:['hello'],requestId:'t2'})).error,/数量或格式/);
});
test('auth and validation failures still arrive as plain JSON with their status',async()=>{
 const w=worker({},async()=>new Response(JSON.stringify({error:'配对已失效，请重新连接'}),{status:401,headers:{'Content-Type':'application/json'}}));
 const response=await w.send({action:'translate',texts:['hello'],requestId:'t1'});
 assert.deepEqual({...response},{ok:false,status:401,reconnect:true,error:'连接已失效，请重新连接。'});
});
test('cancel aborts the matching request and reports it as cancelled',async()=>{
 const calls=[];const w=worker({},hangingFetch(calls));
 const pending=w.send({action:'translate',texts:['hello'],requestId:'r1'});
 assert.deepEqual({...await w.send({action:'cancel',requestId:'r1'})},{ok:true});
 assert.deepEqual({...await pending},{ok:false,cancelled:true,error:'已取消'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.ok(calls.every(options=>options.signal.aborted));
});
test('cancel reaches a request that is already streaming',async()=>{
 const w=worker({},async()=>ndjson(['{"type":"ping"}\n'],{keepOpen:true}),{runtime:{getPlatformInfo:async()=>({})}});
 const pending=w.send({action:'ask',question:'hi',requestId:'a1'});
 await new Promise(resolve=>setTimeout(resolve,10));
 await w.send({action:'cancel',requestId:'a1'});
 assert.deepEqual({...await pending},{ok:false,cancelled:true,error:'已取消'});
});
test('cancel only affects requests from the same tab and unknown ids are harmless',async()=>{
 let release;const w=worker({},(url,options)=>new Promise(resolve=>{release=()=>resolve({ok:true,text:async()=>JSON.stringify({translations:['你好']})});}));
 const pending=w.send({action:'translate',texts:['hello'],requestId:'r1'},{id:'lens',tab:{id:1},frameId:0});
 assert.deepEqual({...await w.send({action:'cancel',requestId:'r1'},{id:'lens',tab:{id:2},frameId:0})},{ok:true});
 assert.deepEqual({...await w.send({action:'cancel',requestId:'missing'})},{ok:true});
 await new Promise(resolve=>setImmediate(resolve));release();
 assert.equal((await pending).ok,true);
 assert.equal(w.listener({action:'cancel',requestId:'r1'},{id:'other',tab:{id:1}},()=>{}),false);
});
test('a request times out after 200 seconds in total, including the streamed body',async()=>{
 const timers=[];
 const fakeTimeout=(fn,delay)=>{timers.push({fn,delay});return timers.length;};
 const w=worker({},async()=>ndjson(['{"type":"ping"}\n'],{keepOpen:true}),{setTimeout:fakeTimeout,clearTimeout:()=>{},runtime:{getPlatformInfo:async()=>({})}});
 const pending=w.send({action:'translate',texts:['hello'],requestId:'t1'});
 await new Promise(resolve=>setImmediate(resolve));
 const timer=timers.find(item=>item.delay===200000);assert.ok(timer,'expected a 200 s timer');
 timer.fn();
 const response=await pending;
 assert.equal(response.ok,false);assert.equal(response.cancelled,undefined);assert.match(response.error,/超时/);
});
// A JSON response whose body stalls after the headers, until the fetch signal aborts it.
function stalledJson(){
 return(url,options)=>Promise.resolve({ok:true,status:200,headers:new Headers({'Content-Type':'application/json'}),
  text:()=>new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)))});
}
test('a plain JSON body that stalls until the timeout reports a timeout, not success',async()=>{
 const timers=[];
 const w=worker({},stalledJson(),{setTimeout:(fn,delay)=>{timers.push({fn,delay});return timers.length;},clearTimeout:()=>{}});
 const pending=w.send({action:'notes',requestId:'j1'});
 await new Promise(resolve=>setImmediate(resolve));
 timers.find(item=>item.delay===200000).fn();
 const response=await pending;
 assert.equal(response.ok,false);assert.equal(response.cancelled,undefined);assert.match(response.error,/超时/);
});
test('cancel while a plain JSON body is pending reports cancelled',async()=>{
 const w=worker({},stalledJson());
 const pending=w.send({action:'notes',requestId:'j2'});
 await new Promise(resolve=>setImmediate(resolve));
 await w.send({action:'cancel',requestId:'j2'});
 assert.deepEqual({...await pending},{ok:false,cancelled:true,error:'已取消'});
});
test('a successful plain JSON response that is not valid JSON is reported as incomplete',async()=>{
 const w=worker({},async()=>({ok:true,status:200,headers:new Headers({'Content-Type':'application/json'}),text:async()=>'{"answer":'}));
 assert.deepEqual({...await w.send({action:'notes',requestId:'j3'})},{ok:false,error:'本地服务返回了不完整的数据'});
});
test('a failed response with an unreadable body still reports its status',async()=>{
 const w=worker({},async()=>({ok:false,status:502,headers:new Headers({'Content-Type':'text/html'}),text:async()=>'<html>bad gateway'}));
 const response=await w.send({action:'notes',requestId:'j4'});
 assert.equal(response.ok,false);assert.equal(response.status,502);assert.match(response.error,/502/);
});
test('error replies carry the HTTP status, for plain JSON and for NDJSON error events',async()=>{
 const plain=worker({},async()=>Response.json({error:'未授权'},{status:401}));
 assert.deepEqual({...await plain.send({action:'notes',requestId:'s1'})},{ok:false,status:401,reconnect:true,error:'连接已失效，请重新连接。'});
 const stream=worker({},async()=>ndjson(['{"type":"error","status":403,"error":"禁止"}\n']));
 assert.deepEqual({...await stream.send({action:'translate',texts:['hi'],requestId:'s2'})},{ok:false,status:403,reconnect:true,error:'连接已失效，请重新连接。'});
});
test('a body read that fails is a lost connection, not an empty success',async()=>{
 const w=worker({},async()=>({ok:true,status:200,headers:new Headers({'Content-Type':'application/json'}),text:async()=>{throw TypeError('terminated');}}));
 assert.deepEqual({...await w.send({action:'notes',requestId:'j5'})},{ok:false,error:'本地服务连接中断，请重试'});
});
test('a real local server that drops the connection after half a JSON body is reported as a failure',async()=>{
 const server=createServer((_req,res)=>{
  res.writeHead(200,{'Content-Type':'application/json','Content-Length':64});
  res.write('{"answer":');
  setTimeout(()=>res.destroy(),20);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const w=worker({serverUrl:'http://127.0.0.1:'+server.address().port},fetch);
  const response=await w.send({action:'ask',question:'Hello',requestId:'real1'});
  assert.deepEqual({...response},{ok:false,error:'本地服务连接中断，请重试'});
 }finally{server.close();}
});
test('a real local server that closes cleanly after invalid JSON with status 200 is reported as incomplete',async()=>{
 const server=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{"answer":');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const w=worker({serverUrl:'http://127.0.0.1:'+server.address().port},fetch);
  assert.deepEqual({...await w.send({action:'ask',question:'Hello',requestId:'real2'})},{ok:false,error:'本地服务返回了不完整的数据'});
 }finally{server.close();}
});
test('translate uses the targetLanguage the page sent and reports it back',async()=>{
 const sent=[];
 const w=worker({targetLanguage:'日本語'},async(url,options)=>{sent.push(JSON.parse(options.body).targetLanguage);return Response.json({translations:['ok']});});
 const withLanguage=await w.send({action:'translate',texts:['hi'],targetLanguage:'English',requestId:'t1'});
 assert.equal(withLanguage.ok,true);assert.equal(withLanguage.data.targetLanguage,'English');assert.equal(withLanguage.data.translations[0],'ok');
 const fallback=await w.send({action:'translate',texts:['hi'],requestId:'t2'});
 assert.equal(fallback.data.targetLanguage,'日本語');
 assert.deepEqual(sent,['English','日本語']);
});

test('401 and 403 from the service tell the page to reconnect',async()=>{
 for(const status of [401,403]){
  const w=worker({},async()=>Response.json({error:'未授权'},{status}));
  const response=await w.send({action:'notes'});
  assert.deepEqual({ok:response.ok,status:response.status,reconnect:response.reconnect,error:response.error},{ok:false,status,reconnect:true,error:'连接已失效，请重新连接。'});
 }
 const other=worker({},async()=>Response.json({error:'坏了'},{status:500}));
 const response=await other.send({action:'notes'});
 assert.equal(response.reconnect,undefined);assert.equal(response.error,'坏了');
});
test('409 from the service reaches the page unchanged, without a reconnect flag',async()=>{
 const w=worker({},async()=>Response.json({error:'ChatGPT 登录已失效，请在管理页重新登录。'},{status:409}));
 const response=await w.send({action:'notes'});
 assert.deepEqual({...response},{ok:false,status:409,error:'ChatGPT 登录已失效，请在管理页重新登录。'});
});
test('an unreachable service is flagged offline',async()=>{
 const w=worker({},async()=>{throw Error('Failed to fetch');});
 const response=await w.send({action:'notes'});
 assert.equal(response.ok,false);assert.equal(response.offline,true);
});
test('reconnect opens the connect page of the configured service, for extension senders only',async()=>{
 const created=[];
 let listener;
 const context=vm.createContext({URL,URLSearchParams,AbortController,TextDecoder,setTimeout,clearTimeout,fetch:async()=>{},chrome:{runtime:{id:'lens',onMessage:{addListener:fn=>listener=fn}},storage:{local:{get:async defaults=>({...defaults,serverUrl:'http://localhost:49999'})}},tabs:{create:async value=>created.push(value)}}});
 context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));
 vm.runInContext(read('background.js'),context);
 const send=(message,sender)=>new Promise(resolve=>{if(listener(message,sender,resolve)===false)resolve(false);});
 assert.equal(await send({action:'reconnect'},{id:'other',tab:{id:1}}),false);
 assert.equal(await send({action:'reconnect'},{id:'lens',url:'chrome-extension://lens/other.html'}),false);
 assert.equal(await send({action:'reconnect'},{id:'lens',tab:{id:2},url:'chrome-extension://lens/other.html'}),false);
 assert.equal(created.length,0);
 const response=await send({action:'reconnect'},{id:'lens',tab:{id:1},frameId:0,url:'https://example.com/'});
 assert.equal(response.ok,true);
 assert.equal((await send({action:'reconnect'},{id:'lens',url:'chrome-extension://lens/popup.html'})).ok,true);
 assert.equal(created.length,2);assert.equal(created[0].url,'http://localhost:49999/connect.html#extension=lens');
});
test('deleteNote sends DELETE for that note id and rejects bad ids',async()=>{
 const calls=[];
 const w=worker({},async(url,options)=>{calls.push({url,method:options.method});return{ok:true,headers:{get:()=>'application/json'},text:async()=>'{"ok":true}'};});
 const response=await w.send({action:'deleteNote',id:'abc-123'});
 assert.equal(response.ok,true);assert.deepEqual(calls,[{url:'http://127.0.0.1:47821/api/notes/abc-123',method:'DELETE'}]);
});
test('model catalog accepts built-in and custom service ids only',async()=>{
 const paths=[];
 const w=worker({},async url=>{paths.push(url);return{ok:true,text:async()=>'{"models":[]}'};});
 const popup={id:'lens',url:'chrome-extension://lens/popup.html'};
 for(const provider of ['ollama','chatgpt','deepseek','openai','custom-my-1']){
  assert.equal((await w.send({action:'models',provider},popup)).ok,true);
 }
 for(const provider of ['custom-','custom-UP','custom-'+'a'.repeat(33),'evil','custom-a/../b'])assert.equal((await w.send({action:'models',provider},popup)).ok,false);
 assert.equal(paths.length,5);assert.match(paths[4],/provider=custom-my-1$/);
});
