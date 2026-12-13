// Regression checks from the second-round extension review: settings races, provider switches,
// per-side error buttons, note undo and the cache count after clearing.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const root = path.join(__dirname, '..');
const {JSDOM} = require(path.join(root, 'node_modules/jsdom'));
const fakeIO = require('./helpers/fake-intersection-observer.cjs');
const windowClock = require('./helpers/window-clock.cjs');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}
const extractions = read('tests/extension-dom.test.js');
const injected = ['core.js','dom-extract.js','captions.js','page-translator.js','content-rpc.js','selection-card.js','content-notes.js','content.js'].map(name => ({name,source:read('extension/'+name)}));
const fixture = new Function('JSDOM','injected','fakeIO',extractions.slice(extractions.indexOf('function fixture('),extractions.indexOf("test('DOM translation"))+'\nreturn fixture;')(JSDOM,injected,fakeIO);
const ok = (texts, value = 'New') => ({ok:true,data:{translations:texts.map(() => value)}});
const gone = {ok:false,status:401,reconnect:true,error:'连接已失效，请重新连接。'};
const page = count => Array.from({length:count}, (_, i) => '<p>Paragraph '+i+'</p>').join('');
const translated = '[data-local-lens-translation]';
const fields = (w, name) => w.document.querySelector('[name='+name+']');
function popup(w) {
  for (const f of ['core','reader-entry','popup']) w.eval(read('extension/'+f+'.js'));
}
function background(chrome, fetch) {
  const context = vm.createContext({URL,AbortController,setTimeout,clearTimeout,chrome,fetch});
  context.importScripts = (...names) => names.forEach(name => vm.runInContext(read('extension/'+name), context));
  vm.runInContext(read('extension/background.js'), context);
}
async function dashboard(fetch) {
  const dom = new JSDOM(read('public/index.html'),{url:'http://127.0.0.1:47821',runScripts:'outside-only'});
  const w = dom.window;
  w.fetch = fetch;
  try {
    const context = dom.getInternalVMContext();
    for (const script of w.document.querySelectorAll('script[src]')) {
      assert.equal(script.hasAttribute('type'), false);
      const filename = script.getAttribute('src');
      new vm.Script(read('public'+filename), {filename}).runInContext(context);
    }
    await w.__localLensAdminReady;
    return w;
  } catch (error) {
    w.close();
    throw error;
  }
}
const json = data => ({ok:true,json:async()=>data});
const visible = (f, id) => !f.shadow.getElementById(id).hidden;
const click = (f, id) => f.shadow.getElementById(id).click();

test('E1: second add after a failed refresh creates a separate ID and sends no inherited key', async () => {
  let failRefresh = false;
  const providers = {};
  const w = await dashboard(async (url,{method='GET',body}={}) => {
    if (url==='/api/bootstrap') return json({token:'paired'});
    if (url==='/api/notes') return json({notes:[]});
    if (url==='/api/articles') return json({articles:[],total:0,allCount:0});
    if (url==='/api/config' && method==='GET' && failRefresh) throw Error('offline');
    if (url==='/api/config' && method==='PUT') {
      for (const [id, data] of Object.entries(JSON.parse(body).providers)) providers[id] = {...providers[id],...data,kind:'openai-compatible'};
    }
    return json({providers,oauth:{}});
  });
  try {
    const form = w.document.querySelector('#add-form');
    async function add(baseUrl, apiKey) {
      form.elements.name.value = '路由';
      form.elements.baseUrl.value = baseUrl;
      form.elements.apiKey.value = apiKey;
      form.querySelector('button').click();
      await turn();
    }
    failRefresh = true;
    await add('https://one.example/v1','test-only-key');
    failRefresh = false;
    await add('https://two.example/v1','');
    assert.equal(Object.keys(providers).length,2);
    assert.deepEqual(Object.values(providers).map(({baseUrl,apiKey})=>[baseUrl,apiKey]), [
      ['https://one.example/v1','test-only-key'], ['https://two.example/v1',undefined],
    ]);
  } finally {w.close();}
});

