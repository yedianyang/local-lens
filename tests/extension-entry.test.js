import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
function fixture(url='https://example.com/article',serverUrl='http://127.0.0.1:47821'){
 const executions=[],messages=[];let current=url,documentUrl,afterInject,reply={ok:true};
 const context=vm.createContext({URL});
 Object.defineProperty(context,'location',{get:()=>({href:documentUrl??current})});
 const chrome={
  storage:{local:{get:async()=>({serverUrl,serverToken:'never-transfer'})}},
  tabs:{
   get:async id=>({id,url:current}),
   query:async()=>[{id:7,url:current}],
   sendMessage:async(id,message,options)=>{messages.push({id,message,options});return reply;}
  },
  scripting:{executeScript:async value=>{
   executions.push(value);
   // Run the injected function for real, as Chrome does: a throw would resolve with result null.
   if(value.func){let result=null;try{result=value.func(...value.args);}catch{}return[{frameId:0,documentId:'doc-1',result}];}
   if(afterInject)current=afterInject;
   return[];
  }}
 };
 context.chrome=chrome;vm.runInContext(read('core.js'),context);vm.runInContext(read('reader-entry.js'),context);
 return{
  entry:context.LocalLensEntry,context,chrome,executions,messages,
  set afterInject(value){afterInject=value;},
  set documentUrl(value){documentUrl=value;},
  set reply(value){reply=value;}
 };
}
test('reader entry opens HTTP HTTPS and ordinary loopback pages without requiring pairing',async()=>{
 for(const url of ['https://example.com/a','http://example.com','http://localhost:4321','http://127.0.0.1:9001','http://localhost:47821/demo.html']){
  const f=fixture(url);await f.entry.open(f.chrome,{command:'open'});
  assert.equal(f.executions.length,2);assert.equal(f.messages[0].message.action,'reader');assert.equal(f.messages[0].message.pageUrl,url);
  assert.deepEqual(Array.from(f.executions[1].target.documentIds),['doc-1']);
  assert.equal(JSON.stringify(f.executions).includes('never-transfer'),false);
 }
});
test('reader entry injects the shared files in the agreed order',async()=>{
 const f=fixture();await f.entry.open(f.chrome,{command:'open'});
 assert.deepEqual(Array.from(f.executions[1].files),['core.js','dom-extract.js','captions.js','page-translator.js','content-rpc.js','selection-card.js','content-notes.js','content.js']);
 assert.deepEqual(Array.from(f.entry.files),['core.js','dom-extract.js','captions.js','page-translator.js','content-rpc.js','selection-card.js','content-notes.js','content.js']);
});
test('article entry dispatches saveArticle to the injected document', async () => {
 const f=fixture();
 await f.entry.open(f.chrome,{command:'saveArticle'});
 assert.equal(f.messages[0].message.command,'saveArticle');
 assert.equal(f.messages[0].message.pageUrl,'https://example.com/article');
 assert.equal(f.messages[0].options.documentId,'doc-1');
});
test('reader entry blocks management aliases and restricted schemes before injecting',async()=>{
 for(const url of ['http://localhost:47821/','http://127.0.0.1:47821/connect.html','chrome://settings','file:///tmp/a','https://chromewebstore.google.com/detail/example']){
  const f=fixture(url);await assert.rejects(f.entry.open(f.chrome,{command:'open'}));assert.equal(f.executions.length,0);
 }
 const custom=fixture('http://localhost:49999/','http://127.0.0.1:49999');await assert.rejects(custom.entry.open(custom.chrome,{command:'open'}));
});
test('selection entry forwards bounded snapshot, ignores caller URL and refuses iframes/editable selection',async()=>{
 const f=fixture();await f.entry.open(f.chrome,{tabId:7,command:'translateSelection',text:'selected snapshot',pageUrl:'https://evil.test'});
 assert.equal(f.messages[0].message.text,'selected snapshot');assert.equal(f.messages[0].message.pageUrl,'https://example.com/article');
 for(const options of [{text:''},{text:'x'.repeat(24001)},{text:'hi',frameId:2},{text:'hi',editable:true}])await assert.rejects(f.entry.open(f.chrome,{command:'translateSelection',...options}));
 await assert.rejects(f.entry.open(f.chrome,{command:'arbitrary'}));
});
test('over-long selection reports the same error as the floating panel without truncating',async()=>{
 const f=fixture();
 await assert.rejects(f.entry.open(f.chrome,{command:'translateSelection',text:'x'.repeat(24001)}),{message:'选中的文字超过 24000 字符，请缩短后重试。'});
 assert.equal(f.executions.length,0);
});
test('navigation during injection does not dispatch a command to the new page',async()=>{
 const f=fixture();f.afterInject='https://elsewhere.test/';await assert.rejects(f.entry.open(f.chrome,{command:'translatePage'}),/网页已切换，请重新打开。/);assert.equal(f.messages.length,0);
});
test('injected probe returns a marker instead of throwing when the document already navigated',async()=>{
 const f=fixture();f.documentUrl='https://example.com/next';
 await assert.rejects(f.entry.open(f.chrome,{command:'translatePage'}),/网页已切换，请重新打开。/);
 assert.equal(f.executions.length,1);assert.equal(f.messages.length,0);
 assert.equal(f.context.__localLensServerUrl,undefined);
});
test('a probe without a usable result never injects files or sends a command',async()=>{
 for(const result of [null,undefined,{}]){
  const f=fixture();f.chrome.scripting.executeScript=async value=>{f.executions.push(value);return[{frameId:0,documentId:'doc-1',result}];};
  await assert.rejects(f.entry.open(f.chrome,{command:'open'}));
  assert.equal(f.executions.length,1);assert.equal(f.messages.length,0);
 }
});
test('every page-switched error uses the one agreed wording',async()=>{
 const stale=fixture('https://example.com/new');
 await assert.rejects(stale.entry.open(stale.chrome,{tabId:7,command:'translateSelection',text:'x',expectedUrl:'https://example.com/old'}),{message:'网页已切换，请重新打开。'});
 const moved=fixture();moved.afterInject='https://elsewhere.test/';
 await assert.rejects(moved.entry.open(moved.chrome,{command:'translatePage'}),{message:'网页已切换，请重新打开。'});
});
test('both page-switched messages from the content script reach the caller',async()=>{
 for(const error of ['页面已切换，请重试。','网页已切换，请重新打开翻译。']){
  const f=fixture();f.reply={ok:false,error};
  await assert.rejects(f.entry.open(f.chrome,{command:'open'}),{message:error});
 }
});
test('content script errors pass through while unexpected Chrome failures get a generic message',async()=>{
 const f=fixture();f.reply={ok:false,error:'请选择不超过 24000 字符的网页文字。'};
 await assert.rejects(f.entry.open(f.chrome,{command:'open'}),{message:'请选择不超过 24000 字符的网页文字。'});
 const broken=fixture();broken.chrome.tabs.sendMessage=async()=>{throw Error('Could not establish connection. Receiving end does not exist.');};
 await assert.rejects(broken.entry.open(broken.chrome,{command:'open'}),/无法在此页面打开阅读助手/);
});
test('context-menu snapshot cannot be applied after its source tab navigates before entry begins',async()=>{
 const f=fixture('https://example.com/new');
 await assert.rejects(f.entry.open(f.chrome,{tabId:7,command:'translateSelection',text:'from old page',expectedUrl:'https://example.com/old'}),/网页已切换，请重新打开。/);
 assert.equal(f.executions.length,0);assert.equal(f.messages.length,0);
});
test('both executeScript calls set injectImmediately and keep page checks',async()=>{
 const f=fixture();let bodyReads=0;
 // A loading document has no body yet; the probe must not need one.
 f.context.document={readyState:'loading',get body(){bodyReads++;return null;}};
 await f.entry.open(f.chrome,{command:'translatePage'});
 assert.equal(f.executions.length,2);
 for(const execution of f.executions)assert.equal(execution.injectImmediately,true);
 assert.deepEqual(Array.from(f.executions[0].target.frameIds),[0]);
 assert.deepEqual(Array.from(f.executions[0].args),['http://127.0.0.1:47821','https://example.com/article']);
 assert.deepEqual(Array.from(f.executions[1].target.documentIds),['doc-1']);
 assert.equal(f.messages[0].options.documentId,'doc-1');
 assert.equal(bodyReads,0);
 const moved=fixture();moved.afterInject='https://elsewhere.test/';
 await assert.rejects(moved.entry.open(moved.chrome,{command:'translatePage'}),/网页已切换，请重新打开。/);
 assert.equal(moved.executions.every(execution=>execution.injectImmediately===true),true);
 assert.equal(moved.messages.length,0);
});
