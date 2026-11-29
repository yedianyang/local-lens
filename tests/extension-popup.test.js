import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
test('changing provider selects matching default and allows ChatGPT catalog loading before validation',async()=>{
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'});
 const w=dom.window;
 w.chrome={storage:{local:{get:async()=>({}),set:async()=>{}}}};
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
const model=(w,value)=>{const input=w.document.querySelector('[name=model]');input.value=value;input.dispatchEvent(new w.Event('input',{bubbles:true}));};
const pickProvider=(w,value)=>{const select=w.document.querySelector('[name=provider]');select.value=value;select.dispatchEvent(new w.Event('change',{bubbles:true}));};
const config=(providers={},oauth={connected:false})=>({ok:true,data:{providers,oauth}});
const catalog=models=>message=>Promise.resolve(message.action==='models'?{ok:true,data:{models}}:config());

test('settings have no save buttons, no ask-model field, no pairing-code field and no connect button',async()=>{
 const p=popup();try{
  await turn();
  const doc=p.w.document;
  for(const selector of ['#save-settings','[name=askModel]','[name=serverToken]','#connect','button[type=submit]'])assert.equal(doc.querySelector(selector),null,selector);
 }finally{p.w.close();}
});
test('every form change is written to storage at once',async()=>{
 const p=popup({serverToken:'paired'});try{
  await turn();
  model(p.w,'qwen3:8b');await turn();
  assert.equal(p.saved.model,'qwen3:8b');assert.equal(p.saved.modelPicked,true);assert.equal(p.saved.provider,'ollama');
  p.form.elements.targetLanguage.value='English';p.form.elements.targetLanguage.dispatchEvent(new p.w.Event('input',{bubbles:true}));await turn();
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
  p.form.elements.targetLanguage.value='  ';p.form.elements.targetLanguage.dispatchEvent(new p.w.Event('input',{bubbles:true}));await turn();
  assert.equal(p.writes.some(write=>'targetLanguage' in write),false);
 }finally{p.w.close();}
});
test('an auto-selected installed model is saved at once',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b'},{responder:catalog([{id:'llama3.2',name:'llama3.2'},{id:'gemma3',name:'gemma3'}])});
 try{
  await turn();await turn();
  assert.equal(p.form.elements.model.value,'llama3.2');
  assert.equal(p.saved.model,'llama3.2');assert.equal(p.saved.modelPicked,false);
 }finally{p.w.close();}
});
test('a hand-picked model is never replaced automatically',async()=>{
 for(const stored of [{model:'my-model',modelPicked:true},{model:'custom-local-model'}]){
  const p=popup({serverToken:'paired',provider:'ollama',...stored},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
  try{await turn();await turn();assert.equal(p.form.elements.model.value,stored.model);assert.equal(p.writes.length,0);}finally{p.w.close();}
 }
});
test('an empty model field is filled from the catalog and saved',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:''},{responder:catalog([{id:'llama3.2',name:'llama3.2'}])});
 try{await turn();await turn();assert.equal(p.form.elements.model.value,'llama3.2');assert.equal(p.saved.model,'llama3.2');}finally{p.w.close();}
});
test('switching provider and back restores each provider\'s own model',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'my-local',modelPicked:true},{responder:catalog([])});
 try{
  await turn();await turn();
  pickProvider(p.w,'openai');model(p.w,'gpt-x');await turn();
  pickProvider(p.w,'ollama');assert.equal(p.form.elements.model.value,'my-local');
  pickProvider(p.w,'openai');assert.equal(p.form.elements.model.value,'gpt-x');
  assert.equal(p.saved.provider,'openai');assert.equal(p.saved.model,'gpt-x');
 }finally{p.w.close();}
});
test('the provider list follows the service configuration, custom services included',async()=>{
 const providers={ollama:{kind:'ollama',name:'Ollama',configured:true},chatgpt:{kind:'chatgpt',name:'ChatGPT',configured:true},deepseek:{kind:'openai-compatible',name:'DeepSeek',configured:true},openai:{kind:'openai-compatible',name:'OpenAI',configured:false},'custom-router':{kind:'openai-compatible',name:'我的路由',configured:true}};
 const p=popup({serverToken:'paired',provider:'custom-router',model:'m1',modelPicked:true},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[]}}:{ok:true,data:{providers,oauth:{connected:false}}})});
 try{
  const select=p.form.elements.provider;
  const before=Array.from(select.options,option=>option.value);
  assert.deepEqual(before.filter(value=>!value.startsWith('custom-')),['ollama','chatgpt','deepseek','openai']);
  await turn();await turn();
  assert.deepEqual(Array.from(select.options,option=>option.value),['ollama','chatgpt','deepseek','openai','custom-router']);
  assert.equal(select.options[4].textContent,'我的路由');assert.equal(select.value,'custom-router');
 }finally{p.w.close();}
 const unpaired=popup();
 try{await turn();assert.deepEqual(Array.from(unpaired.form.elements.provider.options,option=>option.value),['ollama','chatgpt','deepseek','openai']);}finally{unpaired.w.close();}
});
test('an unconfigured service shows a sign-in or key action that opens its card on the management page',async()=>{
 const providers={ollama:{configured:true},chatgpt:{configured:false},deepseek:{configured:false},openai:{configured:true},'custom-x':{kind:'openai-compatible',name:'X',configured:false}};
 const p=popup({serverToken:'paired',serverUrl:'http://127.0.0.1:49999'},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[]}}:{ok:true,data:{providers,oauth:{connected:false}}})});
 try{
  await turn();await turn();
  const action=p.w.document.querySelector('#provider-action');
  assert.equal(action.hidden,true);
  pickProvider(p.w,'chatgpt');assert.equal(action.hidden,false);assert.equal(action.textContent,'登录');
  action.click();await turn();
  assert.equal(p.tabs.at(-1).url,'http://127.0.0.1:49999/#provider-chatgpt');
  pickProvider(p.w,'deepseek');assert.equal(action.textContent,'填 Key');
  action.click();await turn();assert.equal(p.tabs.at(-1).url,'http://127.0.0.1:49999/#provider-deepseek');
  pickProvider(p.w,'openai');assert.equal(action.hidden,true);
 }finally{p.w.close();}
});
test('a signed-in ChatGPT account needs no action',async()=>{
 const p=popup({serverToken:'paired',provider:'chatgpt',model:''},{responder:message=>Promise.resolve(message.action==='models'?{ok:true,data:{models:[{id:'account-model',name:'Account'}]}}:{ok:true,data:{providers:{chatgpt:{configured:true}},oauth:{connected:true,email:'a@b.c'}}})});
 try{
  await turn();await turn();
  assert.equal(p.w.document.querySelector('#provider-action').hidden,true);
  assert.match(p.w.document.querySelector('#provider-status').textContent,/a@b\.c/);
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
 const p=popup({serverToken:'paired'});let opened,closed=false;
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
test('translating the page uses the model the popup auto-selected and already saved',async()=>{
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
  assert.equal(p.w.document.querySelector('#active-model').textContent,'installed-model');
  assert.equal(p.state.model,'installed-model');
  await p.w.document.querySelector('#open-reader').onclick();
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
  await turn();await turn();
  assert.equal(pending.length,1);
  p.change({serverUrl:{newValue:'http://127.0.0.1:50000'},serverToken:{newValue:'other'}});
  pending[0]({ok:true,data:{models:[{id:'old-service-model',name:'old'}]}});
  await turn();await turn();
  assert.equal(p.form.elements.model.value,'');
  assert.equal(p.writes.some(write=>write.model==='old-service-model'),false);
 }finally{p.w.close();}
});
