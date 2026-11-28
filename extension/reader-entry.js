/* Shared popup/context-menu entry. Only the non-secret service address enters a tab. */
(() => {
  const commands=new Set(['open','translatePage','translateSelection']);
  function validatePage(value,base){
    let page;try{page=new URL(value);}catch{throw Error('无法读取当前网页地址，请刷新后重试。');}
    if(!['http:','https:'].includes(page.protocol)||page.hostname==='chromewebstore.google.com'||(page.hostname==='chrome.google.com'&&page.pathname.startsWith('/webstore')))throw Error('这个页面不允许扩展运行。请在普通 HTTP 或 HTTPS 网页打开阅读助手。');
    if(LocalLensCore.isManagementUrl(page.href,base))throw Error('本地管理页无需翻译，请打开其他网页。');
    return page.href;
  }
  async function open(chrome,options={}){
    const command=options.command||'open';
    if(!commands.has(command))throw Error('不允许的阅读助手操作。');
    if(options.frameId&&options.frameId!==0)throw Error('请在主页面使用阅读助手，暂不支持框架内选文。');
    if(command==='translateSelection'&&(options.editable||typeof options.text!=='string'||!options.text.trim()||options.text.length>24000))throw Error('请在网页正文中选择 1 至 24000 字符，不支持输入框内的选文。');
    const config=await chrome.storage.local.get({serverUrl:LocalLensCore.defaults.serverUrl});
    const base=LocalLensCore.serverBase(config.serverUrl);
    let id=options.tabId;
    if(id===undefined){const [tab]=await chrome.tabs.query({active:true,currentWindow:true});id=tab?.id;}
    if(!Number.isInteger(id))throw Error('找不到当前网页，请重新打开阅读助手。');
    const initial=await chrome.tabs.get(id);validatePage(initial.url,base);
    if(options.expectedUrl&&initial.url!==options.expectedUrl)throw Error('页面已切换，请重新选择文字后重试。');
    const pageUrl=initial.url;
    let injected;
    try{
      injected=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:(serverUrl,expectedUrl)=>{
        if(location.href!==expectedUrl)throw Error('页面已切换，请重试。');
        globalThis.__localLensServerUrl=serverUrl;
        return{url:location.href};
      },args:[base,pageUrl]});
      const documentId=injected?.find(result=>result.frameId===0||result.frameId===undefined)?.documentId;
      if(!documentId)throw Error('无法确认网页文档，请更新 Chrome 后重试。');
      if((await chrome.tabs.get(id)).url!==pageUrl)throw Error('页面已切换，请重试。');
      await chrome.scripting.executeScript({target:{tabId:id,documentIds:[documentId]},files:['core.js','content.js']});
      if((await chrome.tabs.get(id)).url!==pageUrl)throw Error('页面已切换，请重试。');
      const response=await chrome.tabs.sendMessage(id,{action:'reader',command,pageUrl,...(command==='translateSelection'?{text:options.text}:{})},{documentId});
      if(!response?.ok)throw Error(response?.error||'阅读助手未能打开，请刷新页面后重试。');
      return{ok:true};
    }catch(error){
      if(/页面已切换|更新 Chrome|阅读助手/.test(error.message))throw error;
      throw Error('无法在此页面打开阅读助手。请刷新普通网页后重试。');
    }
  }
  globalThis.LocalLensEntry={open,validatePage};
})();