test('E2a: pending storage read leaves preferences unmodified', async () => {
  const pending = deferred(), persisted = {provider:'openai',model:'my-model',targetLanguage:'English'}, writes = [];
  const w = new JSDOM(read('extension/popup.html'), {url:'https://extension.test',runScripts:'outside-only'}).window;
  w.chrome = {storage:{local:{get:()=>pending.promise,set:async values=>{writes.push(values);Object.assign(persisted,values);}}}};
  try {
    popup(w);
    const input = fields(w, 'targetLanguage');
    assert.equal(input.disabled, true);
    input.value = 'French';
    input.dispatchEvent(new w.Event('input'));
    await turn();
    assert.deepEqual(writes, []);
    pending.resolve({...persisted});
    await turn();
    assert.equal(fields(w, 'provider').value, 'openai');
    assert.equal(fields(w, 'model').value, 'my-model');
    assert.equal(input.value, 'English');
  } finally {w.close();}
});

test('E2b: the address cannot change while the catalog is read, so the catalog answer is saved for the address it came from', async () => {
  const oldCatalog = deferred();
  const w = new JSDOM(read('extension/popup.html'), {url:'https://extension.test',runScripts:'outside-only'}).window;
  const stored = {provider:'ollama',model:'qwen3:4b',serverToken:'paired'};
  const calls = [];
  w.chrome = {storage:{local:{get:async()=>stored,set:async values=>Object.assign(stored,values)}},
    runtime:{sendMessage: message => {
      calls.push(message.action);
      return message.action === 'models' ? oldCatalog.promise : Promise.resolve({ok:true,data:{providers:{},oauth:{}}});
    }}};
  try {
    popup(w);
    await turn();
    // The catalog is read once the settings open (JSDOM fires the toggle event itself).
    w.document.querySelector('#settings-drawer').open = true;
    await turn();
    assert.deepEqual(calls, ['config','models']);
    // While the catalog is read the address cannot change, so the answer belongs to the stored address.
    const input = fields(w, 'serverUrl');
    assert.equal(input.disabled, true);
    input.value = 'http://localhost:49999';
    input.dispatchEvent(new w.Event('change'));
    await turn();
    assert.equal(stored.serverToken,'paired');
    assert.equal(input.value,'http://127.0.0.1:47821');
    oldCatalog.resolve({ok:true,data:{models:[{id:'old-server-model',name:'Old'}]}});
    await turn();await turn();
    assert.equal(stored.model,'old-server-model');
    assert.equal(input.disabled, false);
  } finally {w.close();}
});

test('E3: after the storage event, switching DeepSeek to Ollama cancels all outstanding old batches and starts one new batch at a time', async () => {
  const requests = [], cancelled = [], listeners = [];
  let provider = 'deepseek';
  const f = fixture(page(80), message => {
    if (message.action === 'cancel') { cancelled.push(message.requestId); return Promise.resolve({ok:true}); }
    const reply = deferred(); requests.push({message,provider,reply}); return reply.promise;
  }, undefined, {storage:async()=>({provider,targetLanguage:'English'}),onChanged:{addListener: fn => listeners.push(fn)}});
  try {
    await turn();
    click(f,'translate');
    await turn();
    assert.equal(requests.length,4);
    requests[0].reply.resolve(ok(requests[0].message.texts,'Already shown'));
    await turn();
    const shown = f.w.document.querySelector(translated);
    assert.equal(shown.textContent,'Already shown');
    const outstanding = requests.slice(1);
    provider = 'ollama';
    listeners.forEach(fn=>fn({provider:{newValue:provider}},'local'));
    await turn();
    assert.deepEqual(cancelled.slice().sort(),outstanding.map(req=>req.message.requestId).sort());
    const ollama = () => requests.filter(req=>req.provider==='ollama');
    assert.equal(ollama().length,1);
    assert.equal(f.w.document.querySelector(translated),shown);
    outstanding.forEach(req=>req.reply.resolve(ok(req.message.texts,'Stale')));
    await turn();
    assert.equal(ollama().length,1);
    assert.equal([...f.w.document.querySelectorAll(translated)].some(node=>node.textContent==='Stale'),false);
    ollama()[0].reply.resolve(ok(ollama()[0].message.texts));
    // The next batch waits for the frame after the first translation is in the page.
    await turn(); await turn(); await turn();
    assert.equal(ollama().length,2);
  } finally {f.close();}
});

