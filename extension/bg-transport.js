(() => {
  const core=globalThis.LocalLensCore;
  const RECONNECT_MESSAGE='连接已失效，请重新连接。';
  const REQUEST_TIMEOUT=200000;

  // An error that keeps the HTTP status, so the popup can tell a rejected pairing from other failures.
  function serverError(error,status){
    const message=typeof error==='string'?error:`本地服务返回 ${status}，请检查配对与模型设置`;
    return Object.assign(Error(message),Number.isInteger(status)?{status}:{});
  }
  // Parses one NDJSON line. Returns {data} for the final result, null for pings and unknown events.
  function streamEvent(line){
    if(!line.trim())return null;
    let event;
    try{event=JSON.parse(line);}catch{throw Error('本地服务返回的数据格式不正确，请重试');}
    if(event?.type==='result')return{data:event.data};
    if(event?.type==='error')throw serverError(event.error,event.status);
    return null;
  }
  async function readStream(body,signal){
    const reader=body.getReader(),decoder=new TextDecoder();
    // Ending the read on abort works even when the body stream ignores the fetch signal.
    const stop=()=>reader.cancel(signal.reason).catch(()=>{});
    signal.addEventListener('abort',stop);
    let buffer='';
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        // Each chunk counts as activity, so Chrome does not stop the idle worker mid-request.
        chrome.runtime.getPlatformInfo?.()?.catch?.(()=>{});
        buffer+=decoder.decode(value,{stream:true});
        const lines=buffer.split('\n');
        buffer=lines.pop();
        for(const line of lines){
          const event=streamEvent(line);
          if(event)return event.data;
        }
      }
      const event=streamEvent(buffer+decoder.decode());
      if(event)return event.data;
      throw Error('本地服务连接中断，请重试');
    }finally{
      signal.removeEventListener('abort',stop);
      reader.cancel().catch(()=>{});
    }
  }
  async function readResponse(response,signal){
    const type=response.headers?.get('Content-Type')||'';
    if(response.ok&&type.includes('application/x-ndjson'))return readStream(response.body,signal);
    // Read the whole body first, so a dropped connection is not mistaken for a JSON syntax error.
    let text;
    try{text=await response.text();}catch(error){
      if(signal.aborted)throw error;
      throw Error('本地服务连接中断，请重试');
    }
    let data;
    // A successful delete may answer with no body at all.
    if(response.ok&&!text.trim())return{};
    try{data=JSON.parse(text);}catch{
      if(response.ok)throw Error('本地服务返回了不完整的数据');
      data={};
    }
    if(!response.ok)throw serverError(data?.error,response.status);
    return data;
  }
  async function relay(message,signal){
    const config=await chrome.storage.local.get({...core.defaults,serverToken:''});
    const base=core.serverBase(config.serverUrl);
    if(!config.serverToken)throw Object.assign(Error(RECONNECT_MESSAGE),{reconnect:true});
    const request=core.requestFor(message,config);
    const headers={'Content-Type':'application/json',Authorization:`Bearer ${config.serverToken}`};
    if(core.actionMeta(message.action)?.streamed)headers.Accept='application/x-ndjson';
    const response=await fetch(base+request.path,{
      method:request.method,headers,
      body:request.body?JSON.stringify(request.body):undefined,
      signal,redirect:'error',credentials:'omit'
    });
    const data=await readResponse(response,signal);
    if(message.action==='translate'){
      core.translations(data,message.texts.length);
      return{...data,targetLanguage:request.body.targetLanguage};
    }
    return data;
  }
  function failure(error,signal){
    if(signal.reason==='cancelled')return{ok:false,cancelled:true,error:'已取消'};
    if(signal.reason==='timeout')return{ok:false,error:'模型响应超时，请重试'};
    const status=Number.isInteger(error?.status)?{status:error.status}:{};
    if(error?.reconnect||error?.status===401||error?.status===403)return{ok:false,...status,reconnect:true,error:RECONNECT_MESSAGE};
    if(error?.message==='Failed to fetch')return{ok:false,offline:true,error:'无法连接本地服务，请启动服务后重试'};
    return{ok:false,...status,error:String(error?.message||error)};
  }

  globalThis.LocalLensBgTransport={RECONNECT_MESSAGE,REQUEST_TIMEOUT,relay,failure};
})();
