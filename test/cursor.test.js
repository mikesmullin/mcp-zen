import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCursorNotifier,cursorEvent} from '../mcp-server/cursor-notifier.js';
import {AgentBrowserAdapter} from '../mcp-server/adapter.js';
import {MockBrowser} from './helpers/mock-browser.js';

test('optional notifications wait for acknowledgement and use only the documented socket protocol',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'zen-cursor-')),socketPath=path.join(dir,'socket');let received;
 const server=net.createServer(c=>c.once('data',bytes=>{received=JSON.parse(bytes);setTimeout(()=>c.end(JSON.stringify({version:1,requestId:received.requestId,ok:true})+'\n'),20);}));
 await new Promise(r=>server.listen(socketPath,r));t.after(async()=>{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 const notifier=createCursorNotifier({socketPath,enabled:true});assert.equal(notifier.available(),true);
 assert.equal(await notifier.notify('before_click',{space:'screen-device-pixels',x:12,y:34}),true);
 assert.equal(received.event,'before_click');assert.deepEqual(received.position,{space:'screen-device-pixels',x:12,y:34});assert.ok(received.expiresAt>Date.now());
});
test('missing and unresponsive listeners are optional',async t=>{
 const absent=createCursorNotifier({socketPath:'/nonexistent/agent-cursor.sock'});assert.equal(await absent.notify('before_click'),false);
 const dir=await mkdtemp(path.join(os.tmpdir(),'zen-cursor-')),socketPath=path.join(dir,'socket'),sockets=[];
 const server=net.createServer(c=>{sockets.push(c);c.on('error',()=>{});});await new Promise(r=>server.listen(socketPath,r));t.after(async()=>{sockets.forEach(s=>s.destroy());await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
 assert.equal(await createCursorNotifier({socketPath,enabled:true,timeoutMs:30}).notify('before_click'),false);
});
test('indirect clicks, typing and dropdown changes map to cursor events',()=>{
 for(const [cmd,args,event]of [['click',{},'before_click'],['find',{},'before_click'],['find',{action:'fill'},'before_type'],['check',{},'before_click'],['type',{},'before_type'],['select',{},'before_select'],['press',{key:'Enter'},'before_click']])assert.equal(cursorEvent(cmd,args),event);
 assert.equal(cursorEvent('find',{action:'text'}),undefined);assert.equal(cursorEvent('snapshot',{}),undefined);
});
test('prepare -> animate -> guarded action happens once, including unavailable notification',async()=>{
 for(const delivered of [true,false]){
 const api=new MockBrowser(),order=[];api.hook=async(cmd,args)=>{if(cmd==='interaction_prepare')order.push('prepare');if(cmd==='click'){order.push('click');assert.equal(args.cursorToken,'prepared-token');}};
 const a=new AgentBrowserAdapter(api,{cursor:{available:()=>true,notify:async()=>{order.push('animate');return delivered;}}});
 const r=await a.call('zen__browser_click',{selector:'#button'});assert.equal(r.isError,false);assert.deepEqual(order,['prepare','animate','click']);
 }
});
test('absent listener skips preparation; typing highlight ends even on input failure',async()=>{
 const api=new MockBrowser();const a=new AgentBrowserAdapter(api,{cursor:{available:()=>false,notify:async()=>{throw Error('unexpected');}}});
 assert.equal((await a.call('zen__browser_click',{selector:'#button'})).isError,false);assert.ok(!api.calls.some(c=>c.cmd==='interaction_prepare'));
 const events=[];api.hook=async cmd=>{if(cmd==='fill')throw Error('input failed');};const b=new AgentBrowserAdapter(api,{cursor:{available:()=>true,notify:async event=>{events.push(event);return true;}}});
 assert.equal((await b.call('zen__browser_fill',{selector:'#input',text:'hello'})).isError,true);assert.deepEqual(events,['before_type','typing_end']);
});
test('operator steering during animation never sends the old click',async()=>{
 const api=new MockBrowser();api.tabs.push({id:99,url:'https://other.test',title:'Other',active:false});
 const a=new AgentBrowserAdapter(api,{cursor:{available:()=>true,notify:async()=>{api.tabs[0].active=false;api.tabs[1].active=true;return true;}}});
 await a.call('zen__browser_snapshot',{});
 const r=await a.call('zen__browser_click',{selector:'e1'});assert.equal(r.isError,false);assert.equal(r.structuredContent.response.data.contextChanged,true);assert.ok(!api.calls.some(c=>c.cmd==='click'));
});
