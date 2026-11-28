import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
const core=readFileSync(new URL('../extension/core.js',import.meta.url),'utf8');
const content=readFileSync(new URL('../extension/content.js',import.meta.url),'utf8');
const turn=()=>new Promise(resolve=>setTimeout(resolve,0));
function fixture(html,respond,url='https://example.com/article'){
 const dom=new JSDOM(html,{url,runScripts:'outside-only',pretendToBeVisual:true});
 const w=dom.window;let shadow,listener;
 const attach=w.Element.prototype.attachShadow;
 w.Element.prototype.attachShadow=function(options){shadow=attach.call(this,options);return shadow;};
 w.HTMLElement.prototype.getClientRects=()=>[{}];
 w.chrome={runtime:{id:'test-lens',sendMessage:respond,onMessage:{addListener:fn=>listener=fn}}};
 w.eval(core);w.eval(content);
 return {dom,w,get shadow(){return shadow;},get listener(){return listener;},close(){w.close();}};
}
test('DOM translation preserves markup, excludes editable/code/translated content and supports restore',async()=>{
 const calls=[];
 const f=fixture('<p id="ok">Hello <b>world</b></p><p><code>secret code</code></p><p contenteditable="true">draft</p><p translate="no">private</p><input type="password" value="secret"><p data-local-lens-translation>已有译文</p>',async m=>{calls.push(m);return{ok:true,data:{translations:m.texts.map(x=>'译文：'+x)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  assert.deepEqual(Array.from(calls[0].texts),['Hello world']);
  assert.equal(f.w.document.querySelector('#ok b').textContent,'world');
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,2);
  f.shadow.getElementById('restore').click();
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  assert.equal(f.w.document.querySelector('input').value,'secret');
 }finally{f.close();}
});
test('cancel ignores pending translation and resume retries original paragraphs',async()=>{
 let resolve,calls=0;
 const f=fixture('<p>Hello world</p>',m=>{calls++;if(calls===1)return new Promise(r=>resolve=r);return Promise.resolve({ok:true,data:{translations:['你好']}});});
 try{
  f.shadow.getElementById('translate').click();f.shadow.getElementById('cancel').click();
  resolve({ok:true,data:{translations:['obsolete']}});await turn();
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]'),null);
  f.shadow.getElementById('translate').click();await turn();
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]').textContent,'你好');assert.equal(calls,2);
 }finally{f.close();}
});
test('dynamic paragraphs translate once and changed source receives replacement',async()=>{
 let calls=0;
 const f=fixture('<p id="source">First</p>',async m=>{calls++;return{ok:true,data:{translations:m.texts.map(x=>'译 '+x)}};});
 try{
  f.shadow.getElementById('translate').click();await turn();
  f.w.document.querySelector('#source').textContent='Changed';
  await new Promise(r=>setTimeout(r,550));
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
test('trusted reader commands translate a captured context-menu selection and reject stale or foreign requests',async()=>{
 const calls=[];const f=fixture('<p>A page paragraph.</p>',async message=>{calls.push(message);return{ok:true,data:message.action==='saveNote'?{note:{id:'n'}}:{translations:message.texts.map(t=>'译 '+t)}};});
 try{
  assert.equal(typeof f.listener,'function');
  f.w.getSelection=()=>({toString:()=> 'A different live selection'});
  const sent=[];const invoke=(message,sender={id:'test-lens'})=>f.listener(message,sender,r=>sent.push(r));
  invoke({action:'reader',command:'translateSelection',text:'Captured selection',pageUrl:f.w.location.href});await turn();
  assert.deepEqual(Array.from(calls[0].texts),['Captured selection']);assert.equal(f.shadow.getElementById('answer').textContent,'译 Captured selection');assert.equal(sent[0].ok,true);
  invoke({action:'reader',command:'translatePage',pageUrl:'https://example.com/previous'});
  assert.equal(sent.at(-1).ok,false);assert.equal(calls.length,1);
  assert.equal(invoke({action:'reader',command:'translatePage',pageUrl:f.w.location.href},{id:'foreign'}),false);assert.equal(calls.length,1);
  f.shadow.getElementById('saveAnswer').click();await turn();assert.equal(calls.at(-1).note.selection,'Captured selection');
  f.shadow.getElementById('close').click();invoke({action:'reader',command:'open',pageUrl:f.w.location.href});assert.notEqual(f.w.document.querySelector('#local-lens').style.display,'none');
 }finally{f.close();}
});
test('duplicate text across batch boundaries keeps each element mapping',async()=>{
 let batch=0;
 const f=fixture(Array.from({length:21},(_,i)=>`<p id="p${i}">Repeated text</p>`).join(''),async m=>({ok:true,data:{translations:m.texts.map((_,i)=>`batch ${batch} item ${i}`),batch:batch++}}));
 try{
  f.shadow.getElementById('translate').click();await turn();await turn();
  assert.equal(f.w.document.querySelector('#p0').querySelector('[data-local-lens-translation]').textContent,'batch 0 item 0');
  assert.equal(f.w.document.querySelector('#p19').querySelector('[data-local-lens-translation]').textContent,'batch 0 item 19');
  assert.equal(f.w.document.querySelector('#p20').querySelector('[data-local-lens-translation]').textContent,'batch 1 item 0');
 }finally{f.close();}
});
test('own translation inserts do not rescan but mixed source inserts still translate',async()=>{
 let calls=0,scans=0;
 const f=fixture('<p>First paragraph</p>',async m=>{calls++;return{ok:true,data:{translations:m.texts.map(t=>'译 '+t)}};});
 const query=f.w.document.querySelectorAll.bind(f.w.document);
 f.w.document.querySelectorAll=selector=>{if(selector.startsWith('p,li,'))scans++;return query(selector);};
 try{
  f.shadow.getElementById('translate').click();await new Promise(r=>setTimeout(r,520));
  assert.equal(scans,1);assert.equal(calls,1);
  const own=f.w.document.createElement('div');own.dataset.localLensTranslation='';
  const original=f.w.document.createElement('p');original.textContent='New original';
  f.w.document.body.append(own,original);await new Promise(r=>setTimeout(r,520));
  assert.equal(calls,2);assert.equal(original.querySelector('[data-local-lens-translation]').textContent,'译 New original');
 }finally{f.close();}
});
test('SPA navigation invalidates an in-flight batch immediately, before navigation polling',async()=>{
 let resolve;
 const f=fixture('<p>Hello</p>',()=>new Promise(r=>resolve=r));
 try{
  f.shadow.getElementById('translate').click();
  f.w.history.pushState({},'','/different-page');
  resolve({ok:true,data:{translations:['previous page translation']}});await turn();
  assert.equal(f.w.document.querySelector('[data-local-lens-translation]'),null);
 }finally{f.close();}
});
test('mutation debounce while batch is busy schedules a follow-up scan',async()=>{
 let resolve,calls=0;
 const f=fixture('<p id="source">Before</p>',message=>{calls++;return calls===1?new Promise(r=>resolve=r):Promise.resolve({ok:true,data:{translations:message.texts.map(x=>'译 '+x)}});});
 try{
  f.shadow.getElementById('translate').click();
  f.w.document.querySelector('#source').textContent='During request';
  await new Promise(r=>setTimeout(r,500));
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
test('newer ask request wins over an older answer on the same page',async()=>{
 const responses=[];
 const f=fixture('<p>Article</p>',()=>new Promise(resolve=>responses.push(resolve)));
 try{
  f.shadow.getElementById('question').value='First';f.shadow.getElementById('ask').click();
  f.shadow.getElementById('question').value='Second';f.shadow.getElementById('ask').click();
  responses[1]({ok:true,data:{answer:'Second answer'}});await turn();
  responses[0]({ok:true,data:{answer:'First answer'}});await turn();
  assert.equal(f.shadow.getElementById('answer').textContent,'Second answer');
 }finally{f.close();}
});
test('selection translation cannot fill an answer after immediate SPA navigation',async()=>{
 let resolve;
 const f=fixture('<p id="selection">Selected on A</p>',()=>new Promise(r=>resolve=r));
 try{
  const range=f.w.document.createRange();range.selectNodeContents(f.w.document.querySelector('#selection'));f.w.getSelection().addRange(range);
  f.shadow.getElementById('selection').click();
  f.w.history.pushState({},'','/page-b');resolve({ok:true,data:{translations:['来自 A 的译文']}});await turn();
  assert.equal(f.shadow.getElementById('answer').textContent,'');
 }finally{f.close();}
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
 try{
  const document=f.w.document,list=document.querySelector('#list'),grid=document.querySelector('#grid');
  const listChildren=Array.from(list.children),gridChildren=Array.from(grid.children),originalMarkup=[list.outerHTML,grid.outerHTML];
  const link=document.querySelector('#one a'),em=document.querySelector('#two em'),strong=document.querySelector('#copy strong');let clicks=0;link.addEventListener('click',event=>{event.preventDefault();clicks++;});
  f.shadow.getElementById('translate').click();
  assert.deepEqual(Array.from(list.children),listChildren);assert.deepEqual(Array.from(grid.children),gridChildren);
  resolve({ok:true,data:{translations:['仔细阅读指南。','保留你的想法。','实用标题','含有行内标记的段落。']}});await turn();
  assert.deepEqual(Array.from(list.children),listChildren,'UL children must stay the original LI elements');
  assert.deepEqual(Array.from(grid.children),gridChildren,'grid must keep its original items and nth-child order');
  assert.equal(document.querySelector('#one a'),link);assert.equal(document.querySelector('#two em'),em);assert.equal(document.querySelector('#copy strong'),strong);
  link.click();assert.equal(clicks,1);
  assert.equal(document.querySelectorAll('[data-local-lens-translation]').length,4);
  f.shadow.getElementById('restore').click();assert.deepEqual([list.outerHTML,grid.outerHTML],originalMarkup);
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
  assert.match(f.shadow.getElementById('status').textContent,/选文翻译/);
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
  link.firstChild.nodeValue='the new guide';await new Promise(r=>setTimeout(r,520));
  assert.equal(calls.length,2);assert.deepEqual(Array.from(calls[1].texts),['Read the new guide.']);
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  f.shadow.getElementById('restore').click();assert.equal(source.outerHTML,'<p id="source">Read <a href="/guide">the new guide</a>.</p>');assert.equal(source.querySelector('a'),link);
 }finally{f.close();}
});
test('late response cannot add translation once its source becomes an unsafe layout container',async()=>{
 let resolve;
 const f=fixture('<p id="source">Normal source</p>',()=>new Promise(r=>resolve=r));
 try{
  f.shadow.getElementById('translate').click();f.w.document.getElementById('source').style.display='flex';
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
  f.shadow.getElementById('restore').click();assert.equal(f.w.document.body.innerHTML,original);
 }finally{f.close();}
});
test('completed translation is removed when its source changes to flex without a text mutation',async()=>{
 let calls=0;
 const f=fixture('<p id="source">A source with <a href="/guide">a link</a>.</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const source=f.w.document.getElementById('source'),link=source.querySelector('a');
  f.shadow.getElementById('translate').click();await turn();assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  source.style.display='flex';await new Promise(resolve=>setTimeout(resolve,520));
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,0);assert.equal(source.querySelector('a'),link);assert.equal(calls,1);assert.match(f.shadow.getElementById('status').textContent,/选文翻译/);
 }finally{f.close();}
});
test('ancestor layout class changes invalidate existing translations and safe restoration translates again',async()=>{
 let calls=0;
 const f=fixture('<style>.cropped{height:30px;overflow:hidden}</style><section id="container"><p id="source">A normal source</p></section>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 try{
  const container=f.w.document.getElementById('container');
  f.shadow.getElementById('translate').click();await turn();assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);
  container.className='cropped';await new Promise(resolve=>setTimeout(resolve,520));assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,0);assert.equal(calls,1);
  container.className='';await new Promise(resolve=>setTimeout(resolve,520));assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,1);assert.equal(calls,2);
 }finally{f.close();}
});
test('own translated span style and class mutations do not trigger another source scan',async()=>{
 let calls=0,scans=0;
 const f=fixture('<p>Keep original text</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 const query=f.w.document.querySelectorAll.bind(f.w.document);f.w.document.querySelectorAll=selector=>{if(selector.startsWith('p,li,'))scans++;return query(selector);};
 try{
  f.shadow.getElementById('translate').click();await turn();
  const translation=f.w.document.querySelector('[data-local-lens-translation]');translation.className='changed-by-page';translation.style.color='blue';
  await new Promise(resolve=>setTimeout(resolve,520));assert.equal(scans,1);assert.equal(calls,1);
 }finally{f.close();}
});
test('continuous unrelated style animation cannot starve source updates or unsafe translation cleanup',async()=>{
 let calls=0,tick=0;
 const f=fixture('<div id="animation"></div><p id="source">Before update</p><p id="unsafe">Layout source</p>',async message=>{calls++;return{ok:true,data:{translations:message.texts.map(text=>'译 '+text)}};});
 let animation;
 try{
  f.shadow.getElementById('translate').click();await turn();
  assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length,2);
  animation=setInterval(()=>{f.w.document.getElementById('animation').style.transform=`translateX(${++tick}px)`;},25);
  f.w.document.getElementById('source').firstChild.nodeValue='After update';f.w.document.getElementById('unsafe').style.display='flex';
  await new Promise(resolve=>setTimeout(resolve,650));
  assert.ok(tick>15,'animation is still changing unrelated styles during the bounded wait');
  assert.equal(f.w.document.getElementById('source').querySelector('[data-local-lens-translation]')?.textContent,'译 After update');
  assert.equal(f.w.document.getElementById('unsafe').querySelector('[data-local-lens-translation]'),null);assert.equal(calls,2);
 }finally{clearInterval(animation);f.close();}
});