test('E4: an old language error cannot prevent the new language result', async () => {
  const w = new JSDOM('<p>Paragraph</p>',{url:'https://example.com/a',runScripts:'outside-only',pretendToBeVisual:true}).window;
  try {
    w.HTMLElement.prototype.getClientRects = () => [{}];
    fakeIO.install(w);
    for (const file of ['core.js', 'dom-extract.js', 'page-translator.js']) w.eval(read('extension/'+file));
    const states = [], requests = [], old = deferred();
    const translator = w.LocalLensPageTranslator.create({
      onState: state=>states.push(state),
      translate: (texts,signal,lang)=>{
        requests.push({lang,signal});
        return lang==='English' ? old.promise : Promise.resolve(['New French']);
      }
    });
    translator.setLanguage('English');
    translator.start();
    // The English batch goes out with the first visibility report.
    await turn();
    assert.equal(requests.length,1);
    translator.setLanguage('French');
    assert.equal(requests[0].signal.aborted,true);
    old.reject(Error('Old request failed'));
    await turn();
    assert.deepEqual(requests.map(r=>r.lang),['English','French']);
    assert.equal(states.some(state=>state.error),false);
    assert.equal(w.document.querySelector(translated).textContent,'New French');
  } finally {w.close();}
});

test('E5: an identical block on a new path cannot receive a cached translation before navigation polling', async () => {
  let calls=0;
  const f = fixture('<p>Same words</p>',async message=>{calls++;return ok(message.texts,'Previous page');});
  try {
    await turn();
    click(f,'translate');
    await turn();
    assert.equal(f.w.document.querySelector(translated).textContent,'Previous page');
    const clock = windowClock.install(f.w);
    f.w.history.pushState({},'', '/next');
    f.w.document.body.innerHTML='<p>Same words</p>';
    await turn();
    assert.ok(clock.pending() > 0, 'the page change scheduled a scan');
    // Past every scan delay, in window time only: navigation polling has not noticed the new path.
    await clock.advance(1500);
    assert.equal(f.w.document.querySelector(translated),null);
    assert.equal(calls,1);
  } finally {f.close();}
});

function notes(t) {
  const records = [{id:'n1',text:'n1'},{id:'n2',text:'n2'}];
  const timers = new Map(), calls = [], pending = deferred();
  const f = fixture('<p>Article</p>', message => {
    calls.push(message);
    if (message.action === 'notes') return Promise.resolve({ok:true,data:{notes:records}});
    if (message.action === 'deleteNote') return pending.promise;
    throw Error(message.action);
  });
  t.after(() => f.close());
  const clear = f.w.clearTimeout.bind(f.w);
  const set = f.w.setTimeout.bind(f.w);
  let id=100000000;
  f.w.setTimeout = (fn, ms) => {
    if (ms !== 5000) return set(fn,ms);
    timers.set(++id,fn);
    return id;
  };
  f.w.clearTimeout = id => { if (!timers.delete(id)) clear(id); };
  const tab = f.shadow.querySelector('[data-tab=notes]');
  const rows = () => [...f.shadow.querySelectorAll('#noteList article')];
  return {f,tab,rows,timers,calls,pending};
}

test('E6a: undo restores both notes and cancels both deletes', async t => {
  const {f,tab,rows,timers,calls} = notes(t);
  tab.click(); await turn();
  rows()[0].querySelector('button').click();
  rows()[0].querySelector('button').click();
  assert.equal(timers.size,2);
  click(f,'undo');
  assert.deepEqual(rows().map(row=>row.querySelector('p').textContent),['n1','n2']);
  assert.equal(timers.size,0);
  assert.equal(calls.some(call=>call.action==='deleteNote'),false);
});

test('E6b: pending, in-flight and successfully deleted notes stay out of stale replies', async t => {
  const {tab,rows,timers,calls,pending} = notes(t);
  const show = async () => { tab.click(); tab.click(); await turn(); };
  const ids = () => rows().map(row=>row.querySelector('p').textContent);
  tab.click(); await turn();
  rows()[0].querySelector('button').click();
  await show(); assert.deepEqual(ids(),['n2']);
  const [[id, send]] = timers;
  timers.delete(id);
  send();
  assert.equal(calls.at(-1).action,'deleteNote');
  await show(); assert.deepEqual(ids(),['n2']);
  pending.resolve({ok:true,data:{}}); await turn();
  await show(); assert.deepEqual(ids(),['n2']);
});

test('E7a: successful sibling reply leaves the failed batch reconnect action visible', async () => {
  const requests = [];
  const f = fixture(page(9), message=>{
    if (message.action==='cancel') return Promise.resolve({ok:true});
    const reply=deferred(); requests.push({message,reply}); return reply.promise;
  }, undefined, {storage:async()=>({provider:'deepseek'})});
  try {
    await turn(); click(f,'translate'); await turn();
    assert.equal(requests.length,2);
    requests[0].reply.resolve(gone);
    requests[1].reply.resolve(ok(requests[1].message.texts));
    await turn();
    assert.match(f.shadow.getElementById('status').textContent,/连接已失效/);
    assert.equal(visible(f,'retry'),true);
    assert.equal(visible(f,'reconnect'),true);
  } finally {f.close();}
});

