/* Shared, dependency-free validation for the isolated content script and worker. */
(() => {
  const defaults = {serverUrl:'http://127.0.0.1:47821',provider:'ollama',model:'qwen3:4b',targetLanguage:'简体中文'};
  const ACTIONS = Object.freeze({
    config: Object.freeze({scope: 'popup', streamed: false, cancellable: false}),
    models: Object.freeze({scope: 'popup', streamed: false, cancellable: false}),
    translate: Object.freeze({scope: 'content', streamed: true, cancellable: true}),
    ask: Object.freeze({scope: 'content', streamed: true, cancellable: true}),
    notes: Object.freeze({scope: 'content', streamed: false, cancellable: false}),
    saveArticle: Object.freeze({scope: 'content', streamed: false, cancellable: false}),
    saveNote: Object.freeze({scope: 'content', streamed: false, cancellable: false}),
    deleteNote: Object.freeze({scope: 'content', streamed: false, cancellable: false})
  });
  function actionMeta(action) {
    return typeof action === 'string' && Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  }
  function serverBase(value = defaults.serverUrl) {
    const url = new URL(value);
    if(url.protocol!=='http:' || !['127.0.0.1','localhost'].includes(url.hostname) || url.username || url.password || url.pathname!=='/' || url.search || url.hash) throw Error('服务地址必须是本机 HTTP 地址，例如 http://127.0.0.1:47821');
    return url.origin;
  }
  function isManagementUrl(value, serverUrl = defaults.serverUrl) {
    const page=new URL(value),server=new URL(serverBase(serverUrl));
    return page.protocol==='http:'&&['127.0.0.1','localhost'].includes(page.hostname)&&(page.port||'80')===(server.port||'80')&&page.pathname!=='/demo.html';
  }
  function batches(texts) {
    if(!Array.isArray(texts)) throw Error('翻译内容格式错误');
    const out=[]; let batch=[], size=0;
    for(const text of texts) {
      if(typeof text!=='string' || !text.trim() || text.length>24000) throw Error('单段文字需为 1 至 24000 字符');
      if(batch.length===20 || size+text.length>24000) {out.push(batch); batch=[];size=0;}
      batch.push(text);size+=text.length;
    }
    if(batch.length) out.push(batch); return out;
  }
  function pageLanguage(value) {
    return typeof value==='string'&&value.trim()&&value.length<=100?value:'';
  }
  // Same rule as the server (server/app.js). Kept here for the extension side.
  const isServiceId=value=>typeof value==='string'&&/^(ollama|chatgpt|deepseek|openai|custom-[a-z0-9-]{1,32})$/.test(value);
  function requestFor(message, config={}) {
    const settings={...defaults,...config};
    switch(message.action) {
      case 'config': return {path:'/api/config',method:'GET'};
      case 'models':
        if(!isServiceId(message.provider)) throw Error('模型服务无效');
        return {path:'/api/models?provider='+encodeURIComponent(message.provider),method:'GET'};
      case 'translate':
        if(batches(message.texts).length!==1) throw Error('每批最多 20 段、24000 字符');
        // The page names the language its paragraphs were captured for, and it wins over storage.
        {
          // A page batch may name the service and model it was planned for; storage is the fallback.
          const named=isServiceId(message.provider)&&typeof message.model==='string'&&message.model.trim()&&message.model.length<=200;
          return {path:'/api/translate',method:'POST',body:{texts:message.texts,provider:named?message.provider:settings.provider,model:named?message.model:settings.model,targetLanguage:pageLanguage(message.targetLanguage)||settings.targetLanguage}};
        }
      case 'ask':
        if(typeof message.question!=='string'||!message.question.trim()||message.question.length>4000) throw Error('请输入不超过 4000 字的问题');
        return {path:'/api/ask',method:'POST',body:{question:message.question,context:String(message.context||'').slice(0,24000),provider:settings.provider,model:settings.model}};
      case 'notes': return {path:'/api/notes',method:'GET'};
      case 'saveArticle': {
        const article=message.article;
        if(typeof article?.content!=='string'||!article.content.trim()||article.content.length>500000) throw Error('正文需为 1 至 500000 字符');
        return {path:'/api/articles',method:'POST',body:{url:article.url,title:String(article.title||'').slice(0,1000),site:String(article.site||'').slice(0,1000),content:article.content}};
      }
      case 'saveNote': {
        const note=message.note;
        if(!note || typeof note.text!=='string'||!note.text.trim()||note.text.length>48000) throw Error('笔记为空或过长');
        return {path:'/api/notes',method:'POST',body:{text:note.text,url:String(note.url||'').slice(0,4000),title:String(note.title||'').slice(0,1000),selection:String(note.selection||'').slice(0,24000)}};
      }
      case 'deleteNote':
        if(typeof message.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(message.id)) throw Error('笔记编号不正确');
        return {path:'/api/notes/'+message.id,method:'DELETE'};
      default: throw Error('不允许的扩展操作');
    }
  }
  function translations(result,count) {
    if(!Array.isArray(result?.translations)||result.translations.length!==count||result.translations.some(x=>typeof x!=='string')) throw Error('模型返回的译文数量或格式不正确，请重试');
    return result.translations;
  }
  // Translates the live caption cue. Only one request runs at a time and only the newest
  // waiting cue is kept. A finished result is shown when it is newer than what is on screen,
  // so a slow model still shows its latest result and never steps back to an older one.
  // reset() keeps an in-flight request in the slot; stop() abandons it.
  // render('') means "hide the translation". Failures back off 3, 6, 12, 24, then 30 seconds;
  // the backoff is shared by all cues and survives clear() and reset().
  // language() names the target language. Cached translations are kept per language.
  function captionTranslator(translate,render,language=()=>'') {
    let sequence=0,epoch=0,current='',active=null,pending=null;
    let shownVersion=0,shownText='',failures=0,retryAt=0,retryTimer=null;
    const cache=new Map();
    function show(version,text){
      if(version<=shownVersion)return;
      shownVersion=version;
      if(text===shownText)return;
      shownText=text;
      render(text);
    }
    function hide(){
      if(!shownText)return;
      shownText='';
      render('');
    }
    const keyOf=text=>language()+'\n'+text;
    function discardPending(){if(pending){pending.resolve();pending=null;}}
    function cancelRetry(){clearTimeout(retryTimer);retryTimer=null;}
    function pump(){
      if(!pending)return;
      if(cache.has(pending.key)){
        const task=pending;pending=null;
        show(task.version,cache.get(task.key));
        task.resolve();return;
      }
      if(active)return;
      const wait=retryAt-Date.now();
      if(wait>0){
        if(!retryTimer)retryTimer=setTimeout(()=>{retryTimer=null;pump();},wait);
        return;
      }
      const task=pending;pending=null;active=task;
      Promise.resolve().then(()=>translate(task.text)).then(result=>{
        if(!task.abandoned){failures=0;retryAt=0;}
        if(task.epoch===epoch){
          cache.set(task.key,result);
          if(cache.size>200)cache.delete(cache.keys().next().value);
          if(current)show(task.version,result);
        }
        task.resolve();
      },error=>{
        if(!task.abandoned){
          failures++;
          retryAt=Date.now()+Math.min(3000*2**(failures-1),30000);
        }
        if(task.epoch===epoch&&task.version===sequence){current='';task.reject(error);}
        else task.resolve();
      }).finally(()=>{if(active===task)active=null;pump();});
    }
    function clear(){current='';sequence++;epoch++;discardPending();cancelRetry();hide();}
    // Like reset(), and the in-flight request is abandoned: its result is dropped, it adds no
    // backoff, and the next cue can be requested at once.
    function stop(){
      clear();cache.clear();
      if(active){active.abandoned=true;active=null;}
      failures=0;retryAt=0;
    }
    return {
      update(text){
        if(text===current)return Promise.resolve();
        current=text;const version=++sequence;
        discardPending();
        if(!text){hide();return Promise.resolve();}
        const result=new Promise((resolve,reject)=>{pending={text,key:keyOf(text),version,epoch,resolve,reject};});
        pump();return result;
      },
      clear,
      reset(){clear();cache.clear();},
      stop
    };
  }
  globalThis.LocalLensCore={defaults,ACTIONS,actionMeta,serverBase,isManagementUrl,batches,requestFor,translations,captionTranslator,isServiceId};
})();
