import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import fakeIO from './helpers/fake-intersection-observer.cjs';
import windowClock from './helpers/window-clock.cjs';
import sourceReads from './helpers/source-reads.cjs';

// Load the content scripts the way reader-entry.js injects them (fix plan, convention 1).
// captions.js belongs to another work package; it is skipped only while it does not exist yet.
const INJECTED_FILES = ['core.js', 'dom-extract.js', 'captions.js', 'page-translator.js', 'content-rpc.js', 'selection-card.js', 'content-notes.js', 'content.js'];
const extensionFile = name => new URL('../extension/' + name, import.meta.url);
const injected = INJECTED_FILES
  .filter(name => name !== 'captions.js' || existsSync(extensionFile(name)))
  .map(name => ({name, source: readFileSync(extensionFile(name), 'utf8')}));
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const ofAction = (calls, action) => calls.filter(message => message.action === action);

function fixture(html, respond, url = 'https://example.com/article', {storage, captions, withoutCaptions = false, translator, onChanged, beforeInject} = {}) {
  const dom = new JSDOM(html, {url, runScripts: 'outside-only', pretendToBeVisual: true});
  const w = dom.window;
  // JSDOM has no IntersectionObserver. Every block is in range unless a test says otherwise.
  const io = fakeIO.install(w);
  const shadows = [];
  let listener;
  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function(options) {
    const root = attach.call(this, options);
    shadows.push(root);
    return root;
  };
  w.HTMLElement.prototype.getClientRects = () => [{}];
  w.chrome = {runtime: {id: 'test-lens', sendMessage: respond, onMessage: {addListener: fn => listener = fn}}};
  if (storage) w.chrome.storage = {local: {get: storage}, ...(onChanged ? {onChanged} : {})};
  if (captions) w.LocalLensCaptions = captions;
  if (translator) w.LocalLensPageTranslator = translator;
  beforeInject?.(w);
  for (const {name, source} of injected) {
    if (withoutCaptions && name === 'captions.js') continue;
    w.eval(source);
  }
  return {
    dom, w, io,
    // The panel is created first; the selection card gets the next shadow root.
    get shadow() { return shadows[0]; },
    get card() { return shadows[1]; },
    get listener() { return listener; },
    close() { w.close(); },
  };
}
// Sends a reader command to the content script as the extension does.
const command = (f, name, extra = {}, reply = () => {}) => f.listener({action: 'reader', command: name, pageUrl: f.w.location.href, ...extra}, {id: 'test-lens'}, reply);
test('DOM translation preserves markup, excludes editable/code/translated content and supports restore',async()=>{
 const calls=[];
 const f=fixture('<p id="ok">Hello <b>world</b></p><p><code>secret code</code></p><p contenteditable="true">draft</p><p translate="no">private</p><input type="password" value="secret"><p data-local-lens-translation>已有译文</p>',async m=>{calls.push(m);return{ok:true,data:{translations:m.texts.map(x=>'译文：'+x)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  assert.deepEqual(Array.from(calls[0].texts),['Hello world']);
  assert.equal(f.w.document.querySelector('#ok b').textContent,'world');
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,2);
  f.shadow.getElementById('translate').click();
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  assert.equal(f.w.document.querySelector('input').value,'secret');
 }finally{f.close();}
});
test('switching off ignores the pending batch, cancels it by requestId, and switching on retries', async () => {
  let resolve;
  const calls = [];
  const f = fixture('<p>Hello world</p>', message => {
    calls.push(message);
    if (message.action === 'cancel') return Promise.resolve({ok: true});
    if (ofAction(calls, 'translate').length === 1) return new Promise(r => resolve = r);
    return Promise.resolve({ok: true, data: {translations: ['你好']}});
  });
  try {
    const toggle = f.shadow.getElementById('translate');
    toggle.click();
    await turn();
    toggle.click();
    const [first] = ofAction(calls, 'translate');
    assert.equal(typeof first.requestId, 'string');
    assert.ok(first.requestId);
    assert.deepEqual(ofAction(calls, 'cancel').map(message => message.requestId), [first.requestId]);
    resolve({ok: true, data: {translations: ['obsolete']}});
    await turn();
    assert.equal(f.w.document.querySelector('[data-local-lens-translation]'), null);
    assert.doesNotMatch(f.shadow.getElementById('status').textContent, /取消/);
    toggle.click();
    await turn();
    assert.equal(f.w.document.querySelector('[data-local-lens-translation]').textContent, '你好');
    assert.equal(ofAction(calls, 'translate').length, 2);
  } finally {
    f.close();
  }
});
test('dynamic paragraphs translate once and changed source receives replacement',async()=>{
 let calls=0;
 const f=fixture('<p id="source">First</p>',async m=>{calls++;return{ok:true,data:{translations:m.texts.map(x=>'译 '+x)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  const clock=windowClock.install(f.w);
  f.w.document.querySelector('#source').textContent='Changed';
  await clock.advance(1000);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]').textContent,'译 Changed');
  assert.equal(calls,2);
 }finally{f.close();}
});
test('local management pages never install content UI',()=>{
 const f=fixture('<p>配对令牌</p>',()=>{throw Error('unexpected request');},'http://127.0.0.1:47821/');
 try{assert.equal(f.w.document.querySelector('#local-lens'),null);}finally{f.close();}
});
test('ordinary localhost websites open the reader instead of being mistaken for the service manager',()=>{
 for(const url of ['http://localhost:4321/zh/projects/audio-lab','http://localhost:9001/','http://127.0.0.1:8080/article']){
  const f=fixture('<p>A local article</p>',async()=>({ok:true,data:{}}),url);
  try{assert.ok(f.w.document.querySelector('#local-lens'));}finally{f.close();}
 }
});
test('trusted reader commands translate a captured context-menu selection into the card and reject stale or foreign requests', async () => {
  const calls = [];
  const f = fixture('<p>A page paragraph.</p>', async message => {
    calls.push(message);
    return {ok: true, data: message.action === 'saveNote' ? {note: {id: 'n'}} : {translations: message.texts.map(text => '译 ' + text)}};
  });
  try {
    assert.equal(typeof f.listener, 'function');
    f.w.getSelection = () => ({toString: () => 'A different live selection'});
    const sent = [];
    const invoke = (message, sender = {id: 'test-lens'}) => f.listener(message, sender, reply => sent.push(reply));
    invoke({action: 'reader', command: 'translateSelection', text: 'Captured selection', pageUrl: f.w.location.href});
    await turn();
    assert.deepEqual(Array.from(calls[0].texts), ['Captured selection']);
    assert.equal(sent[0].ok, true);
    assert.equal(f.card.getElementById('cardText').textContent, '译 Captured selection');
    invoke({action: 'reader', command: 'translatePage', pageUrl: 'https://example.com/previous'});
    assert.equal(sent.at(-1).ok, false);
    assert.equal(calls.length, 1);
    assert.equal(invoke({action: 'reader', command: 'translatePage', pageUrl: f.w.location.href}, {id: 'foreign'}), false);
    assert.equal(calls.length, 1);
    f.card.getElementById('cardSave').click();
    await turn();
    const note = ofAction(calls, 'saveNote').at(-1).note;
    assert.equal(note.selection, 'Captured selection');
    assert.equal(note.text, '译 Captured selection');
    assert.equal(note.url, 'https://example.com/article');
    f.shadow.getElementById('close').click();
    invoke({action: 'reader', command: 'open', pageUrl: f.w.location.href});
    assert.notEqual(f.w.document.querySelector('#local-lens').style.display, 'none');
  } finally {
    f.close();
  }
});
test('the article button saves the original page once and reports a later update', async t => {
  const calls = [];
  let finish;
  const f = fixture('<title>Page title</title><p>Original text.<span data-local-lens-translation>Translation.</span></p>', message => {
    calls.push(message);
    return new Promise(resolve => { finish = created => resolve({ok: true, data: {article: {id: 'a', ...message.article}, created}}); });
  });
  t.after(() => f.close());
  // JSDOM is still loading right after construction; saving waits for the parse to finish (T31).
  await turn();
  const button = f.shadow.getElementById('saveArticle');
  assert.equal(button?.textContent, '收藏本页');
  button.click();
  assert.equal(button.disabled, true);
  const command = {action: 'reader', command: 'saveArticle', pageUrl: f.w.location.href};
  f.listener(command, {id: 'test-lens'}, () => {});
  button.click();
  assert.equal(ofAction(calls, 'saveArticle').length, 1);
  const {url, title, site, content} = calls[0].article;
  assert.deepEqual({url, title, site, content}, {
    url: 'https://example.com/article', title: 'Page title', site: 'example.com', content: 'Original text.',
  });
  finish(true);
  await turn();
  assert.equal(f.shadow.getElementById('status').textContent, '已收藏');
  assert.equal(button.disabled, false);
  button.click();
  assert.equal(ofAction(calls, 'saveArticle').length, 2);
  finish(false);
  await turn();
  assert.equal(f.shadow.getElementById('status').textContent, '已更新收藏');
});

test('the article command opens the panel and shows reconnect when saving fails', async t => {
  const calls = [];
  const f = fixture('<p>Original text.</p>', async message => {
    calls.push(message);
    if (message.action === 'saveArticle') return {ok: false, status: 401, reconnect: true, error: '连接已失效，请重新连接。'};
    return {ok: true};
  });
  t.after(() => f.close());
  f.shadow.getElementById('fold').click();
  f.shadow.getElementById('close').click();
  const replies = [];
  f.listener({action: 'reader', command: 'saveArticle', pageUrl: f.w.location.href}, {id: 'test-lens'}, reply => replies.push(reply));
  await turn();
  assert.equal(replies[0].ok, true);
  assert.equal(f.w.document.getElementById('local-lens').style.display, 'block');
  assert.equal(f.shadow.getElementById('fold').getAttribute('aria-expanded'), 'true');
  assert.equal(f.shadow.getElementById('status').textContent, '连接已失效，请重新连接。');
  const reconnect = f.shadow.getElementById('reconnect');
  assert.equal(reconnect.hidden, false);
  assert.equal(f.shadow.getElementById('saveArticle').disabled, false);
  reconnect.click();
  await turn();
  assert.deepEqual(calls.map(message => message.action), ['saveArticle', 'reconnect']);
});

test('the article button reports an empty page without sending a save request', async t => {
  const calls = [];
  const f = fixture('<header>Site header</header><p data-local-lens-translation>Translation only</p>', async message => {
    calls.push(message);
    return {ok: true};
  });
  t.after(() => f.close());
  const button = f.shadow.getElementById('saveArticle');
  assert.ok(button);
  button.click();
  await turn();
  assert.equal(f.shadow.getElementById('status').textContent, '当前页面没有可收藏的正文');
  assert.equal(ofAction(calls, 'saveArticle').length, 0);
  assert.equal(button.disabled, false);
});

// T31: the panel can open before the page is parsed. Saving waits for DOMContentLoaded.
async function loadingArticle(t) {
  const calls = [];
  const f = fixture('<title>Page title</title><p>Original text.</p>', async message => {
    calls.push(message);
    return {ok: true, data: {article: {id: 'a', ...message.article}, created: true}};
  });
  t.after(() => f.close());
  // Let JSDOM's own DOMContentLoaded pass, then hold the document in the loading state.
  await turn();
  let readyState = 'loading';
  Object.defineProperty(f.w.document, 'readyState', {configurable: true, get: () => readyState});
  const extract = f.w.LocalLensDomExtract.extractArticle;
  let extracted = 0;
  f.w.LocalLensDomExtract.extractArticle = (...args) => {
    extracted++;
    return extract(...args);
  };
  return {
    f, calls,
    get extracted() { return extracted; },
    parsed() {
      readyState = 'interactive';
      f.w.document.dispatchEvent(new f.w.Event('DOMContentLoaded'));
    },
  };
}

test('saving while the page is still loading waits for DOMContentLoaded before extracting', async t => {
  const triggers = {
    button: f => f.shadow.getElementById('saveArticle').click(),
    command: f => command(f, 'saveArticle'),
  };
  for (const [name, trigger] of Object.entries(triggers)) {
    const page = await loadingArticle(t);
    const button = page.f.shadow.getElementById('saveArticle');
    trigger(page.f);
    await turn();
    await turn();
    assert.equal(button.disabled, true, name);
    assert.equal(page.extracted, 0, name);
    assert.equal(ofAction(page.calls, 'saveArticle').length, 0, name);
    page.parsed();
    await turn();
    assert.equal(page.extracted, 1, name);
    assert.equal(ofAction(page.calls, 'saveArticle').length, 1, name);
    assert.equal(ofAction(page.calls, 'saveArticle')[0].article.content, 'Original text.', name);
    assert.equal(page.f.shadow.getElementById('status').textContent, '已收藏', name);
    assert.equal(button.disabled, false, name);
  }
});

test('a page change while waiting for DOMContentLoaded cancels the save', async t => {
  const page = await loadingArticle(t);
  const button = page.f.shadow.getElementById('saveArticle');
  button.click();
  await turn();
  assert.equal(button.disabled, true);
  page.f.w.history.pushState({}, '', '/next-article');
  // pushState fires no event; the reader notices the new address on its 700 ms navigation check.
  await wait(800);
  assert.equal(button.disabled, false, 'the wait ends when the page changes, not at DOMContentLoaded');
  page.parsed();
  await turn();
  assert.equal(page.extracted, 0);
  assert.equal(ofAction(page.calls, 'saveArticle').length, 0);
  assert.equal(button.disabled, false);
});

test('a save command right after a page change, before navigation polling, saves the new page', async t => {
  const page = await loadingArticle(t);
  const button = page.f.shadow.getElementById('saveArticle');
  const replies = [];
  const save = () => command(page.f, 'saveArticle', {}, reply => replies.push(reply));
  save();
  await turn();
  assert.equal(button.disabled, true);
  page.f.w.history.pushState({}, '', '/next-article');
  save();
  assert.deepEqual(replies.map(reply => reply.ok), [true, true]);
  await turn();
  await turn();
  assert.equal(button.disabled, true, 'the old save must not unlock the button while the new page still waits');
  assert.equal(ofAction(page.calls, 'saveArticle').length, 0);
  page.parsed();
  await turn();
  const saves = ofAction(page.calls, 'saveArticle');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].article.url, 'https://example.com/next-article');
  assert.equal(page.f.shadow.getElementById('status').textContent, '已收藏');
  assert.equal(button.disabled, false);
});

test('a save still waiting for the service when the page changes leaves the new page save alone', async t => {
  const calls = [];
  const pending = [];
  const f = fixture('<title>Page title</title><p>Original text.</p>', message => {
    calls.push(message);
    return new Promise(resolve => pending.push(created => resolve({ok: true, data: {article: {id: 'a', ...message.article}, created}})));
  });
  t.after(() => f.close());
  await turn();
  const button = f.shadow.getElementById('saveArticle');
  const save = () => command(f, 'saveArticle');
  save();
  await turn();
  assert.equal(ofAction(calls, 'saveArticle').length, 1);
  f.w.history.pushState({}, '', '/next-article');
  save();
  await turn();
  const saves = ofAction(calls, 'saveArticle');
  assert.equal(saves.length, 2, 'the new page saves at once');
  assert.equal(saves[1].article.url, 'https://example.com/next-article');
  assert.equal(button.disabled, true);
  // The old page's answer arrives first. It must not unlock the button or report on the new page.
  pending[0](true);
  await turn();
  assert.equal(button.disabled, true);
  assert.equal(f.shadow.getElementById('status').textContent, '');
  pending[1](false);
  await turn();
  assert.equal(button.disabled, false);
  assert.equal(f.shadow.getElementById('status').textContent, '已更新收藏');
});

test('an old page save that answers after a page change, before navigation polling, shows neither its success nor its error', async t => {
  for (const answer of [
    {ok: true, data: {article: {id: 'a'}, created: true}},
    {ok: false, status: 401, reconnect: true, error: '连接已失效，请重新连接。'},
  ]) {
    const pending = [];
    const f = fixture('<title>Page title</title><p>Original text.</p>', message => new Promise(resolve => {
      if (message.action === 'saveArticle') pending.push(() => resolve(answer));
      else resolve({ok: true});
    }));
    t.after(() => f.close());
    await turn();
    f.shadow.getElementById('saveArticle').click();
    await turn();
    assert.equal(pending.length, 1);
    f.w.history.pushState({}, '', '/next-article');
    // The answer arrives before the 700 ms navigation check has seen the new address.
    pending[0]();
    await turn();
    await turn();
    assert.equal(f.shadow.getElementById('status').textContent, '', answer.ok ? 'success' : 'error');
    assert.equal(f.shadow.getElementById('reconnect').hidden, true, answer.ok ? 'success' : 'error');
  }
});

test('the article button on a new page, clicked before navigation polling, saves that page and keeps its status', async t => {
  // The page is still loading: the save waits past the navigation check, which must not end it.
  const page = await loadingArticle(t);
  const button = page.f.shadow.getElementById('saveArticle');
  page.f.w.history.pushState({}, '', '/next-article');
  button.click();
  await turn();
  assert.equal(button.disabled, true);
  await wait(800);
  assert.equal(button.disabled, true, 'the navigation check leaves the save of the new page alone');
  page.parsed();
  await turn();
  const saves = ofAction(page.calls, 'saveArticle');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].article.url, 'https://example.com/next-article');
  assert.equal(page.f.shadow.getElementById('status').textContent, '已收藏');
  assert.equal(button.disabled, false);

  // The page is parsed: the save is done before the navigation check, which must not clear its status.
  const calls = [];
  const f = fixture('<title>Page title</title><p>Original text.</p>', async message => {
    calls.push(message);
    return {ok: true, data: {article: {id: 'a', ...message.article}, created: true}};
  });
  t.after(() => f.close());
  await turn();
  f.w.history.pushState({}, '', '/next-article');
  f.shadow.getElementById('saveArticle').click();
  await turn();
  await turn();
  assert.equal(f.shadow.getElementById('status').textContent, '已收藏');
  await wait(800);
  assert.equal(f.shadow.getElementById('status').textContent, '已收藏', 'the navigation check ran when the save started');
  assert.equal(ofAction(calls, 'saveArticle')[0].article.url, 'https://example.com/next-article');
});

