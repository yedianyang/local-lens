importScripts('core.js','reader-entry.js');
const core=globalThis.LocalLensCore;
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  // Accept extension-owned isolated worlds only, never a page bridge.
  if(sender.id!==chrome.runtime.id) return false;
  const settingsRequest=['config','models'].includes(message?.action);
  if(settingsRequest&&sender.url!==`chrome-extension://${chrome.runtime.id}/popup.html`)return false;
  if(!settingsRequest&&!['translate','ask','notes','saveNote'].includes(message?.action)) return false;
  (async()=>{
    const config=await chrome.storage.local.get({...core.defaults,serverToken:''});
    const base=core.serverBase(config.serverUrl);
    if(!config.serverToken) throw Error('请点击扩展图标中的“连接本机服务”完成配对，无需 API Key');
    if(message.action==='models'&&!['ollama','chatgpt','openai','deepseek'].includes(message.provider))throw Error('模型服务无效');
    const request=settingsRequest?{path:message.action==='config'?'/api/config':'/api/models?provider='+encodeURIComponent(message.provider),method:'GET'}:core.requestFor(message,config);
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),90000);
    try {
      const response=await fetch(base+request.path,{method:request.method,headers:{'Content-Type':'application/json',Authorization:`Bearer ${config.serverToken}`},body:request.body?JSON.stringify(request.body):undefined,signal:controller.signal,redirect:'error',credentials:'omit'});
      const data=await response.json().catch(()=>({}));
      if(!response.ok) throw Error(typeof data.error==='string'?data.error:`本地服务返回 ${response.status}，请检查配对与模型设置`);
      if(message.action==='translate') core.translations(data,message.texts.length);
      return data;
    } finally {clearTimeout(timeout);}
  })().then(data=>respond({ok:true,data}),error=>respond({ok:false,error:error.name==='AbortError'?'模型响应超时，请重试':error.message==='Failed to fetch'?'无法连接本地服务，请启动服务后重试':error.message}));
  return true;
});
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
 })().then(respond,()=>respond({ok:false,error:'无法完成本机连接，请重新打开扩展的连接页再试。'}));
 return true;
});

// Menus survive service-worker suspension. Rebuild serially on every entry point.
if(chrome.contextMenus){
 const menuCommands={'local-lens-open':'open','local-lens-page':'translatePage','local-lens-selection':'translateSelection'};
 let menuRegistration=Promise.resolve();
 const report=async(tabId,error)=>{
  const target=Number.isInteger(tabId)?{tabId}:{};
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
 register();
}
