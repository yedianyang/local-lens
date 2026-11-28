import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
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
  assert.match(form.elements.model.placeholder,/自动读取/);assert.equal(form.elements.model.required,false);
 }finally{w.close();}
});
function popup(stored={}){
 const dom=new JSDOM(read('popup.html'),{url:'https://extension.test',runScripts:'outside-only'}),w=dom.window;
 let saved;
 w.chrome={storage:{local:{get:async()=>stored,set:async config=>{saved=config;}}},tabs:{query:async()=>[{url:'chrome://newtab/'}]}};
 w.eval(read('core.js'));w.eval(read('reader-entry.js'));w.eval(read('popup.js'));
 return{w,dom,get saved(){return saved;},form:w.document.querySelector('form')};
}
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
test('standalone reader button opens before pairing without saving settings or starting consent',async()=>{
 const p=popup();let opened,closed=false;
 const dispose=p.w.close.bind(p.w);p.w.close=()=>{closed=true;};
 try{
  p.w.LocalLensEntry.open=async(chrome,options)=>{opened=options;return{ok:true};};
  await new Promise(resolve=>setTimeout(resolve,0));
  const button=p.w.document.querySelector('#open-reader');assert.ok(button);await button.onclick();
  assert.equal(opened.command,'open');assert.equal(p.saved,undefined);assert.equal(closed,true);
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