const youtube = 'https://www.youtube.com/watch?v=one';
const articleWithCaption = '<p>Article paragraph</p><div id="movie_player"><span class="ytp-caption-segment">Caption</span></div>';
test('E7b: caption reconnect keeps page retry, and selection card can ask to reconnect', async () => {
  const calls = [];
  const f = fixture(articleWithCaption, async message=>{
    calls.push(message);
    return message.action==='translate' ? gone : {ok:true};
  }, youtube);
  try {
    await turn(); click(f,'translate'); await turn();
    click(f,'youtube'); await turn();
    assert.match(f.shadow.getElementById('status').textContent,/连接已失效/);
    assert.equal(visible(f,'retry'),true);
    assert.equal(visible(f,'reconnect'),true);
    f.listener({action:'reader',command:'translateSelection',text:'Selected',pageUrl:youtube},{id:'test-lens'},()=>{});
    await turn();
    const reconnect = f.card.getElementById('cardReconnect');
    assert.equal(reconnect.hidden,false);
    reconnect.click(); await turn();
    assert.equal(calls.filter(call=>call.action==='reconnect').length,1);
  } finally {f.close();}
});

test('E7c: turning off failed captions leaves a separate whole-page failure actionable', async () => {
  const f = fixture(articleWithCaption, async message=>message.action==='translate' ? gone : {ok:true}, youtube);
  try {
    await turn(); click(f,'translate'); await turn();
    click(f,'youtube'); await turn();
    assert.equal(visible(f,'retry'),true);
    assert.equal(visible(f,'reconnect'),true);
    click(f,'youtube');
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'),'true');
    assert.equal(visible(f,'retry'),true,'whole-page retry vanished when captions turned off');
    assert.equal(visible(f,'reconnect'),true,'whole-page reconnect vanished when captions turned off');
  } finally {f.close();}
});

test('E7d: a whole-page retry does not hide an independent caption reconnect error', async () => {
  let attempts = 0;
  const f = fixture(articleWithCaption, async message=>{
    if (message.action!=='translate') return {ok:true};
    if (message.texts[0]==='Caption') return gone;
    if (++attempts===1) return {ok:false,error:'模型不可用'};
    return ok(message.texts);
  }, youtube);
  try {
    await turn(); click(f,'translate'); await turn();
    click(f,'youtube'); await turn();
    assert.equal(visible(f,'retry'),true);
    assert.equal(visible(f,'reconnect'),true);
    click(f,'retry'); await turn();
    assert.equal(attempts,2);
    assert.equal(visible(f,'reconnect'),true,'a successful page retry hid current caption reconnect');
  } finally {f.close();}
});

test('E8: background maps 401 and 403 to reconnect and delivers 409 as received', async () => {
  let listen, status;
  const error = 'ChatGPT 登录已失效，请在管理页重新登录。';
  const chrome = {
    runtime:{id:'test-lens',onMessage:{addListener:fn=>{listen=fn;}}},
    storage:{local:{get:async defaults=>({...defaults,serverToken:'paired'})}}
  };
  background(chrome, async () => ({ok:false,status,text:async()=>JSON.stringify({error})}));
  for (status of [401,403,409]) {
    const reply = await new Promise(resolve=>listen({action:'translate',texts:['Paragraph']},{id:'test-lens',tab:{id:1}},resolve));
    assert.equal(reply.status,status);
    assert.equal(reply.reconnect,status===409 ? undefined : true);
    assert.equal(reply.error,status===409 ? error : gone.error);
  }
});

test('E9: tab navigated during pairing stays open', async () => {
  let external, tabUrl='http://127.0.0.1:47821/connect.html';
  const removed = [], remote = deferred();
  const chrome = {
    runtime:{id:'a'.repeat(32),onMessage:{addListener:()=>{}},onMessageExternal:{addListener:fn=>{external=fn;}}},
    tabs:{get:async id=>({id,url:tabUrl}),remove:async id=>removed.push(id)},
    storage:{local:{get:async defaults=>defaults,set:async()=>{}}}
  };
  background(chrome,()=>remote.promise);
  const result = new Promise(resolve=>external({action:'pair',serverUrl:'http://127.0.0.1:47821',token:'a'.repeat(64)},{url:tabUrl,origin:'http://127.0.0.1:47821',tab:{id:1,url:tabUrl},frameId:0},resolve));
  await turn();
  tabUrl='http://127.0.0.1:47821/other';
  remote.resolve({ok:true,body:{cancel:async()=>{}}});
  assert.equal((await result).ok,true);
  await turn();
  assert.deepEqual(removed,[]);
});