test('duplicate text is requested once and every matching element gets the translation',async()=>{
 const requests=[];
 const f=fixture(Array.from({length:21},(_,i)=>`<p id="p${i}">Repeated text</p>`).join(''),async m=>{requests.push(m.texts.slice());return{ok:true,data:{translations:m.texts.map(t=>'译 '+t)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();await turn();
  assert.deepEqual(requests.flat(),['Repeated text']);
  for(const id of ['p0','p19','p20'])assert.equal(f.w.document.querySelector('#'+id).querySelector('[data-local-lens-translation]').textContent,'译 Repeated text');
 }finally{f.close();}
});
// Every scan reads the source of each block in range, so the count of sourceOf calls shows whether
// a change caused a scan. The counter goes in before page-translator.js loads and takes sourceOf.
test('own translation inserts do not rescan but mixed source inserts still translate',async()=>{
 let calls=0,reads;
 const f=fixture('<p>First paragraph</p>',async m=>{calls++;return{ok:true,data:{translations:m.texts.map(t=>'译 '+t)}};},undefined,{beforeInject:w=>{reads=sourceReads.install(w);}});
 try{
  f.shadow.getElementById('translate').click();await turn();
  const read=reads.total();assert.ok(read>0);
  const clock=windowClock.install(f.w);await clock.advance(1000);
  assert.equal(reads.total(),read);assert.equal(calls,1);
  const own=f.w.document.createElement('div');own.dataset.localLensTranslation='';
  const original=f.w.document.createElement('p');original.textContent='New original';
  f.w.document.body.append(own,original);await clock.advance(1000);
  assert.equal(calls,2);assert.equal(original.querySelector('[data-local-lens-translation]').textContent,'译 New original');
 }finally{f.close();}
});
test('SPA navigation invalidates an in-flight batch immediately, before navigation polling',async()=>{
 let resolve;
 const f=fixture('<p>Hello</p>',()=>new Promise(r=>resolve=r));
 try{
  f.shadow.getElementById('translate').click();await turn();
  f.w.history.pushState({},'','/different-page');
  resolve({ok:true,data:{translations:['previous page translation']}});await turn();
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]'),null);
 }finally{f.close();}
});
test('mutation debounce while batch is busy schedules a follow-up scan',async()=>{
 let resolve,calls=0;
 const f=fixture('<p id="source">Before</p>',message=>{calls++;return calls===1?new Promise(r=>resolve=r):Promise.resolve({ok:true,data:{translations:message.texts.map(x=>'译 '+x)}});});
 try{
  f.shadow.getElementById('translate').click();await turn();
  const clock=windowClock.install(f.w);
  f.w.document.querySelector('#source').textContent='During request';
  await clock.advance(1000);
  resolve({ok:true,data:{translations:['Old']}});await turn();await turn();
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]')?.textContent,'译 During request');assert.equal(calls,2);
 }finally{f.close();}
});
test('late answer after SPA cleanup cannot populate or save onto the next page',async()=>{
 let resolve;const calls=[];
 const f=fixture('<p>Page A</p>',message=>{calls.push(message);return message.action==='ask'?new Promise(r=>resolve=r):Promise.resolve({ok:true,data:{note:{}}});});
 try{
  f.shadow.getElementById('question').value='Explain A';f.shadow.getElementById('ask').click();
  f.w.history.pushState({},'','/page-b');await new Promise(r=>setTimeout(r,750));
  resolve({ok:true,data:{answer:'Answer A'}});await turn();
  assert.equal(f.shadow.getElementById('answer').textContent,'');
  f.shadow.getElementById('saveAnswer')?.click();await turn();
  assert.equal(calls.filter(x=>x.action==='saveNote').length,0);
 }finally{f.close();}
});
test('new note draft takes priority over prior answer, and answer has an explicit save action',async()=>{
 const calls=[];
 const f=fixture('<p>Article</p>',async message=>{calls.push(message);return{ok:true,data:message.action==='ask'?{answer:'Old answer'}:{note:{}}};});
 try{
  f.shadow.getElementById('question').value='First question';f.shadow.getElementById('ask').click();await turn();
  f.shadow.getElementById('question').value='My new note';f.shadow.getElementById('save').click();await turn();
  assert.equal(calls.at(-1).note.text,'My new note');
  assert.ok(f.shadow.getElementById('saveAnswer'));f.shadow.getElementById('saveAnswer').click();await turn();
  assert.equal(calls.at(-1).note.text,'Old answer');assert.equal(calls.at(-1).note.url,'https://example.com/article');
 }finally{f.close();}
});
test('newer ask request wins over an older answer on the same page', async () => {
  const responses = [];
  const calls = [];
  const f = fixture('<p>Article</p>', message => {
    calls.push(message);
    if (message.action === 'cancel') return Promise.resolve({ok: true});
    return new Promise(resolve => responses.push(resolve));
  });
  try {
    f.shadow.getElementById('question').value = 'First';
    f.shadow.getElementById('ask').click();
    f.shadow.getElementById('question').value = 'Second';
    f.shadow.getElementById('ask').click();
    await turn();
    assert.deepEqual(ofAction(calls, 'cancel').map(message => message.requestId), [ofAction(calls, 'ask')[0].requestId]);
    responses[1]({ok: true, data: {answer: 'Second answer'}});
    await turn();
    responses[0]({ok: true, data: {answer: 'First answer'}});
    await turn();
    assert.equal(f.shadow.getElementById('answer').textContent, 'Second answer');
  } finally {
    f.close();
  }
});
test('selection translation cannot fill the card after immediate SPA navigation', async () => {
  let resolve;
  const f = fixture('<p id="selection">Selected on A</p>', message => message.action === 'cancel' ? Promise.resolve({ok: true}) : new Promise(r => resolve = r));
  try {
    const range = f.w.document.createRange();
    range.selectNodeContents(f.w.document.querySelector('#selection'));
    f.w.getSelection().addRange(range);
    f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
    f.shadow.getElementById('selection').click();
    await turn();
    f.w.history.pushState({}, '', '/page-b');
    resolve({ok: true, data: {translations: ['来自 A 的译文']}});
    await turn();
    assert.notEqual(f.card.getElementById('cardText').textContent, '来自 A 的译文');
  } finally {
    f.close();
  }
});
test('editing the floating question never replaces the captured webpage selection',async()=>{
 const saved=[];let current='The actual webpage quotation.';
 const f=fixture('<p>The actual webpage quotation.</p>',async m=>{saved.push(m);return{ok:true,data:{note:{id:'note'}}};});
 try{
  f.w.getSelection=()=>({toString:()=>current});
  f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
  const question=f.shadow.getElementById('question');question.focus();
  current='The previous prompt selected inside the floating textarea';
  f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
  question.value='My own note';f.shadow.getElementById('save').click();await turn();
  assert.equal(saved.at(-1).note.selection,'The actual webpage quotation.');
  assert.equal(saved.at(-1).note.text,'My own note');
 }finally{f.close();}
});
test('delayed translation preserves list and heading-grid child order, live inline nodes and exact restore markup',async()=>{
 let resolve;
 const f=fixture('<ul id="list"><li id="one">Read <a href="/guide">the guide</a> carefully.</li><li id="two">Keep <em>your thoughts</em>.</li></ul><section id="grid" style="display:grid;grid-template-columns:1fr 1fr"><h2 id="heading">A useful heading</h2><p id="copy">A paragraph with <strong>mixed inline markup</strong>.</p></section>',()=>new Promise(r=>resolve=r));
 // Batches start small, so the answer is cut to the size of each request.
 const answers=['仔细阅读指南。','保留你的想法。','实用标题','含有行内标记的段落。'];
 try{
  const document=f.w.document,list=document.querySelector('#list'),grid=document.querySelector('#grid');
  const listChildren=Array.from(list.children),gridChildren=Array.from(grid.children),originalMarkup=[list.outerHTML,grid.outerHTML];
  const link=document.querySelector('#one a'),em=document.querySelector('#two em'),strong=document.querySelector('#copy strong');let clicks=0;link.addEventListener('click',event=>{event.preventDefault();clicks++;});
  f.shadow.getElementById('translate').click();await turn();
  assert.deepEqual(Array.from(list.children),listChildren);assert.deepEqual(Array.from(grid.children),gridChildren);
  // The next batch waits for the frame after the first translations are in the page.
  resolve({ok:true,data:{translations:answers.slice(0,3)}});await turn();await turn();await turn();await turn();
  resolve({ok:true,data:{translations:answers.slice(3)}});await turn();await turn();
  assert.deepEqual(Array.from(list.children),listChildren,'UL children must stay the original LI elements');
  assert.deepEqual(Array.from(grid.children),gridChildren,'grid must keep its original items and nth-child order');
  assert.equal(document.querySelector('#one a'),link);assert.equal(document.querySelector('#two em'),em);assert.equal(document.querySelector('#copy strong'),strong);
  link.click();assert.equal(clicks,1);
  assert.equal(document.querySelectorAll('[data-local-lens-translation]').length,4);
  f.shadow.getElementById('translate').click();assert.deepEqual([list.outerHTML,grid.outerHTML],originalMarkup);
 }finally{f.close();}
});
test('unsafe source layout and clipped containers are left intact while normal table paragraphs can translate',async()=>{
 const calls=[];
 const f=fixture('<p id="flex" style="display:flex">Flex source <a href="#a">link</a></p><p id="grid" style="display:grid">Grid source</p><p id="contents" style="display:contents">Contents source</p><p id="fixed" style="height:20px">Fixed source</p><div style="height:30px;overflow:hidden"><p id="clipped">Clipped source</p></div><table><tbody><tr><td id="cell"><p id="safe">Safe table paragraph</p></td></tr></tbody></table>',async message=>{calls.push(message);return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const ids=['flex','grid','contents','fixed','clipped'],original=ids.map(id=>f.w.document.getElementById(id).outerHTML),cellChildren=Array.from(f.w.document.getElementById('cell').children);
  f.shadow.getElementById('translate').click();await turn();
  assert.deepEqual(Array.from(calls[0].texts),['Safe table paragraph']);
  assert.deepEqual(ids.map(id=>f.w.document.getElementById(id).outerHTML),original);
  assert.deepEqual(Array.from(f.w.document.getElementById('cell').children),cellChildren);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  assert.match(f.shadow.getElementById('status').textContent,/^\d+ 段未翻译$/);
 }finally{f.close();}
});
test('nested candidate blocks are translated only at the innermost source boundary',async()=>{
 const calls=[];
 const f=fixture('<blockquote id="outer">Lead <div><p id="inner">Inner paragraph</p></div></blockquote><ul><li>Parent label<ul><li id="nested">Nested item</li></ul></li></ul>',async message=>{calls.push(message);return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  assert.deepEqual(Array.from(calls[0].texts),['Inner paragraph','Nested item']);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,2);
 }finally{f.close();}
});
test('source text extraction ignores attached translations during live inline updates and restore preserves site changes',async()=>{
 const calls=[];
 const f=fixture('<p id="source">Read <a href="/guide">the guide</a>.</p>',async message=>{calls.push(message);return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  const source=f.w.document.getElementById('source'),link=source.querySelector('a');
  const clock=windowClock.install(f.w);
  link.firstChild.nodeValue='the new guide';await clock.advance(1000);
  assert.equal(calls.length,2);assert.deepEqual(Array.from(calls[1].texts),['Read the new guide.']);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  f.shadow.getElementById('translate').click();assert.equal(source.outerHTML,'<p id="source">Read <a href="/guide">the new guide</a>.</p>');assert.equal(source.querySelector('a'),link);
 }finally{f.close();}
});
test('late response cannot add translation once its source becomes an unsafe layout container',async()=>{
 let resolve;
 const f=fixture('<p id="source">Normal source</p>',()=>new Promise(r=>resolve=r));
 try{
  f.shadow.getElementById('translate').click();await turn();f.w.document.getElementById('source').style.display='flex';
  resolve({ok:true,data:{translations:['迟到译文']}});await turn();assert.equal(f.w.document.querySelector('[data-local-lens-translation]'),null);
 }finally{f.close();}
});
test('ordinary page and article scrollers still translate while the host has an isolated reset',async()=>{
 const calls=[];
 const f=fixture('<body style="height:100vh;overflow:auto"><main style="height:300px;overflow:auto"><p id="scroll-text">A normal scrollable article</p></main></body>',async message=>{calls.push(message);return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const original=f.w.document.body.innerHTML;f.shadow.getElementById('translate').click();await turn();
  assert.equal(calls.length,1);assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  const host=f.w.document.getElementById('local-lens');assert.equal(host.style.getPropertyPriority('all'),'important');assert.equal(host.style.getPropertyPriority('position'),'important');
  f.shadow.getElementById('close').click();assert.equal(host.style.display,'none');assert.equal(host.style.getPropertyPriority('display'),'important');
  f.w.__localLens.show();assert.equal(host.style.display,'block');assert.equal(host.style.getPropertyPriority('display'),'important');
  f.shadow.getElementById('translate').click();assert.equal(f.w.document.body.innerHTML,original);
 }finally{f.close();}
});
test('completed translation is removed when its source changes to flex without a text mutation',async()=>{
 let calls=0;
 const f=fixture('<p id="source">A source with <a href="/guide">a link</a>.</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const source=f.w.document.getElementById('source'),link=source.querySelector('a');
  f.shadow.getElementById('translate').click();await turn();assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  const clock=windowClock.install(f.w);
  source.style.display='flex';await clock.advance(1000);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,0);assert.equal(source.querySelector('a'),link);assert.equal(calls,1);assert.match(f.shadow.getElementById('status').textContent,/^\d+ 段未翻译$/);
 }finally{f.close();}
});
test('ancestor layout class changes invalidate existing translations and safe restoration reuses the cached text',async()=>{
 let calls=0;
 const f=fixture('<style>.cropped{height:30px;overflow:hidden}</style><section id="container"><p id="source">A normal source</p></section>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const container=f.w.document.getElementById('container');
  f.shadow.getElementById('translate').click();await turn();assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  const clock=windowClock.install(f.w);
  container.className='cropped';await clock.advance(1000);assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,0);assert.equal(calls,1);
  container.className='';await clock.advance(1000);assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);assert.equal(calls,1);
 }finally{f.close();}
});
test('own translated span style and class mutations do not trigger another source scan',async()=>{
 let calls=0,reads;
 const f=fixture('<p>Keep original text</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};},undefined,{beforeInject:w=>{reads=sourceReads.install(w);}});
 try{
  f.shadow.getElementById('translate').click();await turn();
  const read=reads.total();assert.ok(read>0);
  const clock=windowClock.install(f.w);
  const translation=f.w.document.querySelector('[data-local-lens-translation]');translation.className='changed-by-page';translation.style.color='blue';
  await clock.advance(1000);assert.equal(reads.total(),read);assert.equal(calls,1);
 }finally{f.close();}
});
test('continuous unrelated style animation cannot starve source updates or unsafe translation cleanup',async()=>{
 let calls=0;
 const f=fixture('<div id="animation"></div><p id="source">Before update</p><p id="unsafe">Layout source</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,2);
  const clock=windowClock.install(f.w),animation=f.w.document.getElementById('animation');
  f.w.document.getElementById('source').firstChild.nodeValue='After update';f.w.document.getElementById('unsafe').style.display='flex';
  // The animation changes a style every 25 ms. Page changes are still scanned once a second.
  for(let tick=1;tick<40;tick++){animation.style.transform=`translateX(${tick}px)`;await clock.advance(25);}
  assert.equal(calls,1,'the first change waits for the full second');
  animation.style.transform='translateX(40px)';await clock.advance(25);
  assert.equal(f.w.document.getElementById('source').querySelector('[data-local-lens-translation]')?.textContent,'译 After update');
  assert.equal(f.w.document.getElementById('unsafe').querySelector('[data-local-lens-translation]'),null);assert.equal(calls,2);
 }finally{f.close();}
});

// Plan sections 3.1, 3.2, 3.4 and 3.6, plus panel behavior from work package 4.
const translateAll = async message => {
  if (message.action === 'translate') return {ok: true, data: {translations: message.texts.map(text => '译 ' + text)}};
  if (message.action === 'notes') return {ok: true, data: {notes: []}};
  return {ok: true, data: {}};
};
const translations = f => f.w.document.querySelectorAll('[data-local-lens-translation]');
function selectText(f, element) {
  const range = f.w.document.createRange();
  range.selectNodeContents(element);
  f.w.getSelection().removeAllRanges();
  f.w.getSelection().addRange(range);
  f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
}

test('every injected script loads while the page is loading without a body, and paragraphs parsed later are translated', async () => {
  const f = fixture('', translateAll, undefined, {beforeInject: w => {
    w.document.body.remove();
    assert.equal(w.document.readyState, 'loading');
    assert.equal(w.document.body, null);
  }});
  try {
    const host = f.w.document.getElementById('local-lens');
    assert.equal(host?.parentNode, f.w.document.documentElement);
    f.shadow.getElementById('translate').click();
    await turn();
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
    const body = f.w.document.createElement('body');
    body.innerHTML = '<p id="late">Paragraph parsed after the panel opened.</p>';
    f.w.document.documentElement.append(body);
    await turn();
    assert.equal(f.w.document.querySelector('#late [data-local-lens-translation]')?.textContent, '译 Paragraph parsed after the panel opened.');
  } finally {
    f.close();
  }
});

test('without a root element the reader still starts and listens, and the panel is attached once the root exists', async () => {
  const f = fixture('', translateAll, undefined, {beforeInject: w => {
    w.document.documentElement.remove();
    assert.equal(w.document.documentElement, null);
  }});
  try {
    assert.equal(typeof f.listener, 'function', 'the reader message listener is registered');
    assert.equal(f.w.document.getElementById('local-lens'), null);
    const replies = [];
    command(f, 'open', {}, reply => replies.push(reply));
    assert.deepEqual(replies.map(reply => reply.ok), [true], 'show() waits for the root instead of throwing');
    const root = f.w.document.createElement('html');
    f.w.document.append(root);
    await turn();
    const host = f.w.document.getElementById('local-lens');
    assert.equal(host?.parentNode, root);
    assert.equal(host.style.display, 'block');
    // show() takes the same path once the root exists: a removed panel comes back.
    host.remove();
    command(f, 'open', {}, reply => replies.push(reply));
    assert.equal(replies.at(-1).ok, true);
    assert.equal(f.w.document.getElementById('local-lens')?.parentNode, root);
  } finally {
    f.close();
  }
});

test('the panel has no pause, restore or refresh-notes buttons, and #translate is a switch', async () => {
  const calls = [];
  const f = fixture('<p>Hello world</p>', async message => {
    calls.push(message);
    return translateAll(message);
  });
  try {
    for (const id of ['cancel', 'restore', 'loadNotes', 'captions']) assert.equal(f.shadow.getElementById(id), null, id);
    const toggle = f.shadow.getElementById('translate');
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    toggle.click();
    await turn();
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(translations(f).length, 1);
    toggle.click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(translations(f).length, 0);
    toggle.click();
    await turn();
    assert.equal(translations(f).length, 1);
    assert.equal(ofAction(calls, 'translate').length, 1, 'switching on again reuses the cached translation');
  } finally {
    f.close();
  }
});

test('progress shows done and total as numbers', async () => {
  let resolve;
  const f = fixture('<p>One sentence</p><p>Two sentence</p>', message => new Promise(r => resolve = () => r(translateAll(message))));
  try {
    f.shadow.getElementById('translate').click();
    await turn();
    assert.equal(f.shadow.getElementById('progress').textContent, '0/2');
    assert.equal(f.shadow.querySelector('.panel').dataset.page, 'busy');
    resolve();
    await turn();
    await turn();
    assert.equal(f.shadow.getElementById('progress').textContent, '2/2');
    assert.equal(f.shadow.querySelector('.panel').dataset.page, 'on');
  } finally {
    f.close();
  }
});

test('closing the panel only hides it: translation keeps working and reopening changes nothing', async () => {
  const calls = [];
  const f = fixture('<p>First paragraph</p>', async message => {
    calls.push(message);
    return translateAll(message);
  });
  try {
    f.shadow.getElementById('translate').click();
    await turn();
    const clock = windowClock.install(f.w);
    f.shadow.getElementById('close').click();
    assert.equal(f.w.document.querySelector('#local-lens').style.display, 'none');
    const added = f.w.document.createElement('p');
    added.textContent = 'Added while closed';
    f.w.document.body.append(added);
    await clock.advance(1000);
    assert.equal(translations(f).length, 2, 'new content is still translated while the panel is hidden');
    assert.equal(added.querySelector('[data-local-lens-translation]')?.textContent, '译 Added while closed');
    f.w.__localLens.show();
    await turn();
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
  } finally {
    f.close();
  }
});

test('a translation removed by the host page is re-inserted from the cache', async () => {
  const calls = [];
  const f = fixture('<p id="source">Host page text</p>', async message => {
    calls.push(message);
    return translateAll(message);
  });
  try {
    f.shadow.getElementById('translate').click();
    await turn();
    const clock = windowClock.install(f.w);
    translations(f)[0].remove();
    await clock.advance(1000);
    assert.equal(f.w.document.querySelector('#source [data-local-lens-translation]')?.textContent, '译 Host page text');
    assert.equal(ofAction(calls, 'translate').length, 1);
  } finally {
    f.close();
  }
});

test('the translatePage reader command turns translation on and never toggles it off', async () => {
  const f = fixture('<p>Paragraph</p>', translateAll);
  try {
    const invoke = () => f.listener({action: 'reader', command: 'translatePage', pageUrl: f.w.location.href}, {id: 'test-lens'}, () => {});
    invoke();
    await turn();
    invoke();
    await turn();
    assert.equal(translations(f).length, 1);
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
  } finally {
    f.close();
  }
});

test('a model error keeps the switch on and shows the error with a retry action', async () => {
  const {api, instances} = stubTranslator();
  const f = fixture('<p>Paragraph</p>', translateAll, undefined, {translator: api});
  try {
    const [engine] = instances;
    engine.emit({state: 'on', done: 20, total: 21, error: '模型不可用'});
    assert.match(f.shadow.getElementById('status').textContent, /模型不可用/);
    assert.equal(f.shadow.querySelector('.panel').dataset.page, 'error');
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
    assert.equal(f.shadow.getElementById('progress').textContent, '20/21');
    assert.equal(f.shadow.getElementById('retry').hidden, false);
    assert.equal(f.shadow.getElementById('reconnect').hidden, true);
    f.shadow.getElementById('retry').click();
    assert.equal(engine.calls.retry, 1);
    engine.emit({state: 'on', done: 20, total: 21, busy: true, error: ''});
    assert.equal(f.shadow.getElementById('retry').hidden, true);
    assert.equal(f.shadow.getElementById('status').textContent, '');
  } finally {
    f.close();
  }
});

test('selection actions render only while the page has selected text', async () => {
  const f = fixture('<p id="text">Some selectable words</p><p id="other">Other</p>', translateAll);
  try {
    const actions = f.shadow.getElementById('selectionActions');
    assert.equal(actions.hidden, true);
    selectText(f, f.w.document.getElementById('text'));
    assert.equal(actions.hidden, false);
    // Focus moving into the panel keeps the captured selection.
    f.shadow.getElementById('question').focus();
    f.w.getSelection().removeAllRanges();
    f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
    assert.equal(actions.hidden, false);
    // Clicking blank page space clears it.
    f.shadow.getElementById('question').blur();
    f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
    assert.equal(actions.hidden, true);
  } finally {
    f.close();
  }
});

test('a selection over 24000 characters gives the same error from the panel and the context menu, without a request', async () => {
  const calls = [];
  const long = 'a'.repeat(24001);
  const f = fixture(`<p id="long">${long}</p>`, async message => {
    calls.push(message);
    return translateAll(message);
  });
  try {
    selectText(f, f.w.document.getElementById('long'));
    f.shadow.getElementById('selection').click();
    await turn();
    const panelError = f.shadow.getElementById('status').textContent;
    assert.match(panelError, /24000/);
    const sent = [];
    f.listener({action: 'reader', command: 'translateSelection', text: long, pageUrl: f.w.location.href}, {id: 'test-lens'}, reply => sent.push(reply));
    assert.equal(sent[0].ok, false);
    assert.equal(sent[0].error, panelError);
    assert.equal(ofAction(calls, 'translate').length, 0);
  } finally {
    f.close();
  }
});

test('the selection card opens below the selection, saves original, translation and source, and closes on Escape or outside click', async () => {
  const calls = [];
  const f = fixture('<p id="text">Selected sentence here.</p><p id="other">Elsewhere</p>', async message => {
    calls.push(message);
    return translateAll(message);
  });
  try {
    selectText(f, f.w.document.getElementById('text'));
    f.shadow.getElementById('selection').click();
    await turn();
    const cardHost = f.w.document.getElementById('local-lens-card');
    assert.ok(cardHost, 'the card has its own host');
    assert.equal(cardHost.style.getPropertyValue('position'), 'absolute');
    const card = f.card.querySelector('.card');
    assert.equal(card.hidden, false);
    assert.equal(f.card.getElementById('cardText').textContent, '译 Selected sentence here.');
    f.w.history.replaceState({}, '', '#later');
    f.card.getElementById('cardSave').click();
    await turn();
    assert.deepEqual({...ofAction(calls, 'saveNote').at(-1).note}, {
      text: '译 Selected sentence here.',
      url: 'https://example.com/article',
      title: '',
      selection: 'Selected sentence here.',
    });
    f.w.document.dispatchEvent(new f.w.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    assert.equal(card.hidden, true);
    f.shadow.getElementById('selection').click();
    await turn();
    assert.equal(card.hidden, false);
    f.w.document.getElementById('other').dispatchEvent(new f.w.MouseEvent('pointerdown', {bubbles: true}));
    assert.equal(card.hidden, true);
  } finally {
    f.close();
  }
});

test('the selection card closes when the page selection changes', async () => {
  const f = fixture('<p id="text">Selected sentence here.</p><p id="other">Another sentence</p>', translateAll);
  try {
    selectText(f, f.w.document.getElementById('text'));
    f.shadow.getElementById('selection').click();
    await turn();
    assert.equal(f.card.querySelector('.card').hidden, false);
    selectText(f, f.w.document.getElementById('other'));
    assert.equal(f.card.querySelector('.card').hidden, true);
  } finally {
    f.close();
  }
});

test('explain answers in the target language and reads only the non-secret display keys from storage', async () => {
  const calls = [];
  const reads = [];
  const f = fixture('<p id="text">Serendipity</p>', async message => {
    calls.push(message);
    return message.action === 'ask' ? {ok: true, data: {answer: '説明'}} : translateAll(message);
  }, undefined, {storage: async keys => {
    reads.push(keys);
    return {targetLanguage: '日本語'};
  }});
  try {
    await turn();
    // The content script and the caption module read storage. Only non-secret display keys are asked for.
    const asked = reads.flatMap(keys => typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys));
    assert.ok(asked.length > 0);
    assert.deepEqual(asked.filter(key => !['targetLanguage', 'provider', 'model'].includes(key)), []);
    selectText(f, f.w.document.getElementById('text'));
    f.shadow.getElementById('explain').click();
    await turn();
    const ask = ofAction(calls, 'ask')[0];
    assert.match(ask.question, /日本語/);
    assert.equal(ask.context, 'Serendipity');
    assert.equal(typeof ask.requestId, 'string');
  } finally {
    f.close();
  }
});

test('translations carry a lang attribute from the target language, and none when it is unclear', async () => {
  for (const [language, expected] of [['简体中文', 'zh-CN'], ['English', 'en'], ['Klingon', '']]) {
    const f = fixture('<p>Paragraph</p>', translateAll, undefined, {storage: async () => ({targetLanguage: language})});
    try {
      await turn();
      f.shadow.getElementById('translate').click();
      await turn();
      assert.equal(translations(f)[0].getAttribute('lang') || '', expected, language);
    } finally {
      f.close();
    }
  }
});

test('save-answer renders only when there is an answer', async () => {
  const f = fixture('<p>Article</p>', async message => message.action === 'ask' ? {ok: true, data: {answer: 'An answer'}} : translateAll(message));
  try {
    assert.equal(f.shadow.getElementById('saveAnswer').hidden, true);
    f.shadow.getElementById('question').value = 'Why?';
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(f.shadow.getElementById('saveAnswer').hidden, false);
  } finally {
    f.close();
  }
});

test('opening the notes tab loads notes without a refresh button', async () => {
  const calls = [];
  const f = fixture('<p>Article</p>', async message => {
    calls.push(message);
    return message.action === 'notes' ? {ok: true, data: {notes: [{text: 'Saved note', url: 'https://example.com/a', title: 'A'}]}} : translateAll(message);
  });
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    assert.equal(ofAction(calls, 'notes').length, 1);
    assert.match(f.shadow.getElementById('noteList').textContent, /Saved note/);
    assert.equal(f.shadow.getElementById('noteCount').textContent, '1');
  } finally {
    f.close();
  }
});

test('a #fragment change keeps translations and drafts; a new path clears them', async () => {
  const f = fixture('<p>Paragraph</p>', async message => message.action === 'ask' ? {ok: true, data: {answer: 'Answer'}} : translateAll(message));
  try {
    f.shadow.getElementById('translate').click();
    await turn();
    f.shadow.getElementById('question').value = 'Draft';
    f.shadow.getElementById('ask').click();
    await turn();
    f.w.history.pushState({}, '', '#section-2');
    await wait(750);
    assert.equal(translations(f).length, 1);
    assert.equal(f.shadow.getElementById('question').value, 'Draft');
    assert.equal(f.shadow.getElementById('answer').textContent, 'Answer');
    f.w.history.pushState({}, '', '/other?page=2');
    await wait(750);
    assert.equal(translations(f).length, 0);
    assert.equal(f.shadow.getElementById('question').value, '');
    assert.equal(f.shadow.getElementById('answer').textContent, '');
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'false');
  } finally {
    f.close();
  }
});

