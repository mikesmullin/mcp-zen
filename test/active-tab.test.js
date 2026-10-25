import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MessageHandler} from '../firefox-extension/message-handler.js';

test('extension independently blocks background navigation and metadata reads',async()=>{
 const calls=[];
 const api={tabs:{get:async()=>({id:10,windowId:1,active:false}),update:async()=>calls.push('navigate')},windows:{getLastFocused:async()=>({id:1})}};
 const handler=new MessageHandler(api,new Set(['open','get_url']));
 for(const cmd of ['open','get_url'])await assert.rejects(handler.execute({cmd,args:{tabId:10,url:'https://example.com'},deadline:Date.now()+1000}),{code:'ACTIVE_TAB_CHANGED'});
 assert.deepEqual(calls,[]);
});

test('selected tabs in other browser windows are not the current tab',async()=>{
 const api={tabs:{get:async()=>({id:10,windowId:1,active:true})},windows:{getLastFocused:async()=>({id:2})}};
 await assert.rejects(new MessageHandler(api).assertActive(10),{code:'ACTIVE_TAB_CHANGED'});
});

test('explicit tab switch selects the tab and visibly focuses its browser window',async()=>{
 const calls=[];
 const api={tabs:{update:async(id,args)=>{calls.push(['tab',id,args]);return{id,windowId:2};}},windows:{get:async()=>({state:'minimized'}),update:async(id,args)=>calls.push(['window',id,args])}};
 await new MessageHandler(api,new Set(['tab_switch'])).execute({cmd:'tab_switch',args:{tabId:11},deadline:Date.now()+1000});
 assert.deepEqual(calls,[['tab',11,{active:true}],['window',2,{focused:true,state:'normal'}]]);
});
