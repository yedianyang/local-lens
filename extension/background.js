importScripts('core.js','reader-entry.js','bg-transport.js');
const core=globalThis.LocalLensCore;
const {REQUEST_TIMEOUT,relay,failure}=globalThis.LocalLensBgTransport;
// Abort controllers of in-flight requests, keyed by tab, frame and the content script's requestId.
const inflight=new Map();
const requestKey=(sender,requestId)=>`${sender.tab?.id}:${sender.frameId}:${requestId}`;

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
  const meta=core.actionMeta(message?.action);
  if(!meta)return false;
  if(meta.scope==='popup'&&sender.url!==`chrome-extension://${chrome.runtime.id}/popup.html`)return false;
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
 const menuCommands={'local-lens-open':'open','local-lens-page':'translatePage','local-lens-selection':'translateSelection','local-lens-save-article':'saveArticle'};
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
   await menuCall('create',{id:'local-lens-save-article',parentId:'local-lens',title:'收藏本页',contexts:['page','selection']});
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
