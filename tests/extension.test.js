import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/core.js';
const core = globalThis.LocalLensCore;
test('HTTP actions expose read-only routing metadata', () => {
  assert.deepEqual(Object.keys(core.ACTIONS).sort(), ['ask', 'config', 'deleteNote', 'models', 'notes', 'saveArticle', 'saveNote', 'translate']);
  assert.ok(Object.isFrozen(core.ACTIONS));
  assert.ok(Object.values(core.ACTIONS).every(Object.isFrozen));
  assert.deepEqual(core.actionMeta('translate'), {scope: 'content', streamed: true, cancellable: true});
  assert.deepEqual(core.actionMeta('config'), {scope: 'popup', streamed: false, cancellable: false});
  assert.deepEqual(core.actionMeta('saveArticle'), {scope: 'content', streamed: false, cancellable: false});
  assert.equal(core.actionMeta('unknown'), null);
});
test('requestFor posts article fields to the article API and rejects invalid content', () => {
  const article = {url: 'https://example.com/article', title: 'Page title', site: 'example.com', content: '# Heading\n\n正文'};
  assert.deepEqual(core.requestFor({action: 'saveArticle', article: {...article, extra: 'ignored'}}),
    {path: '/api/articles', method: 'POST', body: article});
  assert.throws(() => core.requestFor({action: 'saveArticle', article: {...article, content: ' '}}), /正文/);
  assert.throws(() => core.requestFor({action: 'saveArticle', article: {...article, content: 'x'.repeat(500001)}}), /正文/);
});
test('requestFor constructs popup settings requests and validates the provider', () => {
  assert.deepEqual(core.requestFor({action: 'config'}), {path: '/api/config', method: 'GET'});
  assert.deepEqual(core.requestFor({action: 'models', provider: 'ollama'}), {path: '/api/models?provider=ollama', method: 'GET'});
  assert.throws(() => core.requestFor({action: 'models', provider: 'invalid'}), /模型服务无效/);
});
test('management exclusion matches only the configured local service port and permits demo pages',()=>{
 for(const url of ['http://127.0.0.1:47821/','http://localhost:47821/connect.html'])assert.equal(core.isManagementUrl(url),true);
 for(const url of ['http://localhost:4321/zh','http://localhost:9001/','http://127.0.0.1:47821/demo.html','https://example.com/','http://[::1]:47821/'])assert.equal(core.isManagementUrl(url),false);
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
  assert.throws(()=>core.serverBase('http://[::1]:47821'));
  assert.equal(core.serverBase('http://localhost:47821'),'http://localhost:47821');
  assert.equal(core.requestFor({action:'translate',texts:['hi'],provider:'evil'}, {}).path,'/api/translate');
  assert.equal(core.requestFor({action:'translate',texts:['hi'],provider:'evil'}, {}).body.provider,'ollama');
  assert.throws(()=>core.requestFor({action:'translate',texts:['x'.repeat(24001)]}, {}));
});
test('a slow result still shows while nothing newer is shown, repeated cues are cached', async () => {
  let resolveFirst;
  let calls=0;
  const seen=[];
  const captions=core.captionTranslator(text=>{calls++; return text==='first'?new Promise(r=>resolveFirst=r):Promise.resolve(text+' translated');}, x=>seen.push(x));
  const old=captions.update('first');
  const latest=captions.update('second');
  await Promise.resolve();resolveFirst('old result'); await old;await latest;
  await captions.update('second');
  assert.deepEqual(seen,['old result','second translated']); assert.equal(calls,2);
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
 assert.deepEqual(seen,['old','latest']);assert.equal(max,1);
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
test('failed current cue can retry after the backoff and settled caption cache stays bounded at 200',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 let fail=true,calls=0;const seen=[];
 const c=core.captionTranslator(async text=>{calls++;if(fail){fail=false;throw Error('offline');}return text;},text=>seen.push(text));
 await assert.rejects(c.update('retry'),/offline/);
 const retry=c.update('retry');await flush();assert.equal(calls,1);
 t.mock.timers.tick(3000);await retry;assert.deepEqual(seen,['retry']);
 for(let index=0;index<201;index++)await c.update('cue '+index);
 const prior=calls;await c.update('cue 0');assert.equal(calls,prior+1);
 await c.update('cue 200');assert.equal(calls,prior+1);
});
test('ask uses the same model as translation and ignores askModel',()=>{
 assert.equal(core.requestFor({action:'ask',question:'hello'},{provider:'ollama',model:'qwen3:4b',askModel:'qwen3:0.6b'}).body.model,'qwen3:4b');
 assert.equal(core.requestFor({action:'translate',texts:['hello']},{model:'qwen3:4b',askModel:'qwen3:0.6b'}).body.model,'qwen3:4b');
 assert.equal('askModel' in core.defaults,false);
 for(const provider of ['openai','deepseek','chatgpt']){
  assert.equal(core.requestFor({action:'ask',question:'hello'},{provider,model:'cloud-model'}).body.model,'cloud-model');
 }
});
test('deleteNote builds a DELETE request for a validated id',()=>{
 assert.deepEqual(core.requestFor({action:'deleteNote',id:'abc-123'}),{path:'/api/notes/abc-123',method:'DELETE'});
 for(const id of ['','../x','a/b',undefined,12,'a'.repeat(200)])assert.throws(()=>core.requestFor({action:'deleteNote',id}));
});
test('caption cache is keyed by target language',async()=>{
 let language='简体中文',calls=0;const seen=[];
 const c=core.captionTranslator(async text=>{calls++;return text+' '+language;},text=>seen.push(text),()=>language);
 await c.update('hello');assert.equal(calls,1);
 await c.update('');
 await c.update('hello');assert.equal(calls,1,'same language is cached');
 await c.update('');
 language='日本語';
 await c.update('hello');assert.equal(calls,2,'another language is requested again');
 assert.equal(seen.at(-1),'hello 日本語');
 await c.update('');
 language='简体中文';
 await c.update('hello');assert.equal(calls,2,'the first language is still cached');
});
test('an older result never replaces a newer one already shown',async()=>{
 const requests=[],seen=[];
 const c=core.captionTranslator(text=>{
  if(text==='cached')return Promise.resolve('cached translated');
  return new Promise(resolve=>requests.push({text,resolve}));
 },text=>seen.push(text));
 await c.update('cached');
 const older=c.update('older');await flush();
 const newer=c.update('cached');await newer;
 assert.deepEqual(seen,['cached translated']);
 requests[0].resolve('older translated');await older;await flush();
 assert.deepEqual(seen,['cached translated']);
});
test('an empty cue hides the shown translation once',async()=>{
 const seen=[];
 const c=core.captionTranslator(async text=>text+' translated',text=>seen.push(text));
 await c.update('line');await c.update('');await c.update('');
 assert.deepEqual(seen,['line translated','']);
 await c.update('line');
 assert.deepEqual(seen,['line translated','','line translated']);
});
test('caption failures back off 3, 6, 12, 24 then 30 seconds across cue changes',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 const calls=[];
 const c=core.captionTranslator(async text=>{calls.push(text);throw Error('offline');},()=>{});
 await assert.rejects(c.update('cue 0'),/offline/);
 for(const [index,delay] of [3000,6000,12000,24000,30000,30000].entries()){
  const text='cue '+(index+1);
  const work=c.update(text);
  c.update('');c.clear();
  const again=c.update(text);
  await flush();
  t.mock.timers.tick(delay-1);await flush();
  assert.equal(calls.length,index+1,'no request before '+delay+' ms');
  t.mock.timers.tick(1);
  await assert.rejects(again,/offline/);await work;
  assert.deepEqual(calls.at(-1),text);
 }
});
test('a successful caption translation resets the backoff',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 let fail=true;const calls=[];
 const c=core.captionTranslator(async text=>{calls.push(text);if(fail)throw Error('offline');return text;},()=>{});
 await assert.rejects(c.update('a'),/offline/);
 const second=c.update('b');t.mock.timers.tick(3000);await assert.rejects(second,/offline/);
 fail=false;
 const third=c.update('c');t.mock.timers.tick(6000);await third;
 fail=true;
 await assert.rejects(c.update('d'),/offline/);
 const fifth=c.update('e');await flush();assert.deepEqual(calls,['a','b','c','d']);
 t.mock.timers.tick(3000);await assert.rejects(fifth,/offline/);
 assert.deepEqual(calls,['a','b','c','d','e']);
});
test('a gap between cues does not throw away the result that was already on its way',async()=>{
 const requests=[],seen=[];
 const c=core.captionTranslator(text=>new Promise(resolve=>requests.push({text,resolve})),text=>seen.push(text));
 const first=c.update('A');await flush();
 c.update('');const second=c.update('B');
 requests[0].resolve('translated A');await first;await flush();
 assert.deepEqual(seen,['translated A']);
 requests[1].resolve('translated B');await second;
 assert.deepEqual(seen,['translated A','translated B']);
});
test('stop abandons the in-flight request so the next cue is requested at once',async()=>{
 const requests=[],seen=[];
 const c=core.captionTranslator(text=>new Promise(resolve=>requests.push({text,resolve})),text=>seen.push(text));
 const old=c.update('A');await flush();
 c.stop();
 const fresh=c.update('B');await flush();
 assert.deepEqual(requests.map(x=>x.text),['A','B'],'new request does not wait for the old one');
 const queued=c.update('C');
 requests[0].resolve('old result');await old;await flush();
 assert.deepEqual(seen,[],'the abandoned result is not shown');
 assert.deepEqual(requests.map(x=>x.text),['A','B'],'the old request finishing does not free a second slot');
 requests[1].resolve('new result');await fresh;await flush();
 assert.deepEqual(requests.map(x=>x.text),['A','B','C']);
 requests[2].resolve('c result');await queued;
 assert.deepEqual(seen,['new result','c result']);
});
test('stop clears the cache and the failure backoff, and an abandoned failure adds no backoff',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 const requests=[];let calls=0;
 const c=core.captionTranslator(text=>{calls++;return new Promise((resolve,reject)=>requests.push({text,resolve,reject}));},()=>{});
 const first=c.update('A');await flush();
 requests[0].reject(Error('offline'));await assert.rejects(first,/offline/);
 c.update('B');c.stop();
 const fresh=c.update('B');await flush();
 assert.equal(calls,2,'backoff from before stop does not delay the new request');
 requests[1].resolve('b');await fresh;
 const again=c.update('C');await flush();requests[2].reject(Error('late'));await assert.rejects(again,/late/);
 c.stop();const after=c.update('D');await flush();assert.equal(calls,4);requests[3].resolve('d');await after;
 const stale=c.update('E');await flush();c.stop();requests[4].reject(Error('stale'));await flush();
 const next=c.update('F');await flush();assert.equal(calls,6,'a failure from an abandoned request sets no backoff');requests[5].resolve('f');await next;
});
test('translate request prefers the page targetLanguage over stored settings',()=>{
 const body=(message,config)=>core.requestFor({action:'translate',texts:['hi'],...message},config).body.targetLanguage;
 assert.equal(body({targetLanguage:'English'},{targetLanguage:'日本語'}),'English');
 assert.equal(body({},{targetLanguage:'日本語'}),'日本語');
 assert.equal(body({targetLanguage:''},{targetLanguage:'日本語'}),'日本語');
 assert.equal(body({targetLanguage:42},{targetLanguage:'日本語'}),'日本語');
 assert.equal(body({targetLanguage:'x'.repeat(200)},{targetLanguage:'日本語'}),'日本語');
});

test('a page batch that names its service and model keeps them; an invalid name falls back to storage', () => {
  const core = globalThis.LocalLensCore;
  const stored = {provider: 'ollama', model: 'qwen3:8b'};
  const named = core.requestFor({action: 'translate', texts: ['a'], provider: 'deepseek', model: 'deepseek-chat'}, stored);
  assert.equal(named.body.provider, 'deepseek');
  assert.equal(named.body.model, 'deepseek-chat');
  const bad = core.requestFor({action: 'translate', texts: ['a'], provider: 'evil service', model: 'x'}, stored);
  assert.equal(bad.body.provider, 'ollama');
  assert.equal(bad.body.model, 'qwen3:8b');
});