test('notes use the address captured with the selection', async () => {
  const calls = [];
  const f = fixture('<p id="text">Quoted words</p>', async message => {
    calls.push(message);
    return translateAll(message);
  }, 'https://example.com/article#intro');
  try {
    selectText(f, f.w.document.getElementById('text'));
    f.w.history.replaceState({}, '', '#later');
    f.shadow.getElementById('saveSelection').click();
    await turn();
    const note = ofAction(calls, 'saveNote')[0].note;
    assert.equal(note.url, 'https://example.com/article#intro');
    assert.equal(note.selection, 'Quoted words');
  } finally {
    f.close();
  }
});

test('dragging ends on pointercancel and lostpointercapture', () => {
  const f = fixture('<p>Paragraph</p>', translateAll);
  try {
    const header = f.shadow.querySelector('header');
    header.setPointerCapture = () => {};
    const host = f.w.document.getElementById('local-lens');
    const pointer = (type, x) => header.dispatchEvent(new f.w.MouseEvent(type, {clientX: x, clientY: 100, bubbles: true}));
    for (const end of ['pointercancel', 'lostpointercapture']) {
      pointer('pointerdown', 100);
      pointer('pointermove', 150);
      const moved = host.style.getPropertyValue('left');
      pointer(end, 150);
      pointer('pointermove', 400);
      assert.equal(host.style.getPropertyValue('left'), moved, end);
    }
  } finally {
    f.close();
  }
});

