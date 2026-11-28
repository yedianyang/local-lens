import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
test('changing provider selects matching default and allows ChatGPT catalog loading before validation',async()=>{
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'});
 const w=dom.window;
 w.chrome={storage:{local:{get:async()=>({})}}};
 try{
  w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));await Promise.resolve();
  const form=w.document.querySelector('form');
  for(const [provider,model] of Object.entries({deepseek:'deepseek-chat',openai:'gpt-4.1-mini',ollama:'qwen3:4b',chatgpt:''})){
   form.elements.provider.value=provider;form.elements.provider.dispatchEvent(new w.Event('change'));
   assert.equal(form.elements.model.value,model);
  }
  assert.equal(form.elements.model.placeholder,'翻译模型');assert.equal(form.elements.model.getAttribute('aria-label'),'翻译模型');assert.equal(form.elements.model.required,false);
 }finally{w.close();}
});
function popup(stored={},{responder=()=>new Promise(()=>{}),timers}={}){
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'}),w=dom.window;
 let saved;const writes=[],tabs=[],messages=[];
 w.chrome={
  runtime:{id:'a'.repeat(32),sendMessage:message=>{messages.push(message);return responder(message);}},
  storage:{local:{get:async()=>stored,set:async config=>{saved=config;writes.push(config);}}},
  tabs:{query:async()=>[{url:'chrome://newtab/'}],create:async value=>{tabs.push(value);}}
 };
 if(timers)w.setTimeout=(fn,delay)=>{timers.push({fn,delay});return timers.length;};
 if(timers)w.clearTimeout=()=>{};
 w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
 return{w,dom,writes,tabs,messages,get saved(){return saved;},form:w.document.querySelector('form'),status:()=>w.document.querySelector('#status').textContent};
}
const turn=()=>new Promise(resolve=>setTimeout(resolve,0));
test('first Ollama setup follows translation model and explicit user ask-model choice is saved',async()=>{
 const p=popup();try{
  await Promise.resolve();assert.equal(p.form.elements.model.value,'qwen3:4b');assert.equal(p.form.elements.askModel?.value,'');
  p.form.elements.serverToken.value='paired';await p.form.onsubmit({preventDefault(){}});
  assert.equal(p.saved.askModel,'');assert.equal(p.w.LocalLensCore.requestFor({action:'ask',question:'hello'},p.saved).body.model,'qwen3:4b');
  p.form.elements.askModel.value='qwen3:0.6b';await p.form.onsubmit({preventDefault(){}});
  assert.equal(p.saved.askModel,'qwen3:0.6b');
  assert.equal(p.w.LocalLensCore.requestFor({action:'ask',question:'hello'},p.saved).body.model,'qwen3:0.6b');
  p.form.elements.askModel.value='';await p.form.onsubmit({preventDefault(){}});
  assert.equal(p.saved.askModel,'');assert.equal(p.w.LocalLensCore.requestFor({action:'ask',question:'hello'},p.saved).body.model,'qwen3:4b');
 }finally{p.w.close();}
});
test('existing cloud configuration stays on its configured model and provider switch clears local ask model',async()=>{
 const p=popup({provider:'openai',model:'existing-cloud-model'});try{
  await Promise.resolve();assert.equal(p.form.elements.askModel?.value,'');
  assert.equal(p.w.LocalLensCore.requestFor({action:'ask',question:'hello'},Object.fromEntries(new p.w.FormData(p.form))).body.model,'existing-cloud-model');
  p.form.elements.provider.value='ollama';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));
  assert.equal(p.form.elements.askModel.value,'');
  for(const provider of ['openai','deepseek','chatgpt']){
   p.form.elements.askModel.value='qwen3:0.6b';p.form.elements.provider.value=provider;p.form.elements.provider.dispatchEvent(new p.w.Event('change'));assert.equal(p.form.elements.askModel.value,'');
  }
 }finally{p.w.close();}
});
test('existing Ollama installation and explicit blank ask model keep following their translation model',async()=>{
 for(const stored of [{provider:'ollama',model:'custom-local-model'},{provider:'ollama',model:'custom-local-model',askModel:''}]){
  const p=popup(stored);try{
   await Promise.resolve();assert.equal(p.form.elements.askModel.value,'');
   assert.equal(p.w.LocalLensCore.requestFor({action:'ask',question:'hello'},Object.fromEntries(new p.w.FormData(p.form))).body.model,'custom-local-model');
  }finally{p.w.close();}
 }
});
test('explicitly saved lightweight ask model is preserved when reopening settings',async()=>{
 const p=popup({provider:'ollama',model:'qwen3:4b',askModel:'qwen3:0.6b'});
 try{await Promise.resolve();assert.equal(p.form.elements.askModel.value,'qwen3:0.6b');}finally{p.w.close();}
});
test('without a pairing credential the main action connects instead of opening the reader',async()=>{
 const p=popup();let opened=0;
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await new Promise(resolve=>setTimeout(resolve,0));
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'连接');
  await button.onclick();
  assert.equal(opened,0);assert.equal(p.tabs.length,1);assert.equal(new URL(p.tabs[0].url).pathname,'/connect.html');
 }finally{p.w.close();}
});
test('with a pairing credential the main action translates the page and closes the popup',async()=>{
 const p=popup({serverToken:'paired'});let opened,closed=false;
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{closed=true;};
 try{
  p.w.LocalLensEntry.open=async(chrome,options)=>{opened=options;return{ok:true};};
  await new Promise(resolve=>setTimeout(resolve,0));
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'翻译此页');
  await button.onclick();
  assert.equal(opened.command,'translatePage');assert.equal(p.saved,undefined);assert.equal(closed,true);
 }finally{dispose();}
});
test('save-only control persists unpaired settings without opening reader or consent',async()=>{
 const p=popup();let opened=0;
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;};await new Promise(resolve=>setTimeout(resolve,0));
  const button=p.w.document.querySelector('#save-settings');assert.ok(button);await button.onclick();
  assert.equal(p.saved.model,'qwen3:4b');assert.equal(opened,0);assert.match(p.w.document.querySelector('#status').textContent,/已保存/);
 }finally{p.w.close();}
});
test('connect and save still work while the paired service never answers',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'});
 try{
  await turn();
  await p.w.document.querySelector('#save-settings').onclick();
  assert.match(p.status(),/已保存/);assert.equal(p.saved.serverToken,'paired');
  await p.w.document.querySelector('#connect').onclick();
  assert.equal(p.tabs.length,1);assert.equal(new URL(p.tabs[0].url).pathname,'/connect.html');
 }finally{p.w.close();}
});
test('reading configuration and the model list each give up after 5 seconds',async()=>{
 const timers=[];
 const slowConfig=popup({serverToken:'paired'},{timers});
 try{
  await turn();
  const timer=timers.find(item=>item.delay===5000);assert.ok(timer,'config read needs a 5 s timeout');
  timer.fn();await turn();
  assert.match(slowConfig.w.document.querySelector('#connection-status').textContent,/没有响应/);
 }finally{slowConfig.w.close();}
 const modelTimers=[];
 const slowModels=popup({serverToken:'paired'},{timers:modelTimers,responder:message=>message.action==='config'?Promise.resolve({ok:true,data:{providers:{},oauth:{connected:false}}}):new Promise(()=>{})});
 try{
  await turn();await turn();
  assert.deepEqual(slowModels.messages.map(message=>message.action),['config','models']);
  const timer=modelTimers.filter(item=>item.delay===5000).at(-1);
  timer.fn();await turn();
  assert.match(slowModels.status(),/没有响应/);
 }finally{slowModels.w.close();}
});
test('saving checks the form first and opens collapsed settings that need fixing',async()=>{
 const p=popup();
 try{
  await turn();
  p.form.elements.targetLanguage.value='';
  await p.w.document.querySelector('#save-settings').onclick();
  assert.equal(p.saved,undefined);assert.notEqual(p.status(),'');assert.doesNotMatch(p.status(),/已保存/);
  p.form.elements.targetLanguage.value='简体中文';p.form.elements.serverUrl.value='not a url';
  await p.form.onsubmit({preventDefault(){}});
  assert.equal(p.saved,undefined);assert.equal(p.tabs.length,0);
  assert.equal(p.form.elements.serverUrl.closest('details').open,true);
 }finally{p.w.close();}
});
test('a connection code typed with a new service address in the same save is kept',async()=>{
 const p=popup({serverUrl:'http://127.0.0.1:47821',serverToken:'old-paired'});
 try{
  await turn();
  p.form.elements.serverUrl.value='http://127.0.0.1:49999';p.form.elements.serverToken.value='typed-code';
  await p.w.document.querySelector('#save-settings').onclick();
  assert.equal(p.saved.serverUrl,'http://127.0.0.1:49999');assert.equal(p.saved.serverToken,'typed-code');
  assert.equal(p.form.elements.serverToken.value,'typed-code');
  p.form.elements.serverUrl.value='http://127.0.0.1:47821';
  await p.w.document.querySelector('#save-settings').onclick();
  assert.equal(p.saved.serverToken,'');
 }finally{p.w.close();}
});
const catalog=models=>message=>Promise.resolve({ok:true,data:message.action==='models'?{models}:{providers:{},oauth:{connected:false}}});
test('a saved model missing from the catalog is replaced by the first entry in the form only, never stored automatically',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:catalog([{id:'llama3.2',name:'llama3.2'},{id:'gemma3',name:'gemma3'}])});
 try{
  await turn();await turn();
  assert.equal(p.form.elements.model.value,'llama3.2');
  assert.equal(p.writes.length,0);
 }finally{p.w.close();}
});
test('a hand-picked model is never replaced automatically',async()=>{
 for(const stored of [{model:'my-model',modelPicked:true},{model:'custom-local-model'}]){
  const p=popup({serverToken:'paired',provider:'ollama',...stored},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
  try{await turn();await turn();assert.equal(p.form.elements.model.value,stored.model);assert.equal(p.writes.length,0);}finally{p.w.close();}
 }
});
test('typing a model marks it as picked when saved',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:catalog([{id:'qwen3:4b',name:'qwen3:4b'}])});
 try{
  await turn();await turn();
  p.form.elements.model.value='qwen3:8b';p.form.elements.model.dispatchEvent(new p.w.Event('input'));
  await p.w.document.querySelector('#save-settings').onclick();
  assert.equal(p.saved.model,'qwen3:8b');assert.equal(p.saved.modelPicked,true);
 }finally{p.w.close();}
});
test('switching provider without saving fills the form but does not store a model for the old provider',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:message=>Promise.resolve({ok:true,data:message.action==='models'?{models:message.provider==='ollama'?[{id:'qwen3:4b',name:'qwen3:4b'}]:[{id:'account-model',name:'Account'}]}:{providers:{},oauth:{connected:true}}})});
 try{
  await turn();await turn();
  p.form.elements.provider.value='chatgpt';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));await turn();
  assert.equal(p.form.elements.model.value,'account-model');assert.equal(p.writes.length,0);
 }finally{p.w.close();}
});
test('an empty model field is filled from the catalog in the form without writing storage',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:''},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
 try{await turn();await turn();assert.equal(p.form.elements.model.value,'llama3.2');assert.equal(p.writes.length,0);}finally{p.w.close();}
 const picked=popup({serverToken:'paired',provider:'ollama',model:'',modelPicked:true},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
 try{await turn();await turn();assert.equal(picked.form.elements.model.value,'llama3.2');assert.equal(picked.writes.length,0);}finally{picked.w.close();}
});

