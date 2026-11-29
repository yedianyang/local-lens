import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../extension/'+name,import.meta.url),'utf8');
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(existing=new Map(),manual=false,{allowInjection=true}={}){
 let toasts=[];
 let installed,startup,click;const badges=[],titles=[],messages=[],operations=[];
 const chrome={runtime:{id:'lens',onMessage:{addListener(){}},onInstalled:{addListener:fn=>installed=fn},onStartup:{addListener:fn=>startup=fn}},storage:{local:{get:async defaults=>({...defaults,serverToken:''})}},contextMenus:{removeAll:callback=>operation('removeAll',null,callback,()=>existing.clear()),create:(item,callback)=>{operation('create',item,callback,()=>{assert.equal(existing.has(item.id),false);if(item.parentId)assert.equal(existing.has(item.parentId),true);existing.set(item.id,item);});return item.id;},onClicked:{addListener:fn=>click=fn}},action:{setBadgeText:async value=>badges.push(value),setTitle:async value=>titles.push(value)},tabs:{get:async id=>({id,url:'https://example.com/page'}),sendMessage:async(id,message)=>{messages.push(message);return{ok:true};}},scripting:{executeScript:async value=>{if(value.args?.[0]?.toast){if(!allowInjection)throw Error('Cannot access contents of the page');toasts.push(value);return[];}return value.func?[{frameId:0,documentId:'doc1',result:{ok:true}}]:[];}}};
 function operation(method,item,callback,apply){const action={method,item,finish(error){if(error)chrome.runtime.lastError={message:error};else apply();try{callback?.();}finally{delete chrome.runtime.lastError;}}};operations.push(action);if(!manual)queueMicrotask(()=>action.finish());}
 const context=vm.createContext({URL,AbortController,setTimeout,clearTimeout,chrome});context.importScripts=(...files)=>files.forEach(file=>vm.runInContext(read(file),context));vm.runInContext(read('background.js'),context);
 return{toasts,existing,badges,titles,messages,operations,installed:()=>installed(),startup:()=>startup(),click:(info,tab={id:7})=>click(info,tab)};
}
test('worker wake-up registers no menus and never removes existing ones',async()=>{
 const menus=new Map([['local-lens',{id:'local-lens'}]]);const f=fixture(menus);await turn();
 assert.equal(f.operations.length,0);assert.equal(menus.size,1);
});
test('context menus rebuild on install and startup without duplication',async()=>{
 const menus=new Map();const f=fixture(menus);await turn();assert.equal(menus.size,0);
 f.installed();await turn();await turn();assert.equal(menus.size,5);
 f.installed();f.startup();await turn();await turn();assert.equal(menus.size,5);assert.equal(menus.get('local-lens').title,'Local Lens');
 const woken=fixture(menus);await turn();assert.equal(woken.operations.length,0);assert.equal(menus.size,5);
});
test('article menu registers 收藏本页 and forwards the save command', async () => {
 const f=fixture();
 f.installed();await turn();
 const item=f.existing.get('local-lens-save-article');
 assert.equal(item?.title,'收藏本页');
 assert.equal(item.parentId,'local-lens');
 f.click({menuItemId:item.id,frameId:0});await turn();
 assert.equal(f.messages[0].command,'saveArticle');
 assert.equal(f.messages[0].pageUrl,'https://example.com/page');
});
test('selection menu passes exact snapshot to document receiver and reports success',async()=>{
 const f=fixture();await turn();f.click({menuItemId:'local-lens-selection',selectionText:'A selected phrase',frameId:0,editable:false});await turn();await turn();
 assert.equal(f.messages[0].command,'translateSelection');assert.equal(f.messages[0].text,'A selected phrase');assert.equal(f.badges.at(-1).text,'');
});
test('restricted iframe/input selection produces visible badge without dispatch',async()=>{
 const f=fixture();await turn();f.click({menuItemId:'local-lens-selection',selectionText:'private',frameId:2});await turn();
 assert.equal(f.messages.length,0);assert.equal(f.badges.at(-1).text,'!');assert.match(f.titles.at(-1).title,/主页面/);
});
test('callback-only Chrome waits for removal and each creation before issuing the next operation',async()=>{
 const f=fixture(new Map(),true);f.installed();await turn();
 assert.equal(f.operations.length,1);assert.equal(f.operations[0].method,'removeAll');
 f.operations[0].finish();await turn();assert.equal(f.operations.length,2);assert.equal(f.operations[1].item.id,'local-lens');
 f.operations[1].finish();await turn();assert.equal(f.operations.length,3);assert.equal(f.operations[2].item.parentId,'local-lens');
 for(let index=2;index<6;index++){assert.equal(f.operations.length,index+1);f.operations[index].finish();await turn();}
 assert.equal(f.existing.size,5);
});
test('runtime.lastError on menu removal or creation stops initialization and displays an action error',async()=>{
 for(const failAt of ['removeAll','create']){
  const f=fixture(new Map(),true);f.startup();await turn();
  if(failAt==='create'){f.operations[0].finish();await turn();}
  f.operations.at(-1).finish('simulated menu API failure');await turn();
  assert.equal(f.operations.length,failAt==='create'?2:1);assert.equal(f.badges.at(-1)?.text,'!');assert.match(f.titles.at(-1)?.title||'',/菜单初始化失败/);
 }
});

test('a failed menu action also shows one short tip in the page',async()=>{
 const f=fixture();await turn();f.click({menuItemId:'local-lens-selection',selectionText:'private',frameId:2});await turn();await turn();
 assert.equal(f.toasts.length,1);assert.equal(f.toasts[0].target.tabId,7);
 assert.match(f.toasts[0].args[0].toast,/主页面/);assert.equal(f.badges.at(-1).text,'!');
});
test('a page that refuses injection keeps the badge and title and raises nothing',async()=>{
 const f=fixture(new Map(),false,{allowInjection:false});await turn();
 f.click({menuItemId:'local-lens-selection',selectionText:'private',frameId:2});await turn();await turn();
 assert.equal(f.toasts.length,0);assert.equal(f.badges.at(-1).text,'!');assert.match(f.titles.at(-1).title,/主页面/);
});
test('a successful menu action shows no tip',async()=>{
 const f=fixture();await turn();f.click({menuItemId:'local-lens-page',frameId:0});await turn();await turn();
 assert.equal(f.toasts.length,0);
});
