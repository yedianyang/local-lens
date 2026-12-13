/* Shared popup/context-menu entry. Only the non-secret service address enters a tab. */
(() => {
  const commands=new Set(['open','translatePage','translateSelection','saveArticle']);
  const files=['core.js','dom-extract.js','captions.js','page-translator.js','content-rpc.js','selection-card.js','content-notes.js','content.js'];
  const PAGE_CHANGED='网页已切换，请重新打开。';
  const OPEN_FAILED='无法在此页面打开阅读助手。请刷新普通网页后重试。';
  function validatePage(value,base){
    let page;try{page=new URL(value);}catch{throw Error('无法读取当前网页地址，请刷新后重试。');}
    if(!['http:','https:'].includes(page.protocol)||page.hostname==='chromewebstore.google.com'||(page.hostname==='chrome.google.com'&&page.pathname.startsWith('/webstore')))throw Error('这个页面不允许扩展运行。请在普通 HTTP 或 HTTPS 网页打开阅读助手。');
    if(LocalLensCore.isManagementUrl(page.href,base))throw Error('本地管理页无需翻译，请打开其他网页。');
    return page.href;
  }
  function validateSelection(options){
    if(options.editable||typeof options.text!=='string'||!options.text.trim())throw Error('请在网页正文中选择 1 至 24000 字符，不支持输入框内的选文。');
    // Same wording as the floating panel, so both entry points report one error.
    if(options.text.length>24000)throw Error('选中的文字超过 24000 字符，请缩短后重试。');
  }
  // Chrome API failures carry English internals; show one actionable message instead.
  async function chromeCall(promise){
    try{return await promise;}catch{throw Error(OPEN_FAILED);}
  }
  // Runs inside the page. It must not throw: executeScript resolves with result null when it does.
  function probe(serverUrl,expectedUrl){
    if(location.href!==expectedUrl)return{changed:true};
    globalThis.__localLensServerUrl=serverUrl;
    return{ok:true};
  }
  async function open(chrome,options={}){
    const command=options.command||'open';
    if(!commands.has(command))throw Error('不允许的阅读助手操作。');
    if(options.frameId&&options.frameId!==0)throw Error('请在主页面使用阅读助手，暂不支持框架内选文。');
    if(command==='translateSelection')validateSelection(options);
    const config=await chrome.storage.local.get({serverUrl:LocalLensCore.defaults.serverUrl});
    const base=LocalLensCore.serverBase(config.serverUrl);
    let id=options.tabId;
    if(id===undefined){const [tab]=await chrome.tabs.query({active:true,currentWindow:true});id=tab?.id;}
    if(!Number.isInteger(id))throw Error('找不到当前网页，请重新打开阅读助手。');
    const initial=await chrome.tabs.get(id);validatePage(initial.url,base);
    if(options.expectedUrl&&initial.url!==options.expectedUrl)throw Error(PAGE_CHANGED);
    const pageUrl=initial.url;
    const assertSamePage=async()=>{
      if((await chromeCall(chrome.tabs.get(id))).url!==pageUrl)throw Error(PAGE_CHANGED);
    };
    // injectImmediately: a slow synchronous page script must not hold the panel until DOMContentLoaded.
    const injected=await chromeCall(chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:probe,args:[base,pageUrl],injectImmediately:true}));
    const frame=injected?.find(result=>result.frameId===0||result.frameId===undefined);
    if(frame?.result?.changed)throw Error(PAGE_CHANGED);
    if(frame?.result?.ok!==true)throw Error(OPEN_FAILED);
    if(!frame.documentId)throw Error('无法确认网页文档，请更新 Chrome 后重试。');
    const documentId=frame.documentId;
    await assertSamePage();
    await chromeCall(chrome.scripting.executeScript({target:{tabId:id,documentIds:[documentId]},files,injectImmediately:true}));
    await assertSamePage();
    const message={action:'reader',command,pageUrl,...(command==='translateSelection'?{text:options.text}:{})};
    const response=await chromeCall(chrome.tabs.sendMessage(id,message,{documentId}));
    // The content script's own wording (including 网页已切换) reaches the user unchanged.
    if(!response?.ok)throw Error(response?.error||'阅读助手未能打开，请刷新页面后重试。');
    return{ok:true};
  }
  globalThis.LocalLensEntry={open,validatePage,files};
})();