test('the panel is attached again when the host page removed it', () => {
  const f = fixture('<p>Paragraph</p>', translateAll);
  try {
    f.w.document.getElementById('local-lens').remove();
    f.listener({action: 'reader', command: 'open', pageUrl: f.w.location.href}, {id: 'test-lens'}, () => {});
    assert.ok(f.w.document.getElementById('local-lens')?.isConnected);
  } finally {
    f.close();
  }
});

test('captions use LocalLensCaptions and the panel keeps only a switch', async () => {
  const created = [];
  const captions = {
    create(options) {
      const instance = {options, started: 0, stopped: 0, start() { this.started++; }, stop() { this.stopped++; }};
      created.push(instance);
      return instance;
    },
  };
  const f = fixture('<p>Video page</p>', translateAll, 'https://www.youtube.com/watch?v=abc', {captions});
  try {
    const toggle = f.shadow.getElementById('youtube');
    assert.equal(created.length, 1);
    assert.equal(toggle.hidden, true, 'hidden until captions.js reports the page is available');
    created[0].options.onState({enabled: false, available: true, error: '', noCaptions: false});
    assert.equal(toggle.hidden, false);
    toggle.click();
    assert.equal(created[0].started, 1);
    created[0].options.onState({enabled: true, available: true, error: '', noCaptions: false});
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    toggle.click();
    assert.equal(created[0].stopped, 1);
    assert.equal(await created[0].options.translate('Hello'), '译 Hello');
  } finally {
    f.close();
  }
});

