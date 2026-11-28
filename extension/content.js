(() => {
 if(globalThis.__localLens){globalThis.__localLens.show();return;}
 const core=globalThis.LocalLensCore;
 if(!/^https?:$/.test(location.protocol))return;
 try{if(core.isManagementUrl(location.href,globalThis.__localLensServerUrl||core.defaults.serverUrl))return;}catch{return;}
 const host=document.createElement('div');host.id='local-lens';host.style.cssText='all:initial!important;position:fixed!important;display:block!important;right:24px!important;top:80px!important;z-index:2147483647!important;font:14px/1.6 system-ui,sans-serif!important;color:#eee9df!important';
 const shadow=host.attachShadow({mode:'closed'});
 shadow.innerHTML=`<style>
 :host{all:initial;font:14px/1.6 system-ui,sans-serif;color:#eee9df}*{box-sizing:border-box}button,textarea{font:inherit}button{cursor:pointer;color:inherit;border:1px solid #484b4d;border-radius:7px;background:#303438;padding:7px 11px}button:hover{background:#404448}button:focus-visible,textarea:focus{outline:2px solid #dfbc83;outline-offset:2px}.panel{width:min(380px,calc(100vw - 24px));max-height:calc(100vh - 40px);overflow:auto;border:1px solid #4a4b48;border-radius:15px;background:#1c2023;box-shadow:0 16px 64px #0007}header{display:flex;align-items:center;gap:8px;padding:15px 17px;background:#25292c;touch-action:none;cursor:grab;border-bottom:1px solid #41413d}header strong{font:600 17px Georgia,serif;flex:1;letter-spacing:.3px}header small{color:#d9b781;font-size:11px}header button{padding:3px 9px}main{padding:17px}p{margin:0 0 12px;color:#bbb9b1;font-size:12px}nav{display:flex;gap:6px;margin-bottom:17px}nav button{flex:1;font-size:12px;padding:7px 3px}nav button[aria-selected=true]{color:#eac997;border-color:#9e855f;background:#3c362b}h2{margin:0 0 9px;font-size:17px}h3{font-size:13px;color:#e4c592;margin:15px 0 8px}.actions{display:flex;flex-wrap:wrap;gap:7px;margin:10px 0}button.primary{background:#dfbc83;border-color:#dfbc83;color:#242018;font-weight:650}textarea{width:100%;resize:vertical;min-height:82px;background:#14181b;color:#eee;border:1px solid #4a4e50;border-radius:8px;padding:10px}#status{padding:0 17px 13px;color:#aaa9a2;font-size:11px;line-height:1.5}#answer,#captions{white-space:pre-wrap;overflow-wrap:anywhere;max-height:230px;overflow:auto}#captions{color:#f0d7ac;font-size:16px}article{border-top:1px solid #444;padding:12px 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}article a{color:#dfbc83}.hidden{display:none!important}.collapsed main,.collapsed #status{display:none}.collapsed header{border:0}.collapsed{width:230px}.hint{color:#a9a9a3;font-size:11px}
 </style><section class="panel" aria-label="Local Lens 阅读助手"><header><strong>Local Lens <small>本地阅读助手</small></strong><button id="fold" aria-label="折叠窗口">−</button><button id="close" aria-label="关闭窗口">×</button></header><main><nav role="tablist"><button data-tab="read" aria-selected="true" role="tab">阅读</button><button data-tab="ask" aria-selected="false" role="tab">问答</button><button data-tab="notes" aria-selected="false" role="tab">笔记</button></nav><section data-view="read"><h2>让外文读起来更轻松</h2><p>原文与译文并排留在页面。只在你点击后处理网页内容。</p><div class="actions"><button id="translate" class="primary">翻译网页</button><button id="cancel">暂停</button><button id="restore">恢复原文</button></div><div class="actions"><button id="selection">翻译选中文字</button><button id="youtube">开启字幕翻译</button></div><div id="captions" aria-live="polite"></div><p class="hint">YouTube 需先开启视频自带字幕。不生成缺失字幕。</p></section><section data-view="ask" class="hidden"><h2>围绕这段内容继续想</h2><p>先选中网页文字，或直接输入问题。选文会作为上下文。</p><textarea id="question" aria-label="问题或笔记" placeholder="解释这段话，或者记下你的想法…"></textarea><div class="actions"><button id="ask" class="primary">提问</button><button id="explain">解释选文</button><button id="save">保存笔记</button><button id="saveAnswer">保存回答</button></div><div id="answer" aria-live="polite"></div><h3>去网络继续搜索</h3><div class="actions"><button id="google">Google 搜索</button><button id="bing">Bing 搜索</button></div></section><section data-view="notes" class="hidden"><h2>留下值得再读的内容</h2><p>笔记保存在本机服务，包含来源与选文。</p><div class="actions"><button id="loadNotes">刷新笔记</button><button id="export">导出 JSON</button></div><div id="noteList"></div></section></main><div id="status" role="status">已就绪。选择一种阅读方式开始。</div></section>`;
 document.documentElement.append(host);
 const $=id=>shadow.getElementById(id),panel=shadow.querySelector('.panel');
 let selection='',generation=0,running=false,observer=null,scheduled=null,captionTimer=null,lastUrl=location.href,notes=[],busy=false,pendingScan=false,answerSequence=0,answerSource=null;
 const translated=new Map();
 const status=text=>{$('status').textContent=text;};
 const rpc=async message=>{const result=await chrome.runtime.sendMessage(message);if(!result?.ok)throw Error(result?.error||'扩展连接中断，请重新打开阅读助手');return result.data;};
 const safe=fn=>async()=>{try{await fn();}catch(error){status(error.message);}};
 function pageSelection(){const range=getSelection();if(document.activeElement===host||range?.anchorNode?.getRootNode()===shadow)return '';return range?.toString().trim()||'';}
 document.addEventListener('selectionchange',()=>{const text=pageSelection();if(text)selection=text.slice(0,24000);});
 function selected(){return (pageSelection()||selection).slice(0,24000);}
 function tab(name){shadow.querySelectorAll('[data-view]').forEach(el=>el.classList.toggle('hidden',el.dataset.view!==name));shadow.querySelectorAll('[data-tab]').forEach(el=>el.setAttribute('aria-selected',String(el.dataset.tab===name)));}
 shadow.querySelectorAll('[data-tab]').forEach(button=>button.onclick=()=>{tab(button.dataset.tab);if(button.dataset.tab==='notes')loadNotes().catch(error=>status(error.message));});
 $('fold').onclick=()=>{const folded=panel.classList.toggle('collapsed');$('fold').textContent=folded?'+':'−';$('fold').setAttribute('aria-label',folded?'展开窗口':'折叠窗口');};
 $('close').onclick=()=>{answerSequence++;pause();stopCaptions();host.style.setProperty('display','none','important');};
 globalThis.__localLens={show(){host.style.setProperty('display','block','important');panel.classList.remove('collapsed');$('fold').textContent='−';$('fold').setAttribute('aria-label','折叠窗口');tab('read');}};
 // Drag uses a dedicated header. Buttons retain their normal keyboard behavior.
 shadow.querySelector('header').addEventListener('pointerdown',event=>{if(event.target.closest('button'))return;const rect=host.getBoundingClientRect(),x=event.clientX,y=event.clientY;const header=event.currentTarget;header.setPointerCapture(event.pointerId);const move=e=>{host.style.setProperty('left',Math.max(0,Math.min(innerWidth-rect.width,rect.left+e.clientX-x))+'px','important');host.style.setProperty('top',Math.max(0,Math.min(innerHeight-45,rect.top+e.clientY-y))+'px','important');host.style.setProperty('right','auto','important');};header.addEventListener('pointermove',move);header.addEventListener('pointerup',()=>header.removeEventListener('pointermove',move),{once:true});});
 const candidates='p,li,blockquote,h1,h2,h3,h4,h5,h6,figcaption';
 const ownContent='[data-local-lens-translation],#local-lens';
 const protectedContent='input,textarea,select,button,pre,code,script,style,noscript,svg,canvas,[contenteditable]:not([contenteditable="false"]),[translate="no"],.notranslate';
 function sourceText(el){
  const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT,{acceptNode:node=>node.parentElement?.closest(ownContent)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
  let text='',node;while((node=walker.nextNode()))text+=node.nodeValue;
  return text.trim();
 }
 function sourceCandidate(el){
  if(el.closest(protectedContent+','+ownContent)||el.querySelector(protectedContent)||el.querySelector(candidates)||!el.getClientRects().length)return false;
  const size=sourceText(el).length;return size>=2&&size<=24000;
 }
 function safeLayout(el){
  const display=getComputedStyle(el).display;
  if(!['block','flow-root','list-item','inline-block'].includes(display))return false;
  // Ordinary page scrollers are allowed. Cropped or explicitly height-limited text is not.
  for(let node=el;node&&node!==document.body&&node!==document.documentElement;node=node.parentElement){
   const style=getComputedStyle(node),overflowY=style.overflowY||style.overflow;
   if(node.hidden||style.display==='none'||['hidden','clip'].includes(overflowY)||['absolute','fixed'].includes(style.position))return false;
   if(node!==el&&['auto','scroll'].includes(overflowY))continue;
   if(style.maxHeight&&style.maxHeight!=='none')return false;
   if(style.webkitLineClamp&&style.webkitLineClamp!=='none'&&style.webkitLineClamp!=='0')return false;
   // Typed OM preserves authored auto/intrinsic height, unlike getComputedStyle's used px height.
   const height=node.computedStyleMap?.().get('height')?.toString()||node.style.height;
   if(height&&!['auto','min-content','max-content','fit-content','stretch','initial','unset'].includes(height))return false;
  }
  return true;
 }
 function eligible(el){return sourceCandidate(el)&&safeLayout(el);}
 function renderTranslation(el,text,translation){
  translated.get(el)?.node.remove();
  const node=document.createElement('span');node.dataset.localLensTranslation='';node.lang='zh-CN';
  node.style.cssText='all:initial!important;display:block!important;font:inherit!important;font-size:.92em!important;line-height:1.6!important;color:inherit!important;white-space:normal!important;overflow-wrap:anywhere!important;box-sizing:border-box!important;max-inline-size:100%!important;margin-top:.35em!important';
  node.textContent=translation;el.append(node);translated.set(el,{source:text,node});
 }
 function pause(){running=false;generation++;observer?.disconnect();observer=null;clearTimeout(scheduled);scheduled=null;pendingScan=false;status('翻译已暂停。已有译文保留，点击翻译网页可继续。');}
 async function scan(){
  if(!running)return;if(busy){pendingScan=true;return;}pendingScan=false;busy=true;const version=generation;
  try {
   for(const [el,record] of translated){if(!el.isConnected||!record.node.isConnected||!eligible(el)||sourceText(el)!==record.source){record.node.remove();translated.delete(el);}}
   let skipped=0;
   const elements=Array.from(document.querySelectorAll(candidates)).filter(el=>{if(!sourceCandidate(el))return false;if(!safeLayout(el)){skipped++;return false;}return translated.get(el)?.source!==sourceText(el);});
   const entries=elements.map(el=>({el,text:sourceText(el)}));
   let offset=0;
   const groups=core.batches(entries.map(entry=>entry.text)).map(texts=>{const group=entries.slice(offset,offset+texts.length);offset+=texts.length;return group;});
   for(const group of groups){if(!running||version!==generation||location.href!==lastUrl)break;status(`正在翻译 ${group.length} 段文字…`);
    const data=await rpc({action:'translate',texts:group.map(x=>x.text)});const output=core.translations(data,group.length);
    if(!running||version!==generation||location.href!==lastUrl)break;
    group.forEach(({el,text},index)=>{if(el.isConnected&&sourceText(el)===text&&eligible(el))renderTranslation(el,text,output[index]);});
   }
   if(running&&version===generation)status(`双语阅读已开启，已翻译 ${translated.size} 段。${skipped?'部分区域无法安全排版，请使用选文翻译。':'新段落会自动处理。'}`);
  }catch(error){if(version===generation){pause();status(error.message+'。点击翻译网页可重试。');}}
  finally{busy=false;if(running&&(pendingScan||version!==generation))scan();}
 }
 $('translate').onclick=()=>{if(!running){running=true;generation++;observer=new MutationObserver(records=>{if(records.every(record=>{if(record.target.nodeType===1&&record.target.closest(ownContent))return true;const nodes=[...record.addedNodes,...record.removedNodes];return record.type==='childList'&&nodes.length>0&&nodes.every(node=>node.nodeType===1&&node.matches(ownContent));}))return;if(scheduled===null)scheduled=setTimeout(()=>{scheduled=null;scan();},450);});observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['style','class','hidden','width','height']});}scan();};
 $('cancel').onclick=pause;
 $('restore').onclick=()=>{pause();translated.forEach(({node})=>node.remove());translated.clear();status('原文已恢复。');};
 async function generateAnswer(message,success,selectionSnapshot=selected()){
  const sequence=++answerSequence,source={url:location.href,title:document.title,selection:selectionSnapshot};
  $('answer').textContent='';answerSource=null;
  try{
   const data=await rpc(message);
   if(sequence!==answerSequence||location.href!==source.url)return;
   $('answer').textContent=message.action==='translate'?core.translations(data,1)[0]:data.answer;
   answerSource=source;tab('ask');status(success);
  }catch(error){if(sequence===answerSequence&&location.href===source.url)status(error.message);}
 }
 $('selection').onclick=safe(async()=>{const text=selected();if(!text)throw Error('请先在网页中选中文字');status('正在翻译选文…');await generateAnswer({action:'translate',texts:[text]},'选文翻译完成，可保存回答。');});
 $('ask').onclick=safe(async()=>{const question=$('question').value.trim();if(!question)throw Error('请输入问题');status('正在思考…');await generateAnswer({action:'ask',question,context:selected()},'回答已生成。');});
 $('explain').onclick=safe(async()=>{if(!selected())throw Error('请先选中需要解释的文字');$('question').value='请用简体中文直接解释所选词语、短语或段落。若只选中了一个词，请说明常见词义与用法。';await $('ask').onclick();});
 async function saveNote(text,source){if(!text.trim())throw Error('先写下想法或选中文字');await rpc({action:'saveNote',note:{text,...source}});status('笔记已保存到本机。');}
 $('save').onclick=safe(()=>saveNote($('question').value.trim()||selected(),{url:location.href,title:document.title,selection:selected()}));
 $('saveAnswer').onclick=safe(()=>{if(!answerSource||answerSource.url!==location.href)throw Error('当前页面还没有可保存的回答');return saveNote($('answer').textContent,answerSource);});
 async function loadNotes(){status('正在读取笔记…');const data=await rpc({action:'notes'});notes=data.notes;$('noteList').replaceChildren();if(!notes.length)$('noteList').textContent='还没有笔记。选中一段文字，留下第一个想法。';for(const note of notes){const article=document.createElement('article'),link=document.createElement('a');article.textContent=note.text+'\n';link.textContent=note.title||'来源网页';try{const u=new URL(note.url);if(/^https?:$/.test(u.protocol)){link.href=u.href;link.target='_blank';link.rel='noopener noreferrer';}}catch{}article.append(link);$('noteList').append(article);}status(`共 ${notes.length} 条本地笔记。`);}
 $('loadNotes').onclick=safe(loadNotes);
 $('export').onclick=safe(async()=>{await loadNotes();const blob=new Blob([JSON.stringify({exportedAt:new Date().toISOString(),notes},null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='local-lens-notes.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status('笔记 JSON 已导出。');});
 for(const engine of ['google','bing'])$(engine).onclick=()=>{const query=$('question').value.trim()||selected();if(!query){status('请输入搜索内容或选中文字');return;}window.open((engine==='google'?'https://www.google.com/search?q=':'https://www.bing.com/search?q=')+encodeURIComponent(query),'_blank','noopener,noreferrer');};
 const captions=core.captionTranslator(async text=>core.translations(await rpc({action:'translate',texts:[text]}),1)[0],text=>{if(location.href!==lastUrl)return;$('captions').textContent=text;status('字幕翻译中。再次点击字幕按钮可停止。');});
 function stopCaptions(){clearInterval(captionTimer);captionTimer=null;captions.reset();$('captions').textContent='';$('youtube').textContent='开启字幕翻译';}
 $('youtube').onclick=()=>{
  if(captionTimer){stopCaptions();status('字幕翻译已停止');return;}
  if(!/(^|\.)youtube\.com$/.test(location.hostname)){status('请在 YouTube 视频页开启字幕翻译');return;}
  $('youtube').textContent='停止字幕翻译';let missing=0;
  const poll=async()=>{let text=Array.from(document.querySelectorAll('.ytp-caption-segment')).map(el=>el.textContent).join(' ').trim();if(!text){const video=document.querySelector('video');if(video)for(const track of video.textTracks||[]){if(track.mode!=='disabled'&&track.activeCues)text+=Array.from(track.activeCues).map(c=>c.text).join(' ');}}
   if(!text){captions.clear();$('captions').textContent='';if(++missing>5)status('暂未发现可用字幕。请先开启视频自带字幕；没有字幕的视频无法翻译。');return;}missing=0;try{await captions.update(text.slice(0,24000));}catch(error){status(error.message+'。字幕变化时会重试。');}};
  captionTimer=setInterval(poll,500);poll();
 };
 chrome.runtime.onMessage?.addListener((message,sender,respond)=>{
  if(sender.id!==chrome.runtime.id||message?.action!=='reader')return false;
  try{
   if(message.pageUrl!==location.href)throw Error('网页已切换，请重新打开翻译。');
   if(!['open','translatePage','translateSelection'].includes(message.command))throw Error('不支持的阅读操作');
   if(message.command==='translateSelection'&&(typeof message.text!=='string'||!message.text.trim()||message.text.length>24000))throw Error('请选择不超过 24000 字符的网页文字。');
   globalThis.__localLens.show();
   if(message.command==='translatePage')$('translate').onclick();
   if(message.command==='translateSelection'){
    selection=message.text.trim();status('正在翻译选文…');
    void generateAnswer({action:'translate',texts:[selection]},'选文翻译完成，可保存回答。',selection);
   }
   respond({ok:true});
  }catch(error){respond({ok:false,error:error.message});}
  return false;
 });
 setInterval(()=>{if(location.href!==lastUrl){lastUrl=location.href;pause();stopCaptions();translated.forEach(({node})=>node.remove());translated.clear();selection='';answerSequence++;answerSource=null;$('answer').textContent='';$('question').value='';status('页面已切换。请重新开启翻译。');}},700);
})();