test('switching away from a saved hand-picked model and back restores it without writing storage',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'my-local',modelPicked:true},{responder:message=>Promise.resolve({ok:true,data:message.action==='models'?{models:[{id:'llama3.2',name:'llama3.2'}]}:{providers:{openai:{configured:true}},oauth:{connected:false}}})});
 try{
  await turn();await turn();
  p.form.elements.provider.value='openai';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));await turn();await turn();
  assert.equal(p.form.elements.model.value,'llama3.2');
  p.form.elements.provider.value='ollama';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));await turn();await turn();
  assert.equal(p.form.elements.model.value,'my-local');assert.equal(p.writes.length,0);
 }finally{p.w.close();}
});
test('each provider remembers the model last saved for it',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:catalog([])});
 try{
  await turn();await turn();
  p.form.elements.provider.value='openai';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));
  p.form.elements.model.value='gpt-x';p.form.elements.model.dispatchEvent(new p.w.Event('input'));
  await p.w.document.querySelector('#save-settings').onclick();
  p.form.elements.provider.value='ollama';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));
  assert.equal(p.form.elements.model.value,'qwen3:4b');
  p.form.elements.provider.value='openai';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));
  assert.equal(p.form.elements.model.value,'gpt-x');
 }finally{p.w.close();}
});
test('a rejected pairing code (401 or 403) turns the main action back into connect',async()=>{
 for(const status of [401,403]){
  const p=popup({serverToken:'stale'},{responder:()=>Promise.resolve({ok:false,status,error:'未授权'})});
  try{
   await turn();await turn();
   assert.equal(p.w.document.querySelector('#open-reader').textContent,'连接');
  }finally{p.w.close();}
 }
 const other=popup({serverToken:'paired'},{responder:()=>Promise.resolve({ok:false,status:500,error:'坏了'})});
 try{await turn();await turn();assert.equal(other.w.document.querySelector('#open-reader').textContent,'翻译此页');}finally{other.w.close();}
});
test('opening the connect page does not add a redundant status line',async()=>{
 const p=popup();
 try{await turn();await p.w.document.querySelector('#connect').onclick();assert.equal(p.tabs.length,1);assert.equal(p.status(),'');}finally{p.w.close();}
});
// The popup talks to the real background handler, so the status the worker returns is what the popup sees.
function realWorkerPopup(stored,fetcher){
 const dom=new JSDOM(read('popup.html'),{url:'chrome-extension://lens/popup.html',runScripts:'outside-only'}),w=dom.window;
 const state={...stored};const writes=[];
 const local={get:async defaults=>defaults===null?{...state}:{...defaults,...state},set:async data=>{writes.push(data);Object.assign(state,data);}};
 let listener;
 const context=vm.createContext({URL,AbortController,TextDecoder,setTimeout,clearTimeout,fetch:fetcher,chrome:{runtime:{id:'lens',onMessage:{addListener:fn=>listener=fn}},storage:{local}}});
 context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));
 vm.runInContext(read('background.js'),context);
 const send=(message,sender={id:'lens',url:'chrome-extension://lens/popup.html'})=>new Promise(resolve=>listener(message,sender,resolve));
 w.chrome={runtime:{id:'lens',sendMessage:message=>send(message)},storage:{local},tabs:{create:async()=>{}}};
 w.close=()=>{};
 w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
 return{w,state,writes,send};
}
test('popup wired to the real background handler turns 401 and 403 from the service into connect',async()=>{
 for(const status of [401,403]){
  const p=realWorkerPopup({serverToken:'stale'},async()=>Response.json({error:'未授权'},{status}));
  try{
   await turn();await turn();await turn();
   assert.equal(p.w.document.querySelector('#open-reader').textContent,'连接');
  }finally{p.w.close();}
 }
 const other=realWorkerPopup({serverToken:'paired'},async()=>Response.json({error:'坏了'},{status:500}));
 try{await turn();await turn();await turn();assert.equal(other.w.document.querySelector('#open-reader').textContent,'翻译此页');}finally{other.w.close();}
});
test('translating the page requests the model the popup shows, saving an auto-selected model first',async()=>{
 const requested=[];
 const p=realWorkerPopup({serverToken:'paired'},async(url,options)=>{
  const {pathname}=new URL(url);
  if(pathname==='/api/config')return Response.json({providers:{ollama:{configured:true}}});
  if(pathname==='/api/models')return Response.json({models:[{id:'installed-model',name:'Installed'}]});
  requested.push(JSON.parse(options.body).model);
  return Response.json({translations:['Translated']});
 });
 let reply;
 p.w.LocalLensEntry={open:async()=>{reply=await p.send({action:'translate',texts:['Paragraph.']},{id:'lens',tab:{id:1},frameId:0});}};
 try{
  await turn();await turn();await turn();
  assert.equal(p.w.document.querySelector('#active-model').textContent,'installed-model');
  assert.equal(p.state.model,undefined,'auto-selection alone does not write storage');
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(reply.ok,true);assert.deepEqual(requested,['installed-model']);
  assert.equal(p.state.model,'installed-model');
 }finally{p.w.close();}
});
test('translating the page leaves storage alone when the shown model is already the stored one',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'});
 p.w.LocalLensEntry={open:async()=>({ok:true})};
 try{await turn();await p.w.document.querySelector('#open-reader').onclick();assert.equal(p.saved,undefined);}finally{p.w.close();}
});

test('translate this page uses the provider and model shown, even after switching provider without saving',async()=>{
 const stored={serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true};
 const p=popup(stored,{responder:async message=>{
  if(message.action==='config')return{ok:true,data:{providers:{ollama:{configured:true},deepseek:{configured:true}},oauth:{connected:false}}};
  if(message.action==='models')return{ok:true,data:{models:[{id:message.provider==='ollama'?'installed-model':'deepseek-chat'}]}};
  return{ok:true,data:{}};
 }});
 let opened=0;p.w.LocalLensEntry.open=async()=>{opened++;};p.w.close=()=>{};
 try{
  await turn();await turn();
  p.form.elements.provider.value='ollama';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));
  await turn();await turn();
  assert.equal(p.form.elements.model.value,'installed-model');
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(opened,1);
  assert.equal(p.saved.provider,'ollama');assert.equal(p.saved.model,'installed-model');
 }finally{p.w.close();}
});
