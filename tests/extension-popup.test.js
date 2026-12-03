import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
test('changing provider selects matching default and allows ChatGPT catalog loading before validation',async()=>{
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'});
 const w=dom.window;
 // Each catalog lists the provider's default, and the signed-in ChatGPT account lists its own model.
 const listed={deepseek:'deepseek-chat',openai:'gpt-4.1-mini',ollama:'qwen3:4b',chatgpt:'account-model'};
 w.chrome={runtime:{sendMessage:async message=>({ok:true,data:message.action==='models'?{models:[{id:listed[message.provider],name:'m'}]}:{providers:{},oauth:{connected:true}}})},storage:{local:{get:async()=>({serverToken:'paired'}),set:async()=>{}}}};
 try{
  w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));await new Promise(resolve=>setTimeout(resolve,0));
  const form=w.document.querySelector('form');
  for(const [provider,model] of Object.entries(listed)){
   form.elements.provider.value=provider;form.elements.provider.dispatchEvent(new w.Event('change'));
   await new Promise(resolve=>setTimeout(resolve,0));
   assert.equal(form.elements.model.value,model,provider);
  }
  assert.equal(form.elements.model.placeholder,'翻译模型');assert.equal(form.elements.model.getAttribute('aria-label'),'翻译模型');assert.equal(form.elements.model.required,false);
 }finally{w.close();}
});
function popup(stored={},{responder=()=>new Promise(()=>{}),timers}={}){
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'}),w=dom.window;
 let saved,changed;const writes=[],tabs=[],messages=[];
 w.chrome={
  runtime:{id:'a'.repeat(32),sendMessage:message=>{messages.push(message);return responder(message);}},
  storage:{local:{get:async()=>stored,set:async config=>{saved={...saved,...config};writes.push(config);}},onChanged:{addListener:fn=>{changed=fn;}}},
  tabs:{query:async()=>[{url:'chrome://newtab/'}],create:async value=>{tabs.push(value);}}
 };
 if(timers)w.setTimeout=(fn,delay)=>{timers.push({fn,delay});return timers.length;};
 if(timers)w.clearTimeout=()=>{};
 w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
 return{w,dom,writes,tabs,messages,change:(changes,area='local')=>changed(changes,area),get saved(){return saved;},form:w.document.querySelector('form'),status:()=>w.document.querySelector('#status').textContent};
}
const turn=()=>new Promise(resolve=>setTimeout(resolve,0));
const model=(w,value)=>{const input=w.document.querySelector('[name=model]');input.value=value;input.dispatchEvent(new w.Event('change',{bubbles:true}));};
const pickProvider=(w,value)=>{const select=w.document.querySelector('[name=provider]');select.value=value;select.dispatchEvent(new w.Event('change',{bubbles:true}));};
const config=(providers={},oauth={connected:false})=>({ok:true,data:{providers,oauth}});
// JSDOM fires the toggle event itself when open changes.
const openSettings=w=>{w.document.querySelector('#settings-drawer').open=true;};
const catalog=models=>message=>Promise.resolve(message.action==='models'?{ok:true,data:{models}}:config());

