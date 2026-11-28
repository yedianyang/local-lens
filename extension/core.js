/* Shared, dependency-free validation for the isolated content script and worker. */
(() => {
  const defaults = {serverUrl:'http://127.0.0.1:47821',provider:'ollama',model:'qwen3:4b',askModel:'',targetLanguage:'简体中文'};
  function serverBase(value = defaults.serverUrl) {
    const url = new URL(value);
    if(url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password || url.pathname!=='/' || url.search || url.hash) throw Error('服务地址必须是本机 HTTP 地址，例如 http://127.0.0.1:47821');
    return url.origin;
  }
  function isManagementUrl(value, serverUrl = defaults.serverUrl) {
    const page=new URL(value),server=new URL(serverBase(serverUrl));
    return page.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(page.hostname)&&(page.port||'80')===(server.port||'80')&&page.pathname!=='/demo.html';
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
  function requestFor(message, config={}) {
    const settings={...defaults,...config};
    switch(message.action) {
      case 'translate':
        if(batches(message.texts).length!==1) throw Error('每批最多 20 段、24000 字符');
        return {path:'/api/translate',method:'POST',body:{texts:message.texts,provider:settings.provider,model:settings.model,targetLanguage:settings.targetLanguage}};
      case 'ask':
        if(typeof message.question!=='string'||!message.question.trim()||message.question.length>4000) throw Error('请输入不超过 4000 字的问题');
        return {path:'/api/ask',method:'POST',body:{question:message.question,context:String(message.context||'').slice(0,24000),provider:settings.provider,model:settings.askModel||settings.model}};
      case 'notes': return {path:'/api/notes',method:'GET'};
      case 'saveNote': {
        const note=message.note;
        if(!note || typeof note.text!=='string'||!note.text.trim()||note.text.length>48000) throw Error('笔记为空或过长');
        return {path:'/api/notes',method:'POST',body:{text:note.text,url:String(note.url||'').slice(0,4000),title:String(note.title||'').slice(0,1000),selection:String(note.selection||'').slice(0,24000)}};
      }
      default: throw Error('不允许的扩展操作');
    }
  }
  function translations(result,count) {
    if(!Array.isArray(result?.translations)||result.translations.length!==count||result.translations.some(x=>typeof x!=='string')) throw Error('模型返回的译文数量或格式不正确，请重试');
    return result.translations;
  }
  function captionTranslator(translate,render) {
    let sequence=0,epoch=0,current='',active=null,pending=null;
    const cache=new Map();
    const isCurrent=task=>task.epoch===epoch&&task.version===sequence;
    function discardPending(){if(pending){pending.resolve();pending=null;}}
    function pump(){
      if(!pending)return;
      if(cache.has(pending.text)){
        const task=pending;pending=null;
        if(isCurrent(task))render(cache.get(task.text));
        task.resolve();return;
      }
      if(active)return;
      const task=pending;pending=null;active=task;
      Promise.resolve().then(()=>translate(task.text)).then(result=>{
        if(task.epoch===epoch){
          cache.set(task.text,result);
          if(cache.size>200)cache.delete(cache.keys().next().value);
          if(isCurrent(task))render(result);
        }
        task.resolve();
      },error=>{
        if(isCurrent(task)){current='';task.reject(error);}
        else task.resolve();
      }).finally(()=>{active=null;pump();});
    }
    function clear(){current='';sequence++;epoch++;discardPending();}
    return {
      update(text){
        if(text===current)return Promise.resolve();
        current=text;const version=++sequence;
        discardPending();
        if(!text){epoch++;return Promise.resolve();}
        const result=new Promise((resolve,reject)=>{pending={text,version,epoch,resolve,reject};});
        pump();return result;
      },
      clear,
      reset(){clear();cache.clear();}
    };
  }
  globalThis.LocalLensCore={defaults,serverBase,isManagementUrl,batches,requestFor,translations,captionTranslator};
})();
