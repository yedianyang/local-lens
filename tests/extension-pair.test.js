import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
function fixture(tabUrl={}){let internal,external,saved,calls=0;const removed=[];const id='a'.repeat(32);const context=vm.createContext({URL,AbortController,setTimeout,clearTimeout,fetch:async()=>{calls++;return{ok:true,body:{cancel:async()=>{}}};},chrome:{runtime:{id,onMessage:{addListener:f=>internal=f},onMessageExternal:{addListener:f=>external=f}},tabs:{remove:async id=>{removed.push(id);},get:async id=>({id,url:tabUrl[id]??'http://127.0.0.1:47821/connect.html#x'})},storage:{local:{get:async defaults=>({...defaults,serverToken:'old-token'}),set:async value=>saved=value}}}});context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));vm.runInContext(read('background.js'),context);return{removed,get external(){return external;},internal,get saved(){return saved;},get calls(){return calls;},id};}
test('consent from the configured local page pairs the extension without exposing credentials in the response',async()=>{const f=fixture();assert.equal(typeof f.external,'function');const token='a'.repeat(64);const result=await new Promise(r=>f.external({action:'pair',serverUrl:'http://127.0.0.1:47821',token},{url:'http://127.0.0.1:47821/connect.html',origin:'http://127.0.0.1:47821',tab:{id:1}},r));assert.equal(result.ok,true);assert.equal(f.saved.serverToken,token);assert.equal(f.calls,1);assert.equal(result.token,undefined);});
test('foreign origins, local wrong ports and ordinary local pages cannot replace the pairing credential',async()=>{for(const url of ['https://evil.test/connect.html','http://127.0.0.1:9999/connect.html','http://127.0.0.1:47821/demo.html']){const f=fixture();assert.equal(typeof f.external,'function');const result=await new Promise(r=>f.external({action:'pair',serverUrl:new URL(url).origin,token:'a'.repeat(64)},{url,origin:new URL(url).origin,tab:{id:1}},r));assert.equal(result.ok,false);assert.equal(f.saved,undefined);assert.equal(f.calls,0);}});
test('only the settings popup can fetch configuration and model catalogs',async()=>{const f=fixture();assert.equal(f.internal({action:'config'},{id:f.id,url:'https://example.com',tab:{id:1}},()=>{}),false);assert.equal(f.internal({action:'models',provider:'ollama'},{id:f.id,url:'https://example.com',tab:{id:1}},()=>{}),false);});

test('after pairing succeeds the tab that started it is closed, and a failed pairing leaves it open',async()=>{
 const f=fixture();const token='a'.repeat(64);
 const result=await new Promise(r=>f.external({action:'pair',serverUrl:'http://127.0.0.1:47821',token},{url:'http://127.0.0.1:47821/connect.html',origin:'http://127.0.0.1:47821',tab:{id:41}},r));
 assert.equal(result.ok,true);await new Promise(r=>setTimeout(r,0));assert.deepEqual(f.removed,[41]);
 const bad=fixture();
 await new Promise(r=>bad.external({action:'pair',serverUrl:'http://127.0.0.1:9999',token},{url:'http://127.0.0.1:9999/connect.html',origin:'http://127.0.0.1:9999',tab:{id:42}},r));
 await new Promise(r=>setTimeout(r,0));assert.deepEqual(bad.removed,[]);
});

test('a pairing tab that navigated elsewhere before verification returned is not closed',async()=>{
 const f=fixture({43:'https://example.com/'});const token='a'.repeat(64);
 const result=await new Promise(r=>f.external({action:'pair',serverUrl:'http://127.0.0.1:47821',token},{url:'http://127.0.0.1:47821/connect.html',origin:'http://127.0.0.1:47821',tab:{id:43}},r));
 assert.equal(result.ok,true);await new Promise(r=>setTimeout(r,0));assert.deepEqual(f.removed,[]);
});
