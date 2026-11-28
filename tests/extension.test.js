import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/core.js';
const core = globalThis.LocalLensCore;
test('management exclusion matches only the configured local service port and permits demo pages',()=>{
 for(const url of ['http://127.0.0.1:47821/','http://localhost:47821/connect.html','http://[::1]:47821/'])assert.equal(core.isManagementUrl(url),true);
 for(const url of ['http://localhost:4321/zh','http://localhost:9001/','http://127.0.0.1:47821/demo.html','https://example.com/'])assert.equal(core.isManagementUrl(url),false);
 assert.equal(core.isManagementUrl('http://localhost:51234/','http://127.0.0.1:51234'),true);
 assert.equal(core.isManagementUrl('http://localhost:47821/','http://127.0.0.1:51234'),false);
});
test('batches preserve mapping within item and character budgets', () => {
  const texts = Array.from({length: 43}, (_, i) => String(i));
  assert.deepEqual(core.batches(texts).flat(), texts);
  assert.deepEqual(core.batches(texts).map(x=>x.length), [20,20,3]);
  assert.deepEqual(core.batches(['a'.repeat(13000),'b'.repeat(13000)]).map(x=>x.length), [1,1]);
  assert.throws(()=>core.batches(['x'.repeat(24001)]));
});
test('proxy whitelists typed operations, local URLs and strips page supplied credentials', () => {
  assert.throws(()=>core.requestFor({action:'request',path:'/api/config'}));
  assert.throws(()=>core.serverBase('https://example.com'));
  assert.throws(()=>core.serverBase('http://localhost:47821/evil'));
  assert.throws(()=>core.serverBase('http://user:pass@localhost:47821'));
  assert.equal(core.requestFor({action:'translate',texts:['hi'],provider:'evil'}, {}).path,'/api/translate');
  assert.equal(core.requestFor({action:'translate',texts:['hi'],provider:'evil'}, {}).body.provider,'ollama');
  assert.throws(()=>core.requestFor({action:'translate',texts:['x'.repeat(24001)]}, {}));
});
test('stale captions cannot replace a newer result, repeated cues are cached', async () => {
  let resolveFirst;
  let calls=0;
  const seen=[];
  const captions=core.captionTranslator(text=>{calls++; return text==='first'?new Promise(r=>resolveFirst=r):Promise.resolve(text+' translated');}, x=>seen.push(x));
  const old=captions.update('first');
  const latest=captions.update('second');
  await Promise.resolve();resolveFirst('old result'); await old;await latest;
  await captions.update('second');
  assert.deepEqual(seen,['second translated']); assert.equal(calls,2);
  captions.reset(); await captions.update('second'); assert.equal(calls,3);
});
test('caption clearing invalidates pending response and failed cues can retry', async () => {
  let resolve; const seen=[];
  const c=core.captionTranslator(()=>new Promise(r=>resolve=r), x=>seen.push(x));
  const old=c.update('line'); await Promise.resolve(); c.clear(); resolve('late'); await old;
  assert.deepEqual(seen,[]);
});
test('translation response must preserve count and strings',()=>{
 assert.deepEqual(core.translations({translations:['中']},1),['中']);
 assert.throws(()=>core.translations({translations:[]},1));
 assert.throws(()=>core.translations({translations:[null]},1));
});
test('navigation reset prevents a former page from repopulating caption cache',async()=>{
 let resolve,calls=0;const seen=[];
 const c=core.captionTranslator(()=>{calls++;return calls===1?new Promise(r=>resolve=r):Promise.resolve('fresh');},x=>seen.push(x));
 const old=c.update('same cue');await Promise.resolve();c.reset();resolve('previous page');await old;
 await c.update('same cue');assert.equal(calls,2);assert.deepEqual(seen,['fresh']);
});
test('extension limits match service question and note boundaries',()=>{
 assert.doesNotThrow(()=>core.requestFor({action:'ask',question:'q'.repeat(4000)}));
 assert.throws(()=>core.requestFor({action:'ask',question:'q'.repeat(4001)}));
 assert.doesNotThrow(()=>core.requestFor({action:'saveNote',note:{text:'n'.repeat(48000)}}));
 assert.throws(()=>core.requestFor({action:'saveNote',note:{text:'n'.repeat(48001)}}));
});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('slow caption translator permits one request and only the latest pending cue',async()=>{
 const requests=[],seen=[];let active=0,max=0;
 const c=core.captionTranslator(text=>{active++;max=Math.max(max,active);return new Promise(resolve=>requests.push({text,resolve:value=>{active--;resolve(value);}}));},text=>seen.push(text));
 const work=[c.update('cue 0')];await flush();
 for(let index=1;index<=100;index++)work.push(c.update('cue '+index));
 await flush();assert.equal(max,1);assert.deepEqual(requests.map(x=>x.text),['cue 0']);
 requests[0].resolve('old');await flush();assert.deepEqual(requests.map(x=>x.text),['cue 0','cue 100']);
 requests[1].resolve('latest');await Promise.all(work);
 assert.deepEqual(seen,['latest']);assert.equal(max,1);
});
test('reset discards old pending cue but keeps old in-flight work occupying the slot',async()=>{
 const requests=[],seen=[];
 const c=core.captionTranslator(text=>new Promise(resolve=>requests.push({text,resolve})),text=>seen.push(text));
 const old=c.update('old active');await flush();const skipped=c.update('old pending');c.reset();
 const fresh=c.update('new page');await flush();assert.deepEqual(requests.map(x=>x.text),['old active']);
 requests[0].resolve('old result');await flush();assert.deepEqual(requests.map(x=>x.text),['old active','new page']);
 requests[1].resolve('new result');await Promise.all([old,skipped,fresh]);assert.deepEqual(seen,['new result']);
});
test('clear discards queued cues and permits the same active text to be requested again',async()=>{
 const requests=[],seen=[];
 const c=core.captionTranslator(text=>new Promise(resolve=>requests.push({text,resolve})),text=>seen.push(text));
 const old=c.update('active');await flush();const skipped=c.update('skipped');c.clear();
 requests[0].resolve('ignored');await Promise.all([old,skipped]);await flush();assert.equal(requests.length,1);assert.deepEqual(seen,[]);
 const fresh=c.update('active');await flush();assert.equal(requests.length,2);requests[1].resolve('fresh');await fresh;assert.deepEqual(seen,['fresh']);
});
test('same in-flight cue reactivated after another cue uses its result without a duplicate request',async()=>{
 let resolve,calls=0;const seen=[];
 const c=core.captionTranslator(()=>{calls++;return new Promise(r=>resolve=r);},text=>seen.push(text));
 const first=c.update('A');await flush();const skipped=c.update('B');const current=c.update('A');
 resolve('translated A');await Promise.all([first,skipped,current]);assert.equal(calls,1);assert.deepEqual(seen,['translated A']);
});
test('failed current cue can retry and settled caption cache stays bounded at 200',async()=>{
 let fail=true,calls=0;const seen=[];
 const c=core.captionTranslator(async text=>{calls++;if(fail){fail=false;throw Error('offline');}return text;},text=>seen.push(text));
 await assert.rejects(c.update('retry'),/offline/);await c.update('retry');assert.deepEqual(seen,['retry']);
 for(let index=0;index<201;index++)await c.update('cue '+index);
 const prior=calls;await c.update('cue 0');assert.equal(calls,prior+1);
 await c.update('cue 200');assert.equal(calls,prior+1);
});
test('ask model is explicit, blank follows translation model and cloud never inherits an Ollama default',()=>{
 assert.equal(core.requestFor({action:'ask',question:'hello'},{provider:'ollama',model:'qwen3:4b',askModel:'qwen3:0.6b'}).body.model,'qwen3:0.6b');
 assert.equal(core.requestFor({action:'translate',texts:['hello']},{model:'qwen3:4b',askModel:'qwen3:0.6b'}).body.model,'qwen3:4b');
 for(const provider of ['openai','deepseek','chatgpt']){
  assert.equal(core.requestFor({action:'ask',question:'hello'},{provider,model:'cloud-model'}).body.model,'cloud-model');
  assert.equal(core.requestFor({action:'ask',question:'hello'},{provider,model:'cloud-model',askModel:''}).body.model,'cloud-model');
 }
});