test('settings have no save buttons, no ask-model field, no pairing-code field and no connect button',async()=>{
 const p=popup();try{
  await turn();
  const doc=p.w.document;
  for(const selector of ['#save-settings','[name=askModel]','[name=serverToken]','#connect','button[type=submit]'])assert.equal(doc.querySelector(selector),null,selector);
 }finally{p.w.close();}
});
test('every form change is written to storage at once',async()=>{
 const p=popup({serverToken:'paired'},{responder:catalog([{id:'gpt-4.1-mini',name:'gpt-4.1-mini'}])});try{
  await turn();
  model(p.w,'qwen3:8b');await turn();
  assert.equal(p.saved.model,'qwen3:8b');assert.equal(p.saved.modelPicked,true);assert.equal(p.saved.provider,'ollama');
  p.form.elements.targetLanguage.value='English';p.form.elements.targetLanguage.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.saved.targetLanguage,'English');
  pickProvider(p.w,'openai');await turn();
  assert.equal(p.saved.provider,'openai');assert.equal(p.saved.model,'gpt-4.1-mini');
  assert.equal(p.saved.savedModels.ollama.model,'qwen3:8b');
  assert.equal('askModel' in p.saved,false);assert.equal('serverToken' in p.saved,false);
 }finally{p.w.close();}
});
test('an empty target language is not written',async()=>{
 const p=popup({serverToken:'paired',targetLanguage:'简体中文'});try{
  await turn();
  p.form.elements.customLanguage.value='  ';p.form.elements.customLanguage.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.form.elements.targetLanguage.value,'简体中文');
  assert.equal(p.writes.some(write=>'targetLanguage' in write),false);
 }finally{p.w.close();}
});
test('an auto-selected installed model is saved at once',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:catalog([{id:'llama3.2',name:'llama3.2'},{id:'gemma3',name:'gemma3'}])});
 try{
  await turn();openSettings(p.w);await turn();await turn();
  assert.equal(p.form.elements.model.value,'llama3.2');
  assert.equal(p.saved.model,'llama3.2');assert.equal(p.saved.modelPicked,false);
 }finally{p.w.close();}
});
test('a hand-picked model is never replaced automatically',async()=>{
 for(const stored of [{model:'my-model',modelPicked:true},{model:'custom-local-model'}]){
  const p=popup({serverToken:'paired',provider:'ollama',...stored},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
  try{await turn();openSettings(p.w);await turn();await turn();assert.ok(p.messages.some(message=>message.action==='models'));assert.equal(p.form.elements.model.value,stored.model);assert.equal(p.writes.length,0);}finally{p.w.close();}
 }
});
test('an empty model field is filled from the catalog and saved',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:''},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
 try{await turn();openSettings(p.w);await turn();await turn();assert.equal(p.form.elements.model.value,'llama3.2');assert.equal(p.saved.model,'llama3.2');}finally{p.w.close();}
});
test('switching provider and back restores each provider\'s own model',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'my-local',modelPicked:true},{responder:catalog([{id:'gpt-4.1-mini',name:'gpt-4.1-mini'}])});
 try{
  await turn();await turn();
  pickProvider(p.w,'openai');await turn();await turn();model(p.w,'gpt-x');await turn();
  pickProvider(p.w,'ollama');assert.equal(p.form.elements.model.value,'my-local');await turn();
  pickProvider(p.w,'openai');assert.equal(p.form.elements.model.value,'gpt-x');await turn();
  assert.equal(p.saved.provider,'openai');assert.equal(p.saved.model,'gpt-x');
 }finally{p.w.close();}
});
test('the provider list follows the service configuration: configured services, custom ones included',async()=>{
 const providers={ollama:{kind:'ollama',name:'Ollama',configured:true},chatgpt:{kind:'chatgpt',name:'ChatGPT',configured:true},deepseek:{kind:'openai-compatible',name:'DeepSeek',configured:true},openai:{kind:'openai-compatible',name:'OpenAI',configured:false},'custom-router':{kind:'openai-compatible',name:'我的路由',configured:true}};
 const p=popup({serverToken:'paired',provider:'custom-router',model:'m1',modelPicked:true},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[]}}:{ok:true,data:{providers,oauth:{connected:false}}})});
 try{
  const select=p.form.elements.provider;
  const before=Array.from(select.options,option=>option.value);
  assert.deepEqual(before.filter(value=>!value.startsWith('custom-')),['ollama','chatgpt','deepseek','openai']);
  await turn();await turn();
  // ChatGPT is not signed in and OpenAI has no key, so neither is offered.
  assert.deepEqual(Array.from(select.options,option=>option.value),['ollama','deepseek','custom-router']);
  assert.equal(select.options[2].textContent,'我的路由');assert.equal(select.value,'custom-router');
 }finally{p.w.close();}
 const unpaired=popup();
 try{await turn();assert.deepEqual(Array.from(unpaired.form.elements.provider.options,option=>option.value),['ollama','chatgpt','deepseek','openai']);}finally{unpaired.w.close();}
});
test('an unconfigured service shows a sign-in or key action that opens its card on the management page',async()=>{
 const providers={ollama:{configured:true},chatgpt:{configured:false},deepseek:{configured:false},openai:{configured:true},'custom-x':{kind:'openai-compatible',name:'X',configured:false}};
 const responder=message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[{id:'any',name:'any'}]}}:{ok:true,data:{providers,oauth:{connected:false}}});
 // Only the stored service can be unconfigured: the menu offers configured services only.
 for(const [provider,label] of [['chatgpt','登录'],['deepseek','填 Key'],['custom-x','填 Key']]){
  const p=popup({serverToken:'paired',serverUrl:'http://127.0.0.1:49999',provider,model:'m',modelPicked:true},{responder});
  try{
   await turn();await turn();
   const action=p.w.document.querySelector('#provider-action');
   assert.equal(action.hidden,false,provider);assert.equal(action.textContent,label,provider);
   action.click();await turn();
   assert.equal(p.tabs.at(-1).url,'http://127.0.0.1:49999/#provider-'+provider);
   pickProvider(p.w,'openai');await turn();assert.equal(action.hidden,true);
  }finally{p.w.close();}
 }
});
test('a signed-in ChatGPT account needs no action',async()=>{
 const p=popup({serverToken:'paired',provider:'chatgpt',model:''},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[{id:'account-model',name:'Account'}]}}:{ok:true,data:{providers:{chatgpt:{configured:true}},oauth:{connected:true,email:'a@b.c'}}})});
 try{
  await turn();openSettings(p.w);await turn();await turn();
  assert.equal(p.w.document.querySelector('#provider-action').hidden,true);
  assert.match(p.w.document.querySelector('#provider-account').textContent,/a@b\.c/);
  assert.equal(p.form.elements.model.value,'account-model');
 }finally{p.w.close();}
});
test('without a pairing credential the main action connects instead of opening the reader',async()=>{
 const p=popup();let opened=0;
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await turn();
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'连接');
  await button.onclick();
  assert.equal(opened,0);assert.equal(p.tabs.length,1);assert.equal(new URL(p.tabs[0].url).pathname,'/connect.html');
  assert.equal(p.status(),'');
 }finally{p.w.close();}
});
test('with a pairing credential the main action translates the page and closes the popup without writing',async()=>{
 const p=popup({serverToken:'paired',model:'qwen3:4b',modelPicked:true});let opened,closed=false;
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{closed=true;};
 try{
  p.w.LocalLensEntry.open=async(chrome,options)=>{opened=options;return{ok:true};};
  await turn();
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'翻译此页');
  await button.onclick();
  assert.equal(opened.command,'translatePage');assert.equal(p.writes.length,0);assert.equal(closed,true);
 }finally{dispose();}
});
test('pairing finished in another tab refreshes the popup by itself',async()=>{
 const p=popup({},{responder:catalog([])});
 try{
  await turn();
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'连接');
  p.change({serverToken:{newValue:'fresh'}});await turn();await turn();
  assert.equal(button.textContent,'翻译此页');
  assert.ok(p.messages.some(message=>message.action==='config'));
  assert.equal(p.w.document.querySelector('#connection-status').dataset.state,'connected');
  p.change({serverToken:{newValue:'ignored'}},'sync');
 }finally{p.w.close();}
});
test('a service that is not running turns the main action into retry, which checks again',async()=>{
 let alive=false;
 const p=popup({serverToken:'paired'},{responder:message=>Promise.resolve(alive?(message.action==='models'?{ok:true,data:{models:[]}}:config()):{ok:false,offline:true,error:'无法连接本地服务，请启动服务后重试'})});
 try{
  await turn();await turn();
  const button=p.w.document.querySelector('#open-reader');assert.equal(button.textContent,'重试');
  alive=true;await button.onclick();await turn();await turn();
  assert.equal(button.textContent,'翻译此页');assert.equal(p.w.document.querySelector('#connection-status').dataset.state,'connected');
 }finally{p.w.close();}
});
test('a rejected pairing (401, 403 or reconnect flag) turns the main action back into connect',async()=>{
 for(const reply of [{status:401},{status:403},{reconnect:true}]){
  const p=popup({serverToken:'stale'},{responder:()=>Promise.resolve({ok:false,error:'未授权',...reply})});
  try{await turn();await turn();assert.equal(p.w.document.querySelector('#open-reader').textContent,'连接');}finally{p.w.close();}
 }
 const other=popup({serverToken:'paired'},{responder:()=>Promise.resolve({ok:false,status:500,error:'坏了'})});
 try{await turn();await turn();assert.equal(other.w.document.querySelector('#open-reader').textContent,'翻译此页');}finally{other.w.close();}
});
test('old errors are cleared on each reload and each provider switch',async()=>{
 const p=popup({serverToken:'paired'},{responder:catalog([])});
 try{
  await turn();await turn();
  const status=p.w.document.querySelector('#status');
  status.textContent='旧错误';await p.w.document.querySelector('#refresh-models').onclick();await turn();
  assert.equal(status.textContent,'未读取到模型。刷新或手动填写。');
  status.textContent='旧错误';pickProvider(p.w,'openai');
  assert.equal(status.textContent,'');
  status.textContent='旧错误';p.change({serverToken:{newValue:'other'}});await turn();
  assert.doesNotMatch(status.textContent,/旧错误/);
 }finally{p.w.close();}
});
test('the management button opens the saved service address, not text typed but unsaved',async()=>{
 const p=popup({serverToken:'paired',serverUrl:'http://127.0.0.1:49999'});
 try{
  await turn();
  p.form.elements.serverUrl.value='not a url';
  p.w.document.querySelector('#manage').onclick();await turn();
  assert.equal(p.tabs.at(-1).url,'http://127.0.0.1:49999/');
 }finally{p.w.close();}
});
test('a new service address is saved at once and drops the old pairing credential',async()=>{
 const p=popup({serverUrl:'http://127.0.0.1:47821',serverToken:'old-paired'});
 try{
  await turn();
  p.form.elements.serverUrl.value='http://127.0.0.1:49999';p.form.elements.serverUrl.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.saved.serverUrl,'http://127.0.0.1:49999');assert.equal(p.saved.serverToken,'');
  assert.equal(p.w.document.querySelector('#open-reader').textContent,'连接');
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(new URL(p.tabs.at(-1).url).port,'49999');
 }finally{p.w.close();}
 const bad=popup({serverUrl:'http://127.0.0.1:47821',serverToken:'old-paired'});
 try{
  await turn();
  bad.form.elements.serverUrl.value='https://example.com';bad.form.elements.serverUrl.dispatchEvent(new bad.w.Event('change',{bubbles:true}));await turn();
  assert.equal(bad.writes.length,0);assert.notEqual(bad.status(),'');
 }finally{bad.w.close();}
});
test('reading configuration and the model list each give up after 5 seconds',async()=>{
 const timers=[];
 const slowConfig=popup({serverToken:'paired'},{timers});
 try{
  await turn();
  const timer=timers.find(item=>item.delay===5000);assert.ok(timer,'config read needs a 5 s timeout');
  timer.fn();await turn();
  assert.match(slowConfig.w.document.querySelector('#connection-status').textContent,/没有响应/);
  assert.equal(slowConfig.w.document.querySelector('#open-reader').textContent,'重试');
 }finally{slowConfig.w.close();}
 const modelTimers=[];
 const slowModels=popup({serverToken:'paired'},{timers:modelTimers,responder:message=>message.action==='config'?Promise.resolve(config()):new Promise(()=>{})});
 try{
  await turn();await turn();
  assert.deepEqual(slowModels.messages.map(message=>message.action),['config']);
  openSettings(slowModels.w);await turn();
  assert.deepEqual(slowModels.messages.map(message=>message.action),['config','models']);
  const timer=modelTimers.filter(item=>item.delay===5000).at(-1);
  timer.fn();await turn();
  assert.match(slowModels.status(),/没有响应/);
 }finally{slowModels.w.close();}
});
test('settings stay usable while the paired service never answers',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'});
 try{await turn();model(p.w,'qwen3:8b');await turn();assert.equal(p.saved.model,'qwen3:8b');}finally{p.w.close();}
});
// The popup talks to the real background handler, so the status the worker returns is what the popup sees.
function realWorkerPopup(stored,fetcher){
 const dom=new JSDOM(read('popup.html'),{url:'chrome-extension://lens/popup.html',runScripts:'outside-only'}),w=dom.window;
 const state={...stored};const writes=[];
 const local={get:async defaults=>defaults===null?{...state}:{...defaults,...state},set:async data=>{writes.push(data);Object.assign(state,data);}};
 let listener;
 const context=vm.createContext({URL,URLSearchParams,AbortController,TextDecoder,setTimeout,clearTimeout,fetch:fetcher,chrome:{runtime:{id:'lens',onMessage:{addListener:fn=>listener=fn}},storage:{local}}});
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
 const offline=realWorkerPopup({serverToken:'paired'},async()=>{throw TypeError('Failed to fetch');});
 try{await turn();await turn();await turn();assert.equal(offline.w.document.querySelector('#open-reader').textContent,'重试');}finally{offline.w.close();}
});
test('translating the page uses the model the popup confirmed from the catalog and saved',async()=>{
 const requested=[];
 const p=realWorkerPopup({serverToken:'paired'},async(url,options)=>{
  const {pathname}=new URL(url);
  if(pathname==='/api/config')return Response.json({providers:{ollama:{configured:true}},oauth:{connected:false}});
  if(pathname==='/api/models')return Response.json({models:[{id:'installed-model',name:'Installed'}]});
  requested.push(JSON.parse(options.body).model);
  return Response.json({translations:['Translated']});
 });
 let reply;
 p.w.LocalLensEntry={open:async()=>{reply=await p.send({action:'translate',texts:['Paragraph.']},{id:'lens',tab:{id:1},frameId:0});}};
 try{
  await turn();await turn();await turn();
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(p.state.model,'installed-model');
  assert.equal(reply.ok,true);assert.deepEqual(requested,['installed-model']);
 }finally{p.w.close();}
});
test('controls stay disabled and nothing is written until storage has been read',async()=>{
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'}),w=dom.window;const writes=[];
 w.chrome={runtime:{id:'a'.repeat(32),sendMessage:()=>new Promise(()=>{})},storage:{local:{get:async()=>{await gate;return{serverToken:'paired',provider:'deepseek',model:'my-model',modelPicked:true,targetLanguage:'English'};},set:async c=>{writes.push(c);}}},tabs:{create:async()=>{}}};
 try{
  w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
  const form=w.document.querySelector('form');
  for(const name of ['provider','model','targetLanguage','serverUrl'])assert.equal(form.elements[name].disabled,true,name);
  model(w,'typed-early');pickProvider(w,'openai');await turn();
  assert.deepEqual(writes,[]);
  release();await turn();await turn();
  for(const name of ['provider','model','targetLanguage','serverUrl'])assert.equal(form.elements[name].disabled,false,name);
  assert.equal(form.elements.provider.value,'deepseek');assert.equal(form.elements.model.value,'my-model');
  assert.deepEqual(writes,[]);
 }finally{w.close();}
});
test('a model list that arrives after the service address changed is dropped',async()=>{
 const pending=[];
 const p=popup({serverToken:'paired',provider:'ollama',model:'',serverUrl:'http://127.0.0.1:47821'},{responder:message=>message.action==='models'?new Promise(resolve=>pending.push(resolve)):Promise.resolve(config())});
 try{
  await turn();openSettings(p.w);await turn();await turn();
  assert.equal(pending.length,1);
  p.change({serverUrl:{newValue:'http://127.0.0.1:50000'},serverToken:{newValue:'other'}});
  pending[0]({ok:true,data:{models:[{id:'old-service-model',name:'old'}]}});
  await turn();await turn();
  assert.equal(p.form.elements.model.value,'');
  assert.equal(p.writes.some(write=>write.model==='old-service-model'),false);
 }finally{p.w.close();}
});
// Task 1: the catalog is read only when the settings open, on refresh, or when a model must be confirmed.
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
test('the model catalog is read only when needed',async()=>{
 const gate=deferred();
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:message=>message.action==='config'?gate.promise:Promise.resolve({ok:true,data:{models:[{id:'llama3.2',name:'llama3.2'}]}})});
 try{
  await turn();
  for(const name of ['provider','targetLanguage'])assert.equal(p.form.elements[name].disabled,false,name);
  assert.equal(p.w.document.querySelector('#open-reader').textContent,'翻译此页');
  gate.resolve(config({ollama:{kind:'ollama',configured:true}}));await turn();await turn();
  assert.deepEqual(p.messages.map(message=>message.action),['config']);
  openSettings(p.w);await turn();await turn();
  assert.deepEqual(p.messages.map(message=>message.action),['config','models']);
  assert.deepEqual(Array.from(p.w.document.querySelectorAll('#models option'),option=>option.value),['llama3.2']);
 }finally{p.w.close();}
});
test('the first translation confirms and saves the installed model before the reader opens',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[{id:'llama3.2',name:'llama3.2'}]}}:config({ollama:{kind:'ollama',configured:true}}))});
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};let atOpen;
 try{
  p.w.LocalLensEntry.open=async()=>{atOpen={...p.saved};return{ok:true};};
  await turn();await turn();
  assert.equal(p.messages.some(message=>message.action==='models'),false);
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(atOpen.provider,'ollama');assert.equal(atOpen.model,'llama3.2');
  assert.equal(atOpen.savedModels.ollama.catalogBase,'http://127.0.0.1:47821');
 }finally{dispose();}
});
test('a hand-picked model opens the reader while the configuration read is still pending',async()=>{
 const p=popup({serverToken:'paired',provider:'deepseek',model:'my-model',modelPicked:true});
 const dispose=p.w.close.bind(p.w);let closed=false,opened=0;p.w.close=()=>{closed=true;};
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await turn();
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(opened,1);assert.equal(closed,true);
  assert.deepEqual(p.messages.map(message=>message.action),['config']);
 }finally{dispose();}
});
// Task 2: a provider and its model are saved together, and only after the catalog confirmed the model.
const switchProviders={deepseek:{kind:'openai-compatible',name:'DeepSeek',configured:true},'custom-x':{kind:'openai-compatible',name:'X',configured:true},ollama:{kind:'ollama',name:'Ollama',configured:true}};
function switchPopup(models){
 const pending=[];
 const p=popup({serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true,targetLanguage:'简体中文'},{responder:message=>message.action==='models'?(models?Promise.resolve(models(message)):new Promise(resolve=>pending.push(resolve))):Promise.resolve(config(switchProviders))});
 return Object.assign(p,{pending,providerWrites:()=>p.writes.filter(write=>'provider' in write)});
}
test('switching to a first-used service saves the provider only together with its catalog model',async()=>{
 const p=switchPopup();
 try{
  await turn();await turn();
  pickProvider(p.w,'custom-x');await turn();
  assert.equal(p.form.elements.provider.value,'custom-x');
  assert.deepEqual(p.providerWrites(),[]);
  assert.equal(p.pending.length,1);
  p.pending[0]({ok:true,data:{models:[{id:'m1',name:'M1'}]}});await turn();await turn();
  const writes=p.providerWrites();
  assert.equal(writes.length,1);
  assert.equal(writes[0].provider,'custom-x');assert.equal(writes[0].model,'m1');assert.equal(writes[0].modelPicked,false);
  assert.equal(writes[0].savedModels['custom-x'].model,'m1');
 }finally{p.w.close();}
});
test('a failed catalog keeps the new service unsaved and asks for its model; a failed storage write puts the previous service back',async()=>{
 const failed=switchPopup(()=>({ok:false,status:502,error:'模型服务不可用'}));
 try{
  await turn();await turn();
  pickProvider(failed.w,'custom-x');await turn();await turn();await turn();
  assert.equal(failed.form.elements.provider.value,'custom-x');
  assert.deepEqual(failed.providerWrites(),[]);assert.match(failed.status(),/模型服务不可用/);
  assert.equal(failed.w.document.querySelector('#settings-drawer').open,true);
  assert.equal(failed.w.document.activeElement,failed.form.elements.model);
 }finally{failed.w.close();}
 const full=switchPopup(()=>({ok:true,data:{models:[{id:'m1',name:'M1'}]}}));
 try{
  await turn();await turn();
  full.w.chrome.storage.local.set=async()=>{throw Error('存储空间已满');};
  pickProvider(full.w,'custom-x');await turn();await turn();await turn();
  assert.equal(full.form.elements.provider.value,'deepseek');assert.equal(full.form.elements.model.value,'deepseek-chat');
  assert.match(full.status(),/存储空间已满/);
  // Storage still holds DeepSeek, and the reader opens with the menu showing it.
  let opened;full.w.LocalLensEntry.open=async()=>{opened=[full.form.elements.provider.value,full.form.elements.model.value];return{ok:true};};full.w.close=()=>{};
  full.w.chrome.storage.local.set=async()=>{};
  await full.w.document.querySelector('#open-reader').onclick();
  assert.deepEqual(opened,['deepseek','deepseek-chat']);
  assert.equal(full.providerWrites().length,0);
 }finally{full.dom.window.close();}
});
test('the provider menu shows the stored choice first and then only configured services',async()=>{
 const providers={ollama:{kind:'ollama',name:'Ollama',configured:true},chatgpt:{kind:'chatgpt',name:'ChatGPT',configured:true},deepseek:{kind:'openai-compatible',name:'DeepSeek',configured:true},openai:{kind:'openai-compatible',name:'OpenAI',configured:false},'custom-a':{kind:'openai-compatible',name:'A',configured:true},'custom-b':{kind:'openai-compatible',name:'B',configured:false}};
 const gate=deferred();
 const p=popup({serverToken:'paired',provider:'openai',model:'gpt-4.1-mini',modelPicked:true},{responder:message=>message.action==='config'?gate.promise:Promise.resolve({ok:true,data:{models:[{id:'account-model',name:'A'}]}})});
 try{
  await turn();
  const select=p.form.elements.provider;
  assert.equal(select.value,'openai');
  gate.resolve(config(providers,{connected:true,email:'a@b.c'}));await turn();await turn();
  assert.deepEqual(Array.from(select.options,option=>option.value),['ollama','chatgpt','deepseek','openai','custom-a']);
  const action=p.w.document.querySelector('#provider-action');
  assert.equal(action.hidden,false);assert.equal(action.textContent,'填 Key');
  pickProvider(p.w,'chatgpt');await turn();await turn();
  assert.equal(select.value,'chatgpt');assert.equal(action.hidden,true);
  assert.equal(p.saved.provider,'chatgpt');
 }finally{p.w.close();}
});
test('the language menu offers common languages, keeps an old custom value and saves a new one from the settings',async()=>{
 const p=popup({serverToken:'paired',targetLanguage:'Tiếng Việt'});
 try{
  await turn();
  const select=p.form.elements.targetLanguage;
  assert.equal(select.tagName,'SELECT');
  assert.deepEqual(Array.from(select.options,option=>option.value),['简体中文','繁体中文','English','日语','韩语','法语','西班牙语','德语','Tiếng Việt']);
  assert.equal(select.options[2].textContent,'英语');
  assert.equal(select.value,'Tiếng Việt');
  select.value='English';select.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.saved.targetLanguage,'English');
  const other=p.form.elements.customLanguage;
  other.value='  ';other.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.writes.filter(write=>'targetLanguage' in write).length,1);
  other.value='Bahasa Indonesia';other.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  assert.equal(p.saved.targetLanguage,'Bahasa Indonesia');assert.equal(select.value,'Bahasa Indonesia');
 }finally{p.w.close();}
});
test('the popup has no summary line and keeps the model inside the settings',async()=>{
 const p=popup();
 try{
  await turn();
  const doc=p.w.document;
  for(const selector of ['#active-meta','#active-model','#use-chatgpt'])assert.equal(doc.querySelector(selector),null,selector);
  assert.ok(doc.querySelector('#settings-drawer [name=model]'));
  assert.equal(doc.querySelector('#settings-drawer [name=provider]'),null);
  assert.equal(doc.querySelector('#settings-drawer [name=targetLanguage]'),null);
  assert.equal(p.form.elements.provider.getAttribute('aria-label'),'模型服务');
  assert.equal(p.form.elements.provider.value,'ollama');assert.equal(p.form.elements.provider.hasAttribute('aria-describedby'),false);
  pickProvider(p.w,'deepseek');assert.equal(p.form.elements.provider.getAttribute('aria-describedby'),'provider-cloud');await turn();
  assert.equal(p.form.elements.targetLanguage.getAttribute('aria-label'),'目标语言');
 }finally{p.w.close();}
});
test('P2: a failed write after a catalog clears that catalog from the model suggestions',async()=>{
 const p=switchPopup(()=>({ok:true,data:{models:[{id:'m1',name:'M1'}]}}));
 try{
  await turn();await turn();
  p.w.chrome.storage.local.set=async()=>{throw Error('存储空间已满');};
  pickProvider(p.w,'custom-x');await turn();await turn();await turn();
  assert.equal(p.form.elements.provider.value,'deepseek');
  assert.deepEqual(Array.from(p.w.document.querySelectorAll('#models option'),option=>option.value),[]);
 }finally{p.w.close();}
});
test('P6: failed language and address writes show the saved values again, keep the error and can be retried',async()=>{
 const p=popup({serverToken:'paired',serverUrl:'http://127.0.0.1:47821',targetLanguage:'简体中文'},{responder:()=>Promise.resolve(config())});
 try{
  await turn();await turn();
  const original=p.w.chrome.storage.local.set;
  p.w.chrome.storage.local.set=async()=>{throw Error('写入失败');};
  p.form.elements.targetLanguage.value='English';p.form.elements.targetLanguage.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();await turn();
  assert.equal(p.form.elements.targetLanguage.value,'简体中文');assert.match(p.status(),/写入失败/);
  p.form.elements.serverUrl.value='http://127.0.0.1:49999';p.form.elements.serverUrl.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();await turn();await turn();
  assert.equal(p.form.elements.serverUrl.value,'http://127.0.0.1:47821');assert.match(p.status(),/写入失败/);
  p.w.chrome.storage.local.set=original;
  p.form.elements.serverUrl.value='http://127.0.0.1:49999';p.form.elements.serverUrl.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();await turn();
  assert.equal(p.saved.serverUrl,'http://127.0.0.1:49999');
 }finally{p.w.close();}
});
test('P7: an empty catalog for a new service keeps it unsaved, and the model typed next is saved with that service',async()=>{
 const p=switchPopup(()=>({ok:true,data:{models:[]}}));
 try{
  await turn();await turn();
  pickProvider(p.w,'custom-x');await turn();await turn();await turn();
  assert.equal(p.form.elements.provider.value,'custom-x');
  assert.equal(p.status(),'未读取到模型。刷新或手动填写。');assert.deepEqual(p.providerWrites(),[]);
  assert.equal(p.w.document.querySelector('#settings-drawer').open,true);
  assert.equal(p.w.document.activeElement,p.form.elements.model);
  await turn();await turn();
  // Opening the settings for the typed model reads no second catalog and keeps the field usable.
  assert.equal(p.messages.filter(message=>message.action==='models').length,1);
  assert.equal(p.form.elements.model.disabled,false);
  // A blank entry does not bring the other service's model into the field.
  model(p.w,'  ');await turn();
  assert.equal(p.form.elements.model.value,'');assert.deepEqual(p.providerWrites(),[]);
  model(p.w,'my-model');await turn();await turn();
  const writes=p.providerWrites();
  assert.equal(writes.length,1);
  assert.deepEqual([writes[0].provider,writes[0].model,writes[0].modelPicked],['custom-x','my-model',true]);
  assert.notEqual(writes[0].savedModels.deepseek?.model,'my-model');
 }finally{p.w.close();}
});
test('P7: an unpaired switch keeps the new service unsaved and shows that the popup is not connected',async()=>{
 const unpaired=popup({provider:'ollama',model:'qwen3:4b'});
 try{
  await turn();
  pickProvider(unpaired.w,'deepseek');await turn();await turn();
  assert.deepEqual(unpaired.writes,[]);
  assert.equal(unpaired.form.elements.provider.value,'deepseek');
  assert.equal(unpaired.status(),'未连接');
 }finally{unpaired.w.close();}
});
test('with the settings open, a switch to a service whose model was picked before saves even when the optional catalog read fails',async()=>{
 const p=popup({serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true,savedModels:{'custom-x':{model:'x-model',picked:true}}},{responder:message=>Promise.resolve(message.action==='models'?{ok:false,status:502,error:'模型服务不可用'}:config(switchProviders))});
 try{
  await turn();await turn();
  openSettings(p.w);await turn();await turn();await turn();
  pickProvider(p.w,'custom-x');await turn();await turn();await turn();
  assert.deepEqual([p.saved.provider,p.saved.model],['custom-x','x-model']);
  assert.match(p.status(),/模型服务不可用/);
 }finally{p.w.close();}
});
// One task at a time: while a save or a catalog read runs, every control that could start another is locked.
const LOCKED=['[name=provider]','[name=targetLanguage]','[name=customLanguage]','[name=model]','[name=serverUrl]','#refresh-models','#open-reader'];
const lockState=p=>LOCKED.map(selector=>p.w.document.querySelector(selector).disabled);
const assertLocked=(p,locked,label)=>assert.deepEqual(lockState(p),LOCKED.map(()=>locked),label);
const edit=(p,name,value)=>{p.form.elements[name].value=value;p.form.elements[name].dispatchEvent(new p.w.Event('change',{bubbles:true}));};
const held=()=>{const d=deferred();let reject;const promise=new Promise((resolve,fail)=>{d.resolve=resolve;reject=fail;});return{promise,resolve:d.resolve,reject:e=>reject(e)};};
test('while a new service waits for its catalog every control is locked and edits are ignored',async()=>{
 const p=switchPopup();let opened=0;
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await turn();await turn();
  assertLocked(p,false,'before');
  pickProvider(p.w,'custom-x');await turn();
  assertLocked(p,true,'during the catalog read');
  pickProvider(p.w,'deepseek');edit(p,'targetLanguage','English');edit(p,'model','typed');edit(p,'serverUrl','http://127.0.0.1:49999');
  await p.w.document.querySelector('#open-reader').onclick();await turn();
  assert.equal(p.form.elements.provider.value,'custom-x');assert.equal(opened,0);
  p.pending[0]({ok:true,data:{models:[{id:'m1',name:'M1'}]}});await turn();await turn();await turn();
  assertLocked(p,false,'after');
  assert.deepEqual(JSON.parse(JSON.stringify(p.writes)).map(write=>[write.provider,write.model]),[['custom-x','m1']]);
  assert.equal(p.form.elements.serverUrl.value,'http://127.0.0.1:47821');assert.equal(p.form.elements.targetLanguage.value,'简体中文');
 }finally{p.w.close();}
});
test('a blank model is never written',async()=>{
 const blank=popup({serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true},{responder:catalog([])});
 try{await turn();edit(blank,'model','   ');await turn();await turn();assert.equal(blank.writes.some(write=>'model' in write),false);}finally{blank.w.close();}
});
test('while a save runs the controls are locked, and a failed save shows the stored choice with an error',async()=>{
 const p=popup({serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true,savedModels:{ollama:{model:'qwen3:8b',picked:true},'custom-x':{model:'m1',picked:true}}},{responder:()=>Promise.resolve(config(switchProviders))});
 try{
  await turn();await turn();
  const write=held();p.w.chrome.storage.local.set=()=>write.promise;
  pickProvider(p.w,'ollama');await turn();
  assertLocked(p,true,'during the save');
  pickProvider(p.w,'custom-x');await turn();
  assert.equal(p.form.elements.provider.value,'ollama');
  write.reject(Error('写入失败'));await turn();await turn();
  assertLocked(p,false,'after');
  assert.equal(p.form.elements.provider.value,'deepseek');assert.equal(p.form.elements.model.value,'deepseek-chat');assert.match(p.status(),/写入失败/);
 }finally{p.w.close();}
});
test('a catalog read for the open settings locks the main action until it finishes',async()=>{
 const cfg=deferred(),models=deferred();
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:message=>message.action==='config'?cfg.promise:models.promise});
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};let opened=0;
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await turn();
  openSettings(p.w);await turn();
  assertLocked(p,true,'during the catalog read');
  await p.w.document.querySelector('#open-reader').onclick();
  cfg.resolve(config({ollama:{kind:'ollama',configured:true}}));await turn();await turn();
  assert.equal(p.messages.filter(message=>message.action==='models').length,1);
  models.resolve({ok:true,data:{models:[{id:'llama3.2',name:'llama3.2'}]}});await turn();await turn();await turn();
  assert.equal(opened,0);assertLocked(p,false,'after');
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(opened,1);assert.equal(p.saved.model,'llama3.2');
 }finally{dispose();}
});
test('the main action confirms the model, saves, checks the pairing and then opens, with every control locked',async()=>{
 const models=deferred();
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:message=>message.action==='config'?Promise.resolve(config({ollama:{kind:'ollama',configured:true}})):models.promise});
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};const order=[];
 try{
  p.w.LocalLensEntry.open=async()=>{order.push('open');return{ok:true};};
  const set=p.w.chrome.storage.local.set;p.w.chrome.storage.local.set=async changes=>{order.push('save');return set(changes);};
  await turn();await turn();
  const clicked=p.w.document.querySelector('#open-reader').onclick();
  assert.equal(p.w.document.querySelector('#open-reader').textContent,'正在打开…');
  assertLocked(p,true,'while opening');
  await turn();assert.deepEqual(p.messages.map(message=>message.action),['config','models']);
  models.resolve({ok:true,data:{models:[{id:'llama3.2',name:'llama3.2'}]}});await clicked;
  assert.deepEqual(order,['save','open']);
 }finally{dispose();}
});
// The six interleavings from the second review, rewritten for the one-task-at-a-time popup.
const r2providers={deepseek:{kind:'openai-compatible',configured:true},ollama:{kind:'ollama',configured:true},custom:{kind:'openai-compatible',configured:true}};
const A='http://127.0.0.1:47821',B='http://127.0.0.1:49999';
const r2initial={serverUrl:A,serverToken:'paired',provider:'deepseek',model:'deepseek-chat',modelPicked:true};
const ticks=async()=>{await turn();await turn();await turn();};
function r2popup(stored=r2initial){
 const models=[];
 const p=popup(stored,{responder:message=>message.action==='models'?new Promise(resolve=>models.push(resolve)):Promise.resolve(config(r2providers))});
 return Object.assign(p,{models,modelReads:()=>p.messages.filter(message=>message.action==='models').length});
}
test('R2-1: while a language save runs, a provider switch and an address change cannot start',async()=>{
 const p=r2popup(),lang=held();
 try{
  await ticks();const set=p.w.chrome.storage.local.set;
  p.w.chrome.storage.local.set=async changes=>{if('targetLanguage' in changes)await lang.promise;return set(changes);};
  edit(p,'targetLanguage','English');await ticks();
  assertLocked(p,true,'during the language save');
  pickProvider(p.w,'custom');edit(p,'serverUrl',B);await ticks();
  assert.equal(p.modelReads(),0);
  lang.resolve();await ticks();
  assert.deepEqual(JSON.parse(JSON.stringify(p.writes)),[{targetLanguage:'English'}]);
  assert.equal(p.form.elements.provider.value,'deepseek');assert.equal(p.form.elements.serverUrl.value,A);
 }finally{p.w.close();}
});
test('R2-2: a failed save of a remembered model restores the stored choice before another provider can be picked',async()=>{
 const p=r2popup({...r2initial,savedModels:{ollama:{model:'ollama-m',picked:true}}}),first=held();
 try{
  await ticks();const set=p.w.chrome.storage.local.set;let attempts=0;
  p.w.chrome.storage.local.set=changes=>++attempts===1?first.promise:set(changes);
  pickProvider(p.w,'ollama');await ticks();
  pickProvider(p.w,'custom');await ticks();assert.equal(p.modelReads(),0);
  first.reject(Error('first write failed'));await ticks();
  assert.equal(p.form.elements.provider.value,'deepseek');assert.match(p.status(),/first write failed/);
  pickProvider(p.w,'custom');await ticks();
  p.models[0]({ok:true,data:{models:[{id:'custom-m',name:'custom-m'}]}});await ticks();
  assert.deepEqual([p.form.elements.provider.value,p.saved.provider,p.saved.model],['custom','custom','custom-m']);
 }finally{p.w.close();}
});
test('R2-3: a configuration answer during a catalog read and its save starts no second read, and the reader opens afterwards',async()=>{
 const cfg=deferred(),save=held();let models=0,opened=0,attempts=0;const first=deferred();
 const p=popup({...r2initial,provider:'ollama',model:'qwen3:4b',modelPicked:false},{responder:message=>message.action==='config'?cfg.promise:(++models,first.promise)});
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};
 try{
  const set=p.w.chrome.storage.local.set;p.w.chrome.storage.local.set=async changes=>{if(++attempts===1)await save.promise;return set(changes);};
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await ticks();openSettings(p.w);await ticks();
  await p.w.document.querySelector('#open-reader').onclick();
  first.resolve({ok:true,data:{models:[{id:'installed',name:'installed'}]}});await ticks();assert.equal(attempts,1);
  cfg.resolve(config(r2providers));await ticks();assert.equal(models,1);
  save.resolve();await ticks();
  assert.equal(p.saved.model,'installed');assert.equal(opened,0);
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(opened,1,p.status());
 }finally{dispose();}
});
test('R2-4: while address B is being saved, the address field cannot go back to A',async()=>{
 const p=r2popup(),save=held();
 try{
  await ticks();const set=p.w.chrome.storage.local.set;
  p.w.chrome.storage.local.set=async changes=>{if('serverUrl' in changes)await save.promise;await set(changes);if('serverUrl' in changes)p.change({serverUrl:{oldValue:A,newValue:changes.serverUrl},serverToken:{oldValue:'paired',newValue:''}});};
  edit(p,'serverUrl',B);await ticks();
  assertLocked(p,true,'during the address save');
  edit(p,'serverUrl',A);await ticks();save.resolve();await ticks();
  p.w.document.querySelector('#manage').click();await ticks();
  assert.equal(p.form.elements.serverUrl.value,B);assert.equal(p.saved.serverUrl,B);assert.equal(p.tabs.at(-1).url,B+'/');
 }finally{p.w.close();}
});
test('R2-5: while a language save runs, no provider switch can queue behind it',async()=>{
 const p=r2popup({...r2initial,savedModels:{ollama:{model:'ollama-m',picked:true}}}),lang=held();
 try{
  await ticks();const set=p.w.chrome.storage.local.set;
  p.w.chrome.storage.local.set=async changes=>{if('targetLanguage' in changes)await lang.promise;return set(changes);};
  edit(p,'targetLanguage','English');await ticks();
  pickProvider(p.w,'ollama');pickProvider(p.w,'custom');await ticks();assert.equal(p.modelReads(),0);
  lang.resolve();await ticks();
  assert.equal(p.form.elements.provider.value,'deepseek');
  pickProvider(p.w,'custom');await ticks();
  p.models[0]({ok:true,data:{models:[{id:'custom-m',name:'custom-m'}]}});await ticks();
  assert.deepEqual([p.form.elements.provider.value,p.saved.model],['custom','custom-m']);
 }finally{p.w.close();}
});
test('R2-6: the main action cannot start while a new address is being saved, and afterwards it connects instead of opening',async()=>{
 const p=r2popup(),save=held();let opened=0;
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};
 try{
  const set=p.w.chrome.storage.local.set;p.w.chrome.storage.local.set=async changes=>{if('serverUrl' in changes)await save.promise;return set(changes);};
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};
  await ticks();edit(p,'serverUrl',B);await ticks();
  await p.w.document.querySelector('#open-reader').onclick();
  save.resolve();await ticks();
  assert.equal(p.saved.serverToken,'');assert.equal(opened,0);
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(opened,0);assert.equal(new URL(p.tabs.at(-1).url).pathname,'/connect.html');
 }finally{dispose();}
});
