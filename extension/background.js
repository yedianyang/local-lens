importScripts('core.js','reader-entry.js');
const core=globalThis.LocalLensCore;
const REQUEST_TIMEOUT=200000;
const STREAMED_ACTIONS=new Set(['translate','ask']);
// Abort controllers of in-flight requests, keyed by tab, frame and the content script's requestId.
const inflight=new Map();
const RECONNECT_MESSAGE='连接已失效，请重新连接。';
const requestKey=(sender,requestId)=>`${sender.tab?.id}:${sender.frameId}:${requestId}`;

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
  const settingsRequest=['config','models'].includes(message.action);
  const config=await chrome.storage.local.get({...core.defaults,serverToken:''});
  const base=core.serverBase(config.serverUrl);
  if(!config.serverToken)throw Object.assign(Error(RECONNECT_MESSAGE),{reconnect:true});
  if(message.action==='models'&&!core.isServiceId(message.provider))throw Error('模型服务无效');
  const request=settingsRequest
    ?{path:message.action==='config'?'/api/config':'/api/models?provider='+encodeURIComponent(message.provider),method:'GET'}
    :core.requestFor(message,config);
  const headers={'Content-Type':'application/json',Authorization:`Bearer ${config.serverToken}`};
  if(STREAMED_ACTIONS.has(message.action))headers.Accept='application/x-ndjson';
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
async function openConnectPage(){
  const config=await chrome.storage.local.get(core.defaults);
  await chrome.tabs.create({url:core.serverBase(config.serverUrl)+'/connect.html#'+new URLSearchParams({extension:chrome.runtime.id})});
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  // Accept extension-owned isolated worlds only, never a page bridge.
  if(sender.id!==chrome.runtime.id) return false;
  if(message?.action==='cancel'){
    if(typeof message.requestId==='string')inflight.get(requestKey(sender,message.requestId))?.abort('cancelled');
    respond({ok:true});
    return false;
  }
  if(message?.action==='reconnect'){
    // Only the popup and content scripts in web pages may ask. Other extension pages may not.
    const fromPopup=sender.url===`chrome-extension://${chrome.runtime.id}/popup.html`;
    const fromContent=Boolean(sender.tab)&&!String(sender.url||'').startsWith('chrome-extension://');
    if(!fromPopup&&!fromContent)return false;
    openConnectPage().then(()=>respond({ok:true}),error=>respond({ok:false,error:String(error?.message||error)}));
    return true;
  }
  const settingsRequest=['config','models'].includes(message?.action);
  if(settingsRequest&&sender.url!==`chrome-extension://${chrome.runtime.id}/popup.html`)return false;
  if(!settingsRequest&&!['translate','ask','notes','saveNote','deleteNote'].includes(message?.action)) return false;
  // Register before the first await, so a cancel that arrives early still finds the request.
  const controller=new AbortController();
  const key=typeof message.requestId==='string'?requestKey(sender,message.requestId):null;
  if(key)inflight.set(key,controller);
  const timer=setTimeout(()=>controller.abort('timeout'),REQUEST_TIMEOUT);
  relay(message,controller.signal)
    .then(data=>respond({ok:true,data}),error=>respond(failure(error,controller.signal)))
    .finally(()=>{
      clearTimeout(timer);
      if(key&&inflight.get(key)===controller)inflight.delete(key);
    });
  return true;
});
async function closePairingTab(tabId){
  const config=await chrome.storage.local.get(core.defaults);
  const tab=await chrome.tabs.get(tabId);
  const page=new URL(tab.url);
  if(page.origin===core.serverBase(config.serverUrl)&&page.pathname==='/connect.html')await chrome.tabs.remove(tabId);
}
chrome.runtime.onMessageExternal?.addListener((message,sender,respond)=>{
 (async()=>{
  if(message?.action!=='pair'||!sender.tab)throw Error('不允许的连接请求');
  const config=await chrome.storage.local.get(core.defaults);
  const expected=core.serverBase(config.serverUrl),page=new URL(sender.url);
  if(page.origin!==expected||page.pathname!=='/connect.html'||(sender.origin&&sender.origin!==expected)||message.serverUrl!==expected)throw Error('连接请求来源无效');
  if(typeof message.token!=='string'||!/^[a-f0-9]{64}$/.test(message.token))throw Error('连接信息无效，请重试');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  try{
   const response=await fetch(expected+'/api/config',{headers:{Authorization:'Bearer '+message.token},redirect:'error',credentials:'omit',signal:controller.signal});
   await response.body?.cancel();
   if(!response.ok)throw Error('本机服务未接受连接，请重新连接');
   const current=await chrome.storage.local.get(core.defaults);
   if(core.serverBase(current.serverUrl)!==expected)throw Error('服务地址已改变，请重新连接');
   await chrome.storage.local.set({serverUrl:expected,serverToken:message.token});
   return{ok:true};
  }finally{clearTimeout(timer);}
 })().then(result=>{
  respond(result);
  // The pairing tab has done its job.
  // Only when the tab still shows the pairing page, not somewhere the user went meanwhile.
  closePairingTab(sender.tab.id).catch(()=>{});
 },()=>respond({ok:false,error:'无法完成本机连接，请重新打开扩展的连接页再试。'}));
 return true;
});

