const form=document.querySelector('form'),status=document.querySelector('#status');
const connection=document.querySelector('#connection-status'),providerStatus=document.querySelector('#provider-status');
let serviceConfig=null,modelSequence=0,modelEdited=false,pairedBase=LocalLensCore.defaults.serverUrl;
const rpc=async message=>{const result=await chrome.runtime.sendMessage(message);if(!result?.ok)throw Error(result?.error||'无法连接本机服务');return result.data;};
function providerHint(){
 const provider=form.elements.provider.value;
 const hints={ollama:'使用本机 Ollama，无需 API Key。',chatgpt:!serviceConfig?'ChatGPT 登录无需 API Key。连接本机服务后会读取已有登录状态。':serviceConfig.oauth?.connected?'ChatGPT 已登录，无需 API Key。':'请在本地管理页登录 ChatGPT，无需 API Key。',openai:serviceConfig?.providers?.openai?.configured?'OpenAI API Key 已配置。':'OpenAI API 需要单独的 API Key。已登录 ChatGPT 可直接使用 ChatGPT 登录方式。',deepseek:serviceConfig?.providers?.deepseek?.configured?'DeepSeek API Key 已配置。':'请在本地管理页配置 DeepSeek API Key。'};
 providerStatus.textContent=hints[provider]||'';
 document.querySelector('#use-chatgpt').hidden=!(serviceConfig?.oauth?.connected&&provider!=='chatgpt');
}
async function loadModels(){
 const sequence=++modelSequence,provider=form.elements.provider.value;
 document.querySelector('#models').replaceChildren();providerHint();
 if(!form.elements.serverToken.value)return;
 if(provider==='chatgpt'&&!serviceConfig?.oauth?.connected)return;
 if(['openai','deepseek'].includes(provider)&&!serviceConfig?.providers?.[provider]?.configured)return;
 try{
  const {models}=await rpc({action:'models',provider});
  if(sequence!==modelSequence||provider!==form.elements.provider.value)return;
  for(const model of models){const option=document.createElement('option');option.value=model.id;option.label=model.name;document.querySelector('#models').append(option);}
  if(models.length&&(!form.elements.model.value||(!modelEdited&&!models.some(m=>m.id===form.elements.model.value))))form.elements.model.value=models[0].id;
  if(!models.length)status.textContent='没有读取到模型，可刷新列表或手动填写实际可用模型。';
 }catch(error){if(sequence===modelSequence)status.textContent=error.message+'。可以重试或手动填写模型名称。';}
}
async function refreshConnection(){
 serviceConfig=null;
 if(!form.elements.serverToken.value){connection.textContent='尚未连接本机服务，点击下方按钮即可。';providerHint();return;}
 try{serviceConfig=await rpc({action:'config'});connection.textContent='已连接本机服务';document.querySelector('#connect').textContent='重新连接本机服务';await loadModels();}
 catch(error){connection.textContent=error.message+'。请点击连接按钮重新连接。';providerHint();}
}
const ready=chrome.storage.local.get(null).then(async stored=>{
 const config={...LocalLensCore.defaults,serverToken:'',...stored};
 for(const [key,value] of Object.entries(config))if(form.elements[key])form.elements[key].value=value;
 pairedBase=config.serverUrl;modelEdited=Boolean(stored.model);await refreshConnection();
});
form.elements.model.addEventListener('input',()=>{modelEdited=true;});
form.elements.provider.addEventListener('change',()=>{
 const models={ollama:'qwen3:4b',deepseek:'deepseek-chat',openai:'gpt-4.1-mini',chatgpt:''};
 form.elements.model.value=models[form.elements.provider.value]||'';form.elements.askModel.value='';modelEdited=false;
 form.elements.model.placeholder='连接后自动读取，也可手动填写';loadModels();
});
async function connect(){
 const base=LocalLensCore.serverBase(form.elements.serverUrl.value);
 const previous=await chrome.storage.local.get({serverUrl:LocalLensCore.defaults.serverUrl});
 const config=Object.fromEntries(new FormData(form));config.serverUrl=base;
 if(previous.serverUrl!==base){config.serverToken='';form.elements.serverToken.value='';}
 await chrome.storage.local.set(config);
 await chrome.tabs.create({url:base+'/connect.html#'+new URLSearchParams({extension:chrome.runtime.id})});
 status.textContent='已打开本机连接页。点击“允许连接”后，回到网页重新打开阅读助手。';
}
document.querySelector('#connect').onclick=async()=>{try{await ready;await connect();}catch(error){status.textContent=error.message;}};
document.querySelector('#refresh-models').onclick=()=>loadModels();
document.querySelector('#use-chatgpt').onclick=()=>{form.elements.provider.value='chatgpt';form.elements.provider.dispatchEvent(new Event('change'));};
document.querySelector('#manage').onclick=()=>{try{chrome.tabs.create({url:LocalLensCore.serverBase(form.elements.serverUrl.value)});}catch(error){status.textContent=error.message;}};
async function saveSettings(openAfter){
 await ready;
 const config=Object.fromEntries(new FormData(form));config.serverUrl=LocalLensCore.serverBase(config.serverUrl);
 if(config.serverUrl!==pairedBase){config.serverToken='';form.elements.serverToken.value='';}
 if(config.serverToken&&!config.model.trim())throw Error('请从模型列表选择一个模型，或填写实际可用的模型名称。');
 await chrome.storage.local.set(config);
 if(!openAfter){status.textContent='设置已保存。';return;}
 if(!config.serverToken){await connect();return;}
 await LocalLensEntry.open(chrome,{command:'open'});
 status.textContent='阅读助手已打开';window.close();
}
document.querySelector('#open-reader').onclick=async()=>{
 try{await LocalLensEntry.open(chrome,{command:'open'});status.textContent='翻译浮窗已打开。';window.close();}
 catch(error){status.textContent=error.message;}
};
document.querySelector('#save-settings').onclick=async()=>{
 try{await saveSettings(false);}catch(error){status.textContent=error.message;}
};
form.onsubmit=async event=>{
 event.preventDefault();
 try{await saveSettings(true);}catch(error){status.textContent=error.message;}
};