test('cache count shows before clear, after confirmation expires, and after a valid second click', async () => {
  let entries = 3, deletes = 0, expire;
  const w = await dashboard(async (url,{method='GET'}={}) => {
    if (url==='/api/bootstrap') return json({token:'paired'});
    if (url==='/api/notes') return json({notes:[]});
    if (url==='/api/articles') return json({articles:[],total:0,allCount:0});
    if (url==='/api/translations' && method==='DELETE') { deletes++; entries=0; return json({ok:true}); }
    return json({providers:{},oauth:{},translationCache:{entries}});
  });
  try {
    const set = w.setTimeout.bind(w);
    w.setTimeout = (fn,ms) => ms===3000 ? (expire=fn, 100000000) : set(fn,ms);
    const button = w.document.querySelector('#cache-clear');
    const count = w.document.querySelector('#cache-count');
    assert.equal(count.textContent,'3');
    button.click(); assert.equal(deletes,0);
    assert.equal(button.textContent,'确认清空');
    expire();
    assert.equal(button.textContent,'清空译文');
    button.click(); assert.equal(deletes,0);
    button.click(); await turn();
    assert.equal(deletes,1);
    assert.equal(count.textContent,'0');
  } finally {w.close();}
});

test('cache clear persists across restart and does not change notes', async t => {
  const {createApp} = await import(path.join(root,'server/app.js'));
  const {once} = require('node:events');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'local-lens-regression-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const app=createApp({dataDir:dir,fetchImpl:async(url,options)=>{
    if (url.endsWith('/api/tags')) return Response.json({models:[]});
    const {texts}=JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    return Response.json({message:{content:JSON.stringify({translations:texts.map(text=>'T '+text)})},done_reason:'stop'});
  }});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const {token}=await (await fetch(base+'/api/bootstrap')).json();
  const headers={'content-type':'application/json',authorization:'Bearer '+token};
  const request = (route,init={})=>fetch(base+'/api/'+route,{headers,...init});
  const post = (route,data)=>request(route,{method:'POST',body:JSON.stringify(data)});
  assert.equal((await post('notes',{text:'Keep this note'})).status,201);
  assert.equal((await post('translate',{provider:'ollama',model:'m',targetLanguage:'French',texts:['A','B']})).status,200);
  assert.equal((await (await request('config')).json()).translationCache.entries,2);
  assert.equal((await request('translations',{method:'DELETE'})).status,200);
  assert.equal((await (await request('config')).json()).translationCache.entries,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'translations.json'),'utf8')),{});
  assert.deepEqual((await (await request('notes')).json()).notes.map(note=>note.text),['Keep this note']);
  const restarted=createApp({dataDir:dir,fetchImpl:async()=>Response.json({models:[]})});
  const restartedServer=restarted.listen(0,'127.0.0.1');
  await once(restartedServer,'listening');
  t.after(()=>restartedServer.close());
  const response=await fetch('http://127.0.0.1:'+restartedServer.address().port+'/api/config',{headers});
  assert.equal((await response.json()).translationCache.entries,0);
});

test('cache count does not regress when a pre-clear refresh finishes after the confirmation', async () => {
  let gets=0, entries=3;
  const delayedBody=deferred();
  const w=await dashboard(async (url,{method='GET'}={})=>{
    if (url==='/api/bootstrap') return json({token:'paired'});
    if (url==='/api/notes') return json({notes:[]});
    if (url==='/api/articles') return json({articles:[],total:0,allCount:0});
    if (url==='/api/translations' && method==='DELETE') { entries=0; return json({ok:true}); }
    if (++gets===2) return {ok:true,json:()=>delayedBody.promise};
    return json({providers:{},oauth:{},translationCache:{entries}});
  });
  try {
    w.dispatchEvent(new w.Event('focus'));
    await turn();
    assert.equal(gets,2);
    const button=w.document.getElementById('cache-clear');
    button.click(); button.click(); await turn();
    const count=w.document.getElementById('cache-count');
    assert.equal(count.textContent,'0');
    delayedBody.resolve({providers:{},oauth:{},translationCache:{entries:3}});
    await turn();
    assert.equal(count.textContent,'0','a late pre-clear refresh replaced the displayed zero with the old count');
  } finally {w.close();}
});