// Chrome keeps menus while the worker sleeps. Rebuild serially on install and browser startup only.
if(chrome.contextMenus){
 const menuCommands={'local-lens-open':'open','local-lens-page':'translatePage','local-lens-selection':'translateSelection'};
 let menuRegistration=Promise.resolve();
 // Runs inside the page. Shows one short line for a few seconds.
 const showTip=({toast})=>{
  const id='local-lens-tip';
  document.getElementById(id)?.remove();
  const tip=document.createElement('div');
  tip.id=id;tip.setAttribute('role','status');tip.textContent=toast;
  tip.style.cssText='position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:320px;padding:10px 14px;border-radius:10px;background:#1f1f1f;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3)';
  document.documentElement.append(tip);
  setTimeout(()=>tip.remove(),5000);
 };
 const tipInPage=async(tabId,message)=>{
  if(!Number.isInteger(tabId))return;
  // Pages that refuse injection keep only the badge and title.
  try{await chrome.scripting.executeScript({target:{tabId},func:showTip,args:[{toast:message}]});}catch{}
 };
 const report=async(tabId,error)=>{
  const target=Number.isInteger(tabId)?{tabId}:{};
  if(error)await tipInPage(tabId,error.message);
  await chrome.action.setBadgeText({...target,text:error?'!':''});
  await chrome.action.setTitle({...target,title:error?'Local Lens：'+error.message:'打开 Local Lens'});
 };
 const menuCall=(method,...args)=>new Promise((resolve,reject)=>{
  chrome.contextMenus[method](...args,()=>{
   const error=chrome.runtime.lastError;
   if(error)reject(Error(error.message));else resolve();
  });
 });
 function registerMenus(){
  menuRegistration=menuRegistration.catch(()=>{}).then(async()=>{
   await menuCall('removeAll');
   await menuCall('create',{id:'local-lens',title:'Local Lens',contexts:['page','selection']});
   await menuCall('create',{id:'local-lens-open',parentId:'local-lens',title:'打开翻译浮窗',contexts:['page','selection']});
   await menuCall('create',{id:'local-lens-page',parentId:'local-lens',title:'翻译网页',contexts:['page','selection']});
   await menuCall('create',{id:'local-lens-selection',parentId:'local-lens',title:'翻译选中文字',contexts:['selection']});
  });
  return menuRegistration;
 }
 chrome.contextMenus.onClicked.addListener((info,tab)=>{
  const command=menuCommands[info.menuItemId];if(!command)return;
  LocalLensEntry.open(chrome,{tabId:tab?.id,expectedUrl:tab?.url,command,text:info.selectionText,frameId:info.frameId,editable:info.editable}).then(()=>report(tab?.id),error=>report(tab?.id,error)).catch(()=>{});
 });
 const register=()=>{registerMenus().then(()=>report(),error=>report(undefined,Error('右键菜单初始化失败，请重新加载扩展。'))).catch(()=>{});};
 chrome.runtime.onInstalled?.addListener(register);
 chrome.runtime.onStartup?.addListener(register);
}
