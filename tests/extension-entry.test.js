import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
function fixture(url='https://example.com/article',serverUrl='http://127.0.0.1:47821'){
 const executions=[],messages=[];let current=url,afterInject;
 const chrome={storage:{local:{get:async()=>({serverUrl,serverToken:'never-transfer'})}},tabs:{get:async id=>({id,url:current}),query:async()=>[{id:7,url:current}],sendMessage:async(id,message,options)=>{messages.push({id,message,options});return{ok:true};}},scripting:{executeScript:async value=>{executions.push(value);if(value.func)return[{documentId:'doc-1',result:{url:current}}];if(afterInject)current=afterInject;return[];}}};
 const context=vm.createContext({URL,chrome});vm.runInContext(read('core.js'),context);vm.runInContext(read('reader-entry.js'),context);
 return{entry:context.LocalLensEntry,chrome,executions,messages,set afterInject(value){afterInject=value;}};
}
test('reader entry opens HTTP HTTPS and ordinary loopback pages without requiring pairing',async()=>{
 for(const url of ['https://example.com/a','http://example.com','http://localhost:4321','http://127.0.0.1:9001','http://[::1]:4321','http://localhost:47821/demo.html']){
  const f=fixture(url);await f.entry.open(f.chrome,{command:'open'});
  assert.equal(f.executions.length,2);assert.equal(f.messages[0].message.action,'reader');assert.equal(f.messages[0].message.pageUrl,url);
  assert.deepEqual(Array.from(f.executions[1].target.documentIds),['doc-1']);
  assert.equal(JSON.stringify(f.executions).includes('never-transfer'),false);
 }
});
test('reader entry blocks management aliases and restricted schemes before injecting',async()=>{
 for(const url of ['http://localhost:47821/','http://127.0.0.1:47821/connect.html','http://[::1]:47821/','chrome://settings','file:///tmp/a','https://chromewebstore.google.com/detail/example']){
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
test('navigation during injection does not dispatch a command to the new page',async()=>{
 const f=fixture();f.afterInject='https://elsewhere.test/';await assert.rejects(f.entry.open(f.chrome,{command:'translatePage'}),/页面已切换/);assert.equal(f.messages.length,0);
});
test('context-menu snapshot cannot be applied after its source tab navigates before entry begins',async()=>{
 const f=fixture('https://example.com/new');
 await assert.rejects(f.entry.open(f.chrome,{tabId:7,command:'translateSelection',text:'from old page',expectedUrl:'https://example.com/old'}),/页面已切换/);
 assert.equal(f.executions.length,0);assert.equal(f.messages.length,0);
});