test('without captions.js the caption switch stays hidden and the panel still works', async () => {
  const f = fixture('<p>Video page</p>', translateAll, 'https://www.youtube.com/watch?v=abc', {withoutCaptions: true});
  try {
    const toggle = f.shadow.getElementById('youtube');
    assert.equal(f.w.LocalLensCaptions, undefined);
    assert.equal(toggle.hidden, true);
    toggle.click();
    f.shadow.getElementById('translate').click();
    await turn();
    assert.equal(translations(f).length, 1);
  } finally {
    f.close();
  }
});

test('a selected tab closes again, and status tone tells confirmations from errors', async () => {
  const f = fixture('<p id="text">Quoted words</p>', translateAll);
  try {
    const notesTab = f.shadow.querySelector('[data-tab="notes"]');
    notesTab.click();
    await turn();
    assert.equal(notesTab.getAttribute('aria-selected'), 'true');
    assert.equal(f.shadow.querySelector('[data-view="notes"]').hidden, false);
    notesTab.click();
    assert.equal(notesTab.getAttribute('aria-selected'), 'false');
    assert.equal(f.shadow.querySelector('[data-view="notes"]').hidden, true);
    const status = f.shadow.getElementById('status');
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(status.dataset.tone, 'error');
    assert.notEqual(status.textContent, '');
    selectText(f, f.w.document.getElementById('text'));
    f.shadow.getElementById('saveSelection').click();
    await turn();
    assert.equal(status.dataset.tone, 'ok');
  } finally {
    f.close();
  }
});

