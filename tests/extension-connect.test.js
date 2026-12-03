import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
const turn=()=>new Promise(r=>setTimeout(r,0));
const openSettings=w=>{w.document.querySelector('#settings-drawer').open=true;};
function popup(stored={},responder=async()=>({ok:true,data:{providers:{},oauth:{connected:false}}})){
 const dom=new JSDOM(read('popup.html'),{url:'chrome-extension://'+'a'.repeat(32)+'/popup.html',runScripts:'outside-only'}),w=dom.window,opened=[],saved=[];
 w.chrome={runtime:{id:'a'.repeat(32),sendMessage:responder},storage:{local:{get:async()=>stored,set:async value=>saved.push(value)}},tabs:{create:async value=>opened.push(value),query:async()=>[{url:'chrome://newtab/'}]}};
 w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
 return{w,opened,saved,form:w.document.querySelector('form')};
}
test('provider names come from the service list and ChatGPT is not an API-key service',async()=>{
 const p=popup();try{await turn();const options=Object.fromEntries(Array.from(p.form.elements.provider.options,option=>[option.value,option.textContent]));assert.match(options.chatgpt,/ChatGPT/);assert.doesNotMatch(options.chatgpt,/API Key/);assert.match(options.openai,/OpenAI/);}finally{p.w.close();}
});
test('the main action starts a local consent page rather than demanding a key',async()=>{
 const p=popup();try{await turn();await p.w.document.querySelector('#open-reader').onclick();assert.equal(p.opened.length,1);const url=new URL(p.opened[0].url);assert.equal(url.origin,'http://127.0.0.1:47821');assert.equal(url.pathname,'/connect.html');assert.equal(new URLSearchParams(url.hash.slice(1)).get('extension'),'a'.repeat(32));assert.ok(!p.opened[0].url.includes('serverToken'));}finally{p.w.close();}
});
test('signed-in ChatGPT can use its model catalog without asking for an API key',async()=>{
 const p=popup({serverToken:'paired',provider:'chatgpt',model:''},async message=>({ok:true,data:message.action==='models'?{models:[{id:'account-model',name:'Account model'}]}:{providers:{},oauth:{connected:true}}}));
 try{await turn();openSettings(p.w);await turn();await turn();assert.equal(p.form.elements.model.value,'account-model');assert.match(p.w.document.querySelector('#provider-account').textContent,/已登录/);assert.doesNotMatch(p.w.document.querySelector('#provider-status').textContent,/API Key/);}finally{p.w.close();}
});
test('there is no separate ChatGPT switch; a signed-in ChatGPT account is picked from the provider menu',async()=>{
 const providers={ollama:{kind:'ollama',configured:true},chatgpt:{kind:'chatgpt',configured:true},openai:{kind:'openai-compatible',configured:false}};
 const p=popup({serverToken:'paired',provider:'openai',model:'old-api-model',modelPicked:true},async message=>({ok:true,data:message.action==='models'?{models:[{id:'account-model',name:'Account model'}]}:{providers,oauth:{connected:true}}}));
 try{
  await turn();await turn();
  assert.equal(p.w.document.querySelector('#use-chatgpt'),null);
  assert.ok(Array.from(p.form.elements.provider.options).some(option=>option.value==='chatgpt'));
  p.form.elements.provider.value='chatgpt';p.form.elements.provider.dispatchEvent(new p.w.Event('change'));await turn();await turn();
  assert.equal(p.form.elements.provider.value,'chatgpt');assert.equal(p.form.elements.model.value,'account-model');
 }finally{p.w.close();}
});
test('changing local server starts fresh consent without carrying the old credential to the new service',async()=>{
 const p=popup({serverUrl:'http://127.0.0.1:47821',serverToken:'old-paired',provider:'ollama',model:'qwen3:4b'},async message=>({ok:true,data:message.action==='models'?{models:[]}:{providers:{},oauth:{connected:false}}}));
 try{
  await turn();await turn();
  p.form.elements.serverUrl.value='http://127.0.0.1:49999';p.form.elements.serverUrl.dispatchEvent(new p.w.Event('change',{bubbles:true}));await turn();
  await p.w.document.querySelector('#open-reader').onclick();
  assert.equal(p.opened.length,1);assert.equal(new URL(p.opened[0].url).port,'49999');assert.ok(p.saved.every(s=>!s.serverToken||s.serverToken!=='old-paired'));
 }finally{p.w.close();}
});
test('an unpaired popup does not falsely report that the ChatGPT account is logged out',async()=>{
 const p=popup({provider:'chatgpt',model:''});
 try{await turn();const hint=p.w.document.querySelector('#provider-status').textContent;assert.doesNotMatch(hint,/未登录/);assert.doesNotMatch(hint,/API Key/);assert.doesNotMatch(hint,/请在本地管理页登录/);}finally{p.w.close();}
});
test('opening reader does not wait for an unresponsive paired service connection check',async()=>{
 let finish,opened=0,closed=false;
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b',modelPicked:true},()=>new Promise(resolve=>finish=resolve));
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{closed=true;};
 try{
  p.w.LocalLensEntry.open=async()=>{opened++;return{ok:true};};await turn();
  p.w.document.querySelector('#open-reader').click();await turn();assert.equal(opened,1);assert.equal(closed,true);
 }finally{finish?.({ok:false,error:'offline'});await turn();dispose();}
});
test('an entry error leaves the popup open with an actionable error',async()=>{
 const p=popup({serverToken:'paired',model:'qwen3:4b',modelPicked:true}),dispose=p.w.close.bind(p.w);let closed=false;p.w.close=()=>{closed=true;};
 try{await turn();p.w.LocalLensEntry.open=async()=>{throw Error('请刷新普通网页后重试。');};p.w.document.querySelector('#open-reader').click();await turn();assert.equal(closed,false);assert.match(p.w.document.querySelector('#status').textContent,/刷新普通网页/);}finally{dispose();}
});
test('the main action shows progress at once, opens only once and recovers after a failure',async()=>{
 const p=popup({serverToken:'paired',provider:'ollama',model:'qwen3:4b',modelPicked:true});
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{};
 let opened=0,fail;
 try{
  p.w.LocalLensEntry.open=()=>{opened++;return new Promise((resolve,reject)=>{fail=reject;});};
  await turn();
  const button=p.w.document.querySelector('#open-reader');
  button.click();
  assert.equal(button.textContent,'正在打开…');assert.equal(button.getAttribute('aria-busy'),'true');
  button.click();await turn();await turn();
  assert.equal(opened,1);
  fail(Error('请刷新普通网页后重试。'));await turn();await turn();
  assert.equal(button.textContent,'翻译此页');assert.equal(button.disabled,false);assert.notEqual(button.getAttribute('aria-busy'),'true');
  assert.match(p.w.document.querySelector('#status').textContent,/刷新普通网页/);
  button.click();await turn();await turn();
  assert.equal(opened,2);
 }finally{dispose();}
});