// Review round 1: B2 (selection by range), B3 (command after SPA navigation), B7 (captions in content.js).
function rangeSelect(f, node, start, end, notify = true) {
  const range = f.w.document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  f.w.getSelection().removeAllRanges();
  f.w.getSelection().addRange(range);
  if (notify) f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
}

test('opening the panel reads a selection made before it opened', async () => {
  const f = fixture('<p id="text">Some selectable words</p>', translateAll);
  try {
    const actions = f.shadow.getElementById('selectionActions');
    assert.equal(actions.hidden, true);
    rangeSelect(f, f.w.document.getElementById('text').firstChild, 0, 4, false);
    f.w.__localLens.show();
    assert.equal(actions.hidden, false);
  } finally {
    f.close();
  }
});

test('the same words selected at another place replace the card and the note address', async () => {
  const calls = [];
  const f = fixture('<p>Same words. <span id="b">Same words.</span></p>', async message => {
    calls.push(message);
    return translateAll(message);
  }, 'https://example.com/article#one');
  try {
    const first = f.w.document.querySelector('p').firstChild;
    rangeSelect(f, first, 0, 11);
    f.shadow.getElementById('selection').click();
    await turn();
    const card = f.card.querySelector('.card');
    assert.equal(card.hidden, false);
    f.w.history.replaceState({}, '', '#two');
    rangeSelect(f, f.w.document.getElementById('b').firstChild, 0, 11);
    assert.equal(card.hidden, true, 'a different range closes the old card');
    f.shadow.getElementById('saveSelection').click();
    await turn();
    assert.equal(ofAction(calls, 'saveNote').at(-1).note.url, 'https://example.com/article#two');
  } finally {
    f.close();
  }
});

test('a translatePage command right after a SPA path change starts translation on the new page', async () => {
  const f = fixture('<p>Hello</p>', translateAll);
  try {
    f.shadow.getElementById('translate').click();
    await turn();
    assert.equal(translations(f).length, 1);
    f.w.history.pushState({}, '', '/next');
    let answer;
    f.listener({action: 'reader', command: 'translatePage', pageUrl: 'https://example.com/next'}, {id: 'test-lens'}, value => answer = value);
    assert.equal(answer.ok, true);
    await turn();
    await turn();
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
    assert.equal(translations(f).length, 1);
    await wait(750);
    assert.equal(f.shadow.getElementById('translate').getAttribute('aria-pressed'), 'true');
  } finally {
    f.close();
  }
});

function captionFixture(url = 'https://www.youtube.com/watch?v=abc') {
  const calls = [];
  const created = [];
  const captions = {
    create(options) {
      const instance = {options, stopped: 0, start() {}, stop() { this.stopped++; options.onState({enabled: false}); }};
      created.push(instance);
      return instance;
    },
  };
  const f = fixture('<p>Video</p>', message => {
    calls.push(message);
    return message.action === 'cancel' ? Promise.resolve({ok: true}) : new Promise(() => {});
  }, url, {captions});
  return {f, calls, created};
}

test('captions: the content script never stops them on its own, not for an anchor and not for a v change', async () => {
  const {f, created} = captionFixture();
  try {
    created[0].options.onState({enabled: true, available: true});
    f.w.history.pushState({}, '', '#t=30');
    await wait(750);
    assert.equal(created[0].stopped, 0);
    f.w.history.pushState({}, '', '/watch?v=abc&t=30');
    await wait(750);
    assert.equal(created[0].stopped, 0, 'other query parameters keep captions on');
    f.w.history.pushState({}, '', '/watch?v=xyz');
    await wait(750);
    assert.equal(created[0].stopped, 0, 'switching video belongs to captions.js');
  } finally {
    f.close();
  }
});

test('captions: stopping cancels the request in flight', async () => {
  const {f, calls, created} = captionFixture();
  try {
    created[0].options.onState({enabled: true, available: true});
    created[0].options.translate('Hello').catch(() => {});
    await turn();
    const [request] = ofAction(calls, 'translate');
    f.shadow.getElementById('youtube').click();
    created[0].options.onState({enabled: false});
    assert.deepEqual(ofAction(calls, 'cancel').map(message => message.requestId), [request.requestId]);
    // A request made after the restart is a new one and is not cancelled.
    created[0].options.onState({enabled: true});
    created[0].options.translate('Again').catch(() => {});
    await turn();
    assert.equal(ofAction(calls, 'cancel').length, 1);
  } finally {
    f.close();
  }
});

test('captions: a video switch keeps caption translation on and the new video is translated', async () => {
  const sent = [];
  const f = fixture('<div id="movie_player"><span class="ytp-caption-segment">First cue</span></div>', async message => {
    sent.push(message);
    return {ok: true, data: {translations: ['Translated caption']}};
  }, 'https://www.youtube.com/watch?v=first');
  try {
    await turn();
    const toggle = f.shadow.getElementById('youtube');
    toggle.click();
    await turn();
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    f.w.history.pushState({}, '', '?v=second');
    f.w.document.querySelector('.ytp-caption-segment').textContent = 'Second cue';
    f.w.document.dispatchEvent(new f.w.Event('yt-navigate-finish'));
    await wait(750);
    assert.equal(toggle.getAttribute('aria-pressed'), 'true', 'switching video keeps captions on');
    assert.deepEqual(sent.filter(m => m.action === 'translate').map(m => m.texts[0]), ['First cue', 'Second cue']);
  } finally {
    f.close();
  }
});

test('translate messages carry the language the content script read, and the reply language labels the result', async () => {
  const sent = [];
  const f = fixture('<p id="a">Whole paragraph.</p>', async message => {
    sent.push(message);
    return {ok: true, data: {translations: ['Result'], targetLanguage: 'English'}};
  }, undefined, {storage: async () => ({targetLanguage: 'English'})});
  try {
    await turn();
    f.shadow.getElementById('translate').click();
    await wait(30);
    assert.equal(sent[0].targetLanguage, 'English');
    const node = f.w.document.querySelector('[data-local-lens-translation]');
    assert.equal(node.textContent, 'Result');
    assert.equal(node.lang, 'en');
  } finally {
    f.close();
  }
});

test('a reply in another language than the content script reads is not shown, and the paragraph is sent again', async () => {
  const sent = [];
  const f = fixture('<p id="a">Whole paragraph.</p>', async message => {
    sent.push(message);
    return {ok: true, data: {translations: ['R' + sent.length], targetLanguage: sent.length === 1 ? 'English' : 'French'}};
  }, undefined, {storage: async () => ({targetLanguage: 'French'})});
  try {
    await turn();
    f.shadow.getElementById('translate').click();
    await wait(60);
    assert.deepEqual(sent.map(m => m.targetLanguage), ['French', 'French']);
    const node = f.w.document.querySelector('[data-local-lens-translation]');
    assert.equal(node.textContent, 'R2');
    assert.equal(node.lang, 'fr');
  } finally {
    f.close();
  }
});

// Work package 4 of round 2: error actions, hidden panel, notes deletion and small fixes.
function stubTranslator() {
  const instances = [];
  const api = {
    create(options) {
      const engine = {
        options, state: 'off', languages: [], calls: {start: 0, stop: 0, pause: 0, retry: 0, reset: 0},
        emit(changes) {
          options.onState({state: engine.state, done: 0, total: 0, skipped: 0, busy: false, error: '', ...changes});
        },
        start() { engine.calls.start++; engine.state = 'on'; },
        stop() { engine.calls.stop++; engine.state = 'off'; },
        pause() { engine.calls.pause++; },
        retry() { engine.calls.retry++; },
        reset() { engine.calls.reset++; },
        setLanguage(value) { engine.languages.push(value); },
        concurrency: [],
        setConcurrency(value) { engine.concurrency.push(value); },
        restart() { engine.calls.restart = (engine.calls.restart || 0) + 1; },
      };
      instances.push(engine);
      return engine;
    },
  };
  return {api, instances};
}
const RECONNECT = '连接已失效，请重新连接。';

test('a reply with reconnect:true shows a reconnect action that asks the background to open the pairing page', async () => {
  const calls = [];
  const {api, instances} = stubTranslator();
  const f = fixture('<p>Paragraph</p>', async message => {
    calls.push(message);
    if (message.action === 'translate' || message.action === 'ask') {
      return message.texts?.[0] === 'Other' ? {ok: false, error: '模型不可用'} : {ok: false, status: 401, reconnect: true, error: RECONNECT};
    }
    return {ok: true};
  }, undefined, {translator: api});
  try {
    const [engine] = instances;
    await engine.options.translate(['Hi'], undefined, '简体中文').catch(() => {});
    engine.emit({state: 'on', error: RECONNECT});
    assert.equal(f.shadow.getElementById('reconnect').hidden, false);
    assert.equal(f.shadow.getElementById('retry').hidden, false);
    f.shadow.getElementById('reconnect').click();
    await turn();
    assert.equal(ofAction(calls, 'reconnect').length, 1);
    // An ordinary error has no reconnect action.
    f.shadow.getElementById('question').value = 'Why?';
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(f.shadow.getElementById('status').textContent, RECONNECT);
    assert.equal(f.shadow.getElementById('reconnect').hidden, false);
    assert.equal(f.shadow.getElementById('retry').hidden, true);
    await engine.options.translate(['Other'], undefined, '简体中文').catch(() => {});
    engine.emit({state: 'on', error: '模型不可用'});
    assert.equal(f.shadow.getElementById('reconnect').hidden, true, 'the page error was not a reconnect error');
  } finally {
    f.close();
  }
});

test('closing the panel does not pause the page translation or stop captions', async () => {
  const {api, instances} = stubTranslator();
  const created = [];
  const captions = {create(options) {
    const instance = {options, stopped: 0, start() {}, stop() { this.stopped++; }};
    created.push(instance);
    return instance;
  }};
  const f = fixture('<p>Paragraph</p>', translateAll, 'https://www.youtube.com/watch?v=abc', {translator: api, captions});
  try {
    instances[0].state = 'on';
    created[0].options.onState({enabled: true, available: true});
    f.shadow.getElementById('close').click();
    assert.equal(instances[0].calls.pause, 0);
    assert.equal(instances[0].calls.stop, 0);
    assert.equal(created[0].stopped, 0);
    f.w.__localLens.show();
    assert.equal(instances[0].calls.start, 0, 'reopening does not restart a running translation');
  } finally {
    f.close();
  }
});

test('a folded panel opens by itself when an error arrives', async () => {
  const f = fixture('<p>Paragraph</p>', translateAll);
  try {
    f.shadow.getElementById('fold').click();
    assert.ok(f.shadow.querySelector('.panel').classList.contains('collapsed'));
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(f.shadow.querySelector('.panel').classList.contains('collapsed'), false);
    assert.notEqual(f.shadow.getElementById('status').textContent, '');
  } finally {
    f.close();
  }
});

test('a caption hint disappears once captions recover', async () => {
  const created = [];
  const captions = {create(options) {
    const instance = {options, start() {}, stop() {}};
    created.push(instance);
    return instance;
  }};
  const f = fixture('<p>Video</p>', translateAll, 'https://www.youtube.com/watch?v=abc', {captions});
  try {
    const status = f.shadow.getElementById('status');
    created[0].options.onState({enabled: true, available: true, noCaptions: true});
    assert.notEqual(status.textContent, '');
    created[0].options.onState({enabled: true, available: true, noCaptions: false});
    assert.equal(status.textContent, '');
    created[0].options.onState({enabled: true, available: true, error: '字幕翻译失败'});
    assert.equal(status.textContent, '字幕翻译失败');
    created[0].options.onState({enabled: true, available: true, error: ''});
    assert.equal(status.textContent, '');
    // A message from something else is not wiped by a caption update.
    f.shadow.getElementById('ask').click();
    await turn();
    const other = status.textContent;
    assert.notEqual(other, '');
    created[0].options.onState({enabled: true, available: true, noCaptions: false});
    assert.equal(status.textContent, other);
  } finally {
    f.close();
  }
});

test('a selection over the limit blocks translate and explain only; ask and save leave it out', async () => {
  const calls = [];
  const f = fixture('<p id="long"></p>', async message => {
    calls.push(message);
    if (message.action === 'ask') return {ok: true, data: {answer: 'A'}};
    return translateAll(message);
  });
  try {
    f.w.document.getElementById('long').textContent = 'x'.repeat(24001);
    selectText(f, f.w.document.getElementById('long'));
    f.shadow.getElementById('selection').click();
    f.shadow.getElementById('explain').click();
    await turn();
    assert.equal(ofAction(calls, 'translate').length, 0);
    assert.equal(ofAction(calls, 'ask').length, 0);
    f.shadow.getElementById('question').value = 'Why?';
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(ofAction(calls, 'ask').length, 1);
    assert.equal(ofAction(calls, 'ask')[0].context, '');
    f.shadow.getElementById('save').click();
    await turn();
    const note = ofAction(calls, 'saveNote').at(-1).note;
    assert.equal(note.text, 'Why?');
    assert.equal(note.selection, '');
    assert.equal(f.shadow.getElementById('context').hidden, true, 'no tag for a selection that will not be sent');
  } finally {
    f.close();
  }
});

test('a selection that a question will carry shows as a tag that can be removed', async () => {
  const calls = [];
  const f = fixture('<p id="a">First words</p><p id="b">Second words</p>', async message => {
    calls.push(message);
    return message.action === 'ask' ? {ok: true, data: {answer: 'A'}} : translateAll(message);
  });
  try {
    const tag = f.shadow.getElementById('context');
    assert.equal(tag.hidden, true);
    selectText(f, f.w.document.getElementById('a'));
    assert.equal(tag.hidden, false);
    assert.equal(f.shadow.getElementById('contextText').textContent, 'First words');
    f.shadow.getElementById('contextClear').click();
    assert.equal(tag.hidden, true);
    f.shadow.getElementById('question').value = 'Why?';
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(ofAction(calls, 'ask')[0].context, '');
    selectText(f, f.w.document.getElementById('b'));
    assert.equal(tag.hidden, false);
    assert.equal(f.shadow.getElementById('contextText').textContent, 'Second words');
    f.shadow.getElementById('ask').click();
    await turn();
    assert.equal(ofAction(calls, 'ask')[1].context, 'Second words');
  } finally {
    f.close();
  }
});

test('saving a note while the notes tab is open refreshes the list and count', async () => {
  let stored = [{id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'}];
  const f = fixture('<p>Article</p>', async message => {
    if (message.action === 'notes') return {ok: true, data: {notes: stored}};
    if (message.action === 'saveNote') {
      stored = [...stored, {id: 'n2', text: message.note.text, url: message.note.url, title: ''}];
      return {ok: true, data: {note: {id: 'n2'}}};
    }
    return translateAll(message);
  });
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    assert.equal(f.shadow.getElementById('noteCount').textContent, '1');
    f.shadow.getElementById('question').value = 'Second thought';
    f.shadow.getElementById('save').click();
    await turn();
    await turn();
    assert.equal(f.shadow.getElementById('noteCount').textContent, '2');
    assert.match(f.shadow.getElementById('noteList').textContent, /Second thought/);
    assert.equal(f.shadow.getElementById('status').dataset.tone, 'ok', 'the saved confirmation survives the refresh');
  } finally {
    f.close();
  }
});

test('a context-menu card is not closed by the selection change that follows it', async () => {
  const f = fixture('<p>A page paragraph.</p>', translateAll);
  try {
    let live = 'Captured selection';
    f.w.getSelection = () => ({toString: () => live});
    f.listener({action: 'reader', command: 'translateSelection', text: 'Captured selection', pageUrl: f.w.location.href}, {id: 'test-lens'}, () => {});
    await turn();
    const card = f.card.querySelector('.card');
    assert.equal(card.hidden, false);
    live = '';
    f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
    live = 'Something else';
    f.w.document.dispatchEvent(new f.w.Event('selectionchange'));
    assert.equal(card.hidden, false);
    f.w.document.dispatchEvent(new f.w.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    assert.equal(card.hidden, true);
  } finally {
    f.close();
  }
});

test('a failed save on the selection card is visible on the card', async () => {
  const f = fixture('<p id="text">Selected sentence here.</p>', async message => message.action === 'saveNote' ? {ok: false, error: '存储失败'} : translateAll(message));
  try {
    selectText(f, f.w.document.getElementById('text'));
    f.shadow.getElementById('selection').click();
    await turn();
    f.shadow.getElementById('fold').click();
    f.card.getElementById('cardSave').click();
    await turn();
    assert.equal(f.card.getElementById('cardSave').textContent, '重试');
    assert.equal(f.card.getElementById('cardSave').title, '存储失败');
    assert.equal(f.card.getElementById('cardSave').disabled, false);
    assert.equal(f.shadow.querySelector('.panel').classList.contains('collapsed'), false, 'the error also opens the folded panel');
  } finally {
    f.close();
  }
});

test('the stale-page message is one sentence everywhere', async () => {
  const f = fixture('<p>Paragraph</p>', translateAll);
  try {
    const sent = [];
    f.listener({action: 'reader', command: 'open', pageUrl: 'https://example.com/other'}, {id: 'test-lens'}, reply => sent.push(reply));
    assert.equal(sent[0].error, '网页已切换，请重新打开。');
  } finally {
    f.close();
  }
});

test('the header shows the model and target language as data', async () => {
  const f = fixture('<p>Paragraph</p>', translateAll, undefined, {storage: async () => ({targetLanguage: 'English', provider: 'deepseek', model: 'deepseek-chat'})});
  try {
    assert.equal(f.shadow.getElementById('meta').textContent, 'qwen3:4b · 简体中文');
    await turn();
    assert.equal(f.shadow.getElementById('meta').textContent, 'deepseek-chat · English');
  } finally {
    f.close();
  }
});

test('the translator gets one request at a time for Ollama and four for every other service', async () => {
  for (const [provider, expected] of [['ollama', 1], ['deepseek', 4], ['custom-x', 4]]) {
    const {api, instances} = stubTranslator();
    const f = fixture('<p>Paragraph</p>', translateAll, undefined, {translator: api, storage: async () => ({provider})});
    try {
      assert.equal(instances[0].options.concurrency, 1, 'Ollama is the safe default before storage answers');
      await turn();
      // The starting value is passed at creation; a stored service arrives later through setConcurrency().
      const engine = instances[0];
      assert.equal(engine.concurrency.at(-1) ?? engine.options.concurrency, expected, provider);
    } finally {
      f.close();
    }
  }
});

test('a provider change sets the new concurrency and restarts the engine; an unchanged provider does not', async () => {
  const {api, instances} = stubTranslator();
  const listeners = [];
  const change = (...args) => listeners.forEach(fn => fn(...args));
  const f = fixture('<p>Paragraph</p>', translateAll, undefined, {
    translator: api,
    storage: async () => ({provider: 'deepseek'}),
    onChanged: {addListener: fn => { listeners.push(fn); }},
  });
  try {
    await turn();
    const engine = instances[0];
    const restartsBefore = engine.calls.restart || 0;
    assert.equal(engine.concurrency.at(-1), 4);
    change({model: {newValue: 'other'}}, 'local');
    change({provider: {newValue: 'deepseek'}}, 'local');
    assert.equal(engine.calls.restart || 0, restartsBefore);
    change({provider: {newValue: 'ollama'}}, 'local');
    assert.equal(engine.concurrency.at(-1), 1);
    assert.equal(engine.calls.restart, restartsBefore + 1);
  } finally {
    f.close();
  }
});

test('one batch succeeding does not clear the reconnect mark of another failed batch', async () => {
  const {api, instances} = stubTranslator();
  const f = fixture('<p>Paragraph</p>', async message => {
    if (message.action === 'translate') {
      return message.texts[0] === 'Bad' ? {ok: false, status: 401, reconnect: true, error: RECONNECT} : {ok: true, data: {translations: message.texts.map(x => 'T' + x)}};
    }
    return {ok: true};
  }, undefined, {translator: api});
  try {
    const [engine] = instances;
    const failed = engine.options.translate(['Bad'], undefined, '简体中文').catch(() => {});
    await engine.options.translate(['Good'], undefined, '简体中文');
    await failed;
    engine.emit({state: 'on', error: RECONNECT});
    assert.equal(f.shadow.getElementById('reconnect').hidden, false);
  } finally {
    f.close();
  }
});

test('a caption error that needs a new pairing shows reconnect and keeps retry for the page error', async () => {
  const calls = [];
  const created = [];
  const captions = {create(options) { const i = {options, start() {}, stop() {}}; created.push(i); return i; }};
  const {api, instances} = stubTranslator();
  const f = fixture('<p>Video</p>', async message => {
    calls.push(message);
    return {ok: false, status: 401, reconnect: true, error: RECONNECT};
  }, 'https://www.youtube.com/watch?v=abc', {captions, translator: api});
  try {
    created[0].options.onState({enabled: true, available: true});
    await created[0].options.translate('Hello').catch(() => {});
    created[0].options.onState({error: RECONNECT});
    assert.equal(f.shadow.getElementById('reconnect').hidden, false);
    instances[0].emit({state: 'on', error: '模型不可用'});
    created[0].options.onState({error: RECONNECT});
    assert.equal(f.shadow.getElementById('retry').hidden, false, 'the page error keeps its retry');
    assert.equal(f.shadow.getElementById('reconnect').hidden, false);
  } finally {
    f.close();
  }
});

test('a selection card with a reconnect error offers the reconnect action', async () => {
  const calls = [];
  const f = fixture('<p id="p">Hello world</p>', async message => {
    calls.push(message);
    if (message.action === 'translate') return {ok: false, status: 401, reconnect: true, error: RECONNECT};
    return {ok: true};
  });
  try {
    f.listener({action: 'reader', command: 'translateSelection', text: 'Captured selection', pageUrl: f.w.location.href}, {id: 'test-lens'}, () => {});
    await turn();
    await turn();
    const button = f.card.getElementById('cardReconnect');
    assert.ok(button && !button.hidden);
    button.click();
    await turn();
    assert.equal(ofAction(calls, 'reconnect').length, 1);
  } finally {
    f.close();
  }
});

test('deleting two notes then undo restores both and sends nothing', async () => {
  const {f, calls} = notesFixture([
    {id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'},
    {id: 'n2', text: 'Second', url: 'https://example.com/b', title: 'B'},
    {id: 'n3', text: 'Third', url: 'https://example.com/c', title: 'C'},
  ]);
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    noteRows(f)[0].querySelector('[data-delete]').click();
    noteRows(f)[0].querySelector('[data-delete]').click();
    assert.equal(noteRows(f).length, 1);
    f.shadow.getElementById('undo').click();
    assert.deepEqual([...noteRows(f)].map(row => row.querySelector('p').textContent), ['First', 'Second', 'Third']);
    assert.equal(f.shadow.getElementById('undoBar').hidden, true);
    await wait(5100);
    assert.equal(ofAction(calls, 'deleteNote').length, 0);
  } finally {
    f.close();
  }
});

test('reopening the notes tab while a delete is in flight does not show the deleted note again', async () => {
  let release;
  const calls = [];
  const f = fixture('<p>Article</p>', async message => {
    calls.push(message);
    if (message.action === 'notes') return {ok: true, data: {notes: [{id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'}]}};
    if (message.action === 'deleteNote') return new Promise(resolve => { release = () => resolve({ok: true, data: {}}); });
    return translateAll(message);
  });
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    noteRows(f)[0].querySelector('[data-delete]').click();
    await wait(5100);
    f.shadow.querySelector('[data-tab="read"]')?.click();
    f.shadow.querySelector('[data-tab="notes"]').click();
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    assert.equal(noteRows(f).length, 0);
    release();
    await turn();
    assert.equal(noteRows(f).length, 0);
  } finally {
    f.close();
  }
});

function notesFixture(initial, extra = {}) {
  const calls = [];
  let notes = initial;
  const f = fixture('<p>Article</p>', async message => {
    calls.push(message);
    if (message.action === 'notes') return {ok: true, data: {notes}};
    if (message.action === 'deleteNote') {
      notes = notes.filter(note => note.id !== message.id);
      return extra.deleteFails ? {ok: false, error: '删除失败'} : {ok: true, data: {}};
    }
    return translateAll(message);
  });
  return {f, calls};
}
const noteRows = f => f.shadow.querySelectorAll('#noteList article');

test('deleting a note removes it at once, offers undo for 5 seconds and only then sends deleteNote', async () => {
  const {f, calls} = notesFixture([
    {id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'},
    {id: 'n2', text: 'Second', url: 'https://example.com/b', title: 'B'},
  ]);
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    assert.equal(noteRows(f).length, 2);
    noteRows(f)[0].querySelector('[data-delete]').click();
    assert.equal(noteRows(f).length, 1);
    assert.equal(f.shadow.getElementById('noteCount').textContent, '1');
    assert.equal(f.shadow.getElementById('undoBar').hidden, false);
    assert.equal(ofAction(calls, 'deleteNote').length, 0);
    // Undo puts it back in its place and nothing is sent.
    f.shadow.getElementById('undo').click();
    assert.equal(noteRows(f).length, 2);
    assert.match(noteRows(f)[0].textContent, /First/);
    assert.equal(f.shadow.getElementById('undoBar').hidden, true);
    assert.equal(f.shadow.getElementById('noteCount').textContent, '2');
    noteRows(f)[1].querySelector('[data-delete]').click();
    await wait(5100);
    assert.deepEqual(ofAction(calls, 'deleteNote').map(message => message.id), ['n2']);
    assert.equal(f.shadow.getElementById('undoBar').hidden, true);
    assert.equal(noteRows(f).length, 1);
  } finally {
    f.close();
  }
});

test('leaving the page drops a delete that has not expired', async () => {
  const {f, calls} = notesFixture([{id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'}]);
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    noteRows(f)[0].querySelector('[data-delete]').click();
    f.w.dispatchEvent(new f.w.Event('pagehide'));
    await wait(5100);
    assert.equal(ofAction(calls, 'deleteNote').length, 0);
  } finally {
    f.close();
  }
});

test('a failed delete brings the note back with the error', async () => {
  const {f, calls} = notesFixture([{id: 'n1', text: 'First', url: 'https://example.com/a', title: 'A'}], {deleteFails: true});
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    noteRows(f)[0].querySelector('[data-delete]').click();
    await wait(5100);
    await turn();
    assert.equal(ofAction(calls, 'deleteNote').length, 1);
    assert.match(f.shadow.getElementById('status').textContent, /删除失败/);
  } finally {
    f.close();
  }
});

test('an empty notes list shows a graphic and no sentence', async () => {
  const {f} = notesFixture([]);
  try {
    f.shadow.querySelector('[data-tab="notes"]').click();
    await turn();
    const empty = f.shadow.getElementById('noteEmpty');
    assert.equal(empty.hidden, false);
    assert.ok(empty.querySelector('svg'));
    assert.equal(empty.textContent.trim(), '');
  } finally {
    f.close();
  }
});

test('one storage event that changes provider and model together switches the pair between batches', async () => {
  const {api, instances} = stubTranslator();
  const listeners = [];
  const sent = [];
  const f = fixture('<p>Paragraph</p>', async message => {
    if (message.action === 'translate') sent.push([message.provider, message.model]);
    return translateAll(message);
  }, undefined, {
    translator: api,
    storage: async () => ({provider: 'deepseek', model: 'deepseek-chat'}),
    onChanged: {addListener: fn => { listeners.push(fn); }},
  });
  try {
    await turn();
    const engine = instances[0];
    await engine.options.translate(['Before'], undefined, '简体中文');
    listeners.forEach(fn => fn({provider: {newValue: 'custom-x'}, model: {newValue: 'm1'}}, 'local'));
    await engine.options.translate(['After'], undefined, '简体中文');
    assert.deepEqual(sent, [['deepseek', 'deepseek-chat'], ['custom-x', 'm1']]);
  } finally {
    f.close();
  }
});

test('P8: reader commands that arrive before the settings were read wait for them', async () => {
  for (const command of ['translatePage', 'translateSelection']) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const sent = [];
    const f = fixture('<p>Paragraph</p>', async message => {
      if (message.action === 'translate') sent.push([message.provider, message.model]);
      return translateAll(message);
    }, undefined, {storage: async () => { await gate; return {provider: 'deepseek', model: 'deepseek-chat', targetLanguage: '简体中文'}; }});
    try {
      const replies = [];
      f.listener({action: 'reader', command, text: 'Selected words', pageUrl: f.w.location.href}, {id: 'test-lens'}, reply => replies.push(reply));
      assert.equal(replies[0]?.ok, true, command);
      await turn();
      assert.deepEqual(sent, [], command + ' must not translate before the settings arrive');
      release();
      await turn(); await turn(); await turn();
      assert.ok(sent.length > 0, command);
      // Page batches name their pair. A selection request names none, so the background reads storage.
      if (command === 'translatePage') for (const pair of sent) assert.deepEqual(pair, ['deepseek', 'deepseek-chat'], command);
    } finally {
      f.close();
    }
  }
  // A storage that fails still lets the command run with the defaults.
  const sent = [];
  const f = fixture('<p>Paragraph</p>', async message => {
    if (message.action === 'translate') sent.push([message.provider, message.model]);
    return translateAll(message);
  }, undefined, {storage: async () => { throw Error('storage gone'); }});
  try {
    f.listener({action: 'reader', command: 'translatePage', pageUrl: f.w.location.href}, {id: 'test-lens'}, () => {});
    await turn(); await turn(); await turn();
    assert.deepEqual(sent[0], ['ollama', 'qwen3:4b']);
  } finally {
    f.close();
  }
});
