import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentBrowserAdapter } from "../mcp-server/adapter.js";
import { MockBrowser } from "./helpers/mock-browser.js";

const setup = () => {
  const api = new MockBrowser();
  const adapter = new AgentBrowserAdapter(api);
  const call = (name, args = {}) => adapter.call(`zen__browser_${name}`, args);
  return { api, adapter, call };
};
const data = (result) => { assert.equal(result.isError, false, result.content[0].text); return result.structuredContent.response.data; };

test("manual tab changes are followed and public active reflects the browser", async () => {
  const { api, call } = setup();
  data(await call("get_url"));
  api.tabs.push({id:99,url:"https://other.test",title:"Other",active:true});
  api.tabs[0].active = false;
  const changed=await call("get_url");assert.equal(data(changed).url,"https://other.test");assert.equal(changed.content[0].text, 'Warning: Detected active tab change from "Personal" (https://example.com/) to "Other" (https://other.test). Subsequent commands will apply to the newly selected tab.');
  const listing=data(await call("tab_list"));
  assert.equal(listing.tabs.find(t=>t.targetId==='firefox:10').active,false);
  assert.equal(listing.tabs.find(t=>t.targetId==='firefox:99').current,true);
  assert.equal(api.calls.filter(c=>c.cmd==='tab_switch').length,0);
});

 test("inactive tabs cannot be closed and old refs cannot follow manual switches",async()=>{
  const {api,call}=setup();
  data(await call("snapshot"));
  api.tabs.push({id:99,url:"https://other.test",title:"Other",active:true});api.tabs[0].active=false;
  const redirected=data(await call("click",{selector:'@e1'}));assert.equal(redirected.contextChanged,true);assert.equal(redirected.previousAction,'not_sent');
  assert.equal((await call("tab_close",{tab:'firefox:10'})).structuredContent.response.data.code,'ACTIVE_TAB_CHANGED');
  data(await call("tab_switch",{tab:'firefox:10'}));
  data(await call("tab_close",{tab:'firefox:10'}));
});

test("active tab in another container requires an explicit visible switch",async()=>{
 const {call}=setup();data(await call('tab_new',{session:'a'}));
 assert.equal((await call('get_url')).structuredContent.response.data.code,'ACTIVE_TAB_REQUIRED');
 data(await call('tab_switch',{tab:'firefox:10'}));assert.equal(data(await call('get_url')).url,'https://example.com/');
});

test("multiple windows use browser focus metadata; old ambiguous extensions fail closed",async()=>{
 const {api,call}=setup();api.tabs[0].windowLastFocused=false;
 api.tabs.push({id:99,url:'https://other.test',active:true,windowId:2,windowLastFocused:true});
 assert.equal(data(await call('get_url')).url,'https://other.test');
 delete api.tabs[0].windowLastFocused;delete api.tabs[1].windowLastFocused;
 assert.equal((await call('get_url')).structuredContent.response.data.code,'ACTIVE_TAB_REQUIRED');
});

test("a foreground change between selection and dispatch follows the new tab with a warning",async()=>{
 const {api,call}=setup();let lists=0;
 api.tabs.push({id:99,url:'https://other.test',active:false});
 api.hook=async cmd=>{if(cmd==='tab_list'&&++lists===2){api.tabs[0].active=false;api.tabs[1].active=true;}};
 const result=await call('get_url');assert.equal(data(result).url,'https://other.test');assert.match(result.content[0].text,/active tab change/);
 assert.equal(api.calls.filter(c=>c.cmd==='get_url').at(-1).args.tabId,99);
});

test("named sessions use distinct containers, labels, and never close personal tabs", async () => {
  const { api, call } = setup();
  const a = data(await call("tab_new", { session: "a", label: "work", url: "example.org" }));
  const b = data(await call("tab_new", { session: "b", label: "work" }));
  assert.equal(a.id, "t1");
  assert.equal(b.id, "t1");
  assert.notEqual(api.tabs[1].cookieStoreId, api.tabs[2].cookieStoreId);
  assert.equal(data(await call("tab_list", { session: "a" })).tabs.length, 1);
  data(await call("tab_switch", { session: "a", tab: "work" }));
  assert.equal(data(await call("get_url", { session: "a" })).url, "https://example.org/");
  assert.equal((await call("tab_new", { session: "a", label: "work" })).isError, true);
  data(await call("close", { all: true }));
  assert.deepEqual(api.tabs.map((tab) => tab.id), [10]);
});

test("refs are monotonic and bound to a session, tab, and document", async () => {
  const { api, call } = setup();
  const first = data(await call("snapshot"));
  assert.ok(first.refs.e1);
  data(await call("click", { selector: "@e1" }));
  assert.equal(api.calls.filter(c=>c.cmd==="click").at(-1).args.documentId, "document-1");
  data(await call("click", { selector: "e1" }));
  assert.equal(api.calls.filter(c=>c.cmd==="click").at(-1).args.documentId, "document-1");
  assert.equal((await call("click", { selector: "e1", session: "other" })).structuredContent.response.data.code, "ACTIVE_TAB_REQUIRED");
  assert.ok(data(await call("snapshot")).refs.e2);
  api.documentId = "document-2";
  assert.equal((await call("click", { selector: "@e1" })).structuredContent.response.data.code, "STALE_REF");
  assert.equal((await call("click", { selector: "e1" })).structuredContent.response.data.code, "STALE_REF");
  data(await call("open", { url: "example.org" }));
  assert.equal((await call("click", { selector: "@e2" })).structuredContent.response.data.code, "STALE_REF");
  assert.ok(data(await call("snapshot")).refs.e3);
  data(await call("tab_new"));
  assert.equal((await call("click", { selector: "@e3" })).isError, true);
  assert.equal((await call("click", { selector: "e3" })).isError, true);
});

test("unsupported launch/security/restore settings fail before browser side effects", async () => {
  const { api, call } = setup();
  for (const args of [{ allowedDomains: [] }, { restore: false }, { extraArgs: [] }, { caCert: "cert.pem" }, { headed: true }, { webmcp: false }]) {
    const result = await call("open", { url: "example.com", ...args });
    assert.equal(result.structuredContent.response.data.code, "UNSUPPORTED_CAPABILITY");
  }
  assert.equal((await call("wait_for_load", { state: "networkidle" })).isError, true);
  assert.equal(api.calls.length, 0);
});

test("queued calls expire without side effects across serialized sessions", async () => {
  const { api, call } = setup();
  const long = call("wait_ms", { ms: 80 });
  const expired = await call("tab_new", { timeoutMs: 15 });
  assert.equal(expired.isError, true);
  assert.equal(data(await call("wait_ms", { session: "other", ms: 1 })).waited, 1);
  await long;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(api.calls.length, 0);
});

test("close all waits for existing session work and gates later work", async () => {
  const { api, call } = setup();
  const create = call("tab_new", { session: "a" });
  const close = call("close", { all: true });
  const later = call("tab_new", { session: "b" });
  data(await create); data(await close); data(await later);
  assert.equal(api.tabs.length, 2);
  assert.equal(api.tabs[1].cookieStoreId, "firefox-container-2");
});

test("read with a different url navigates the live tab instead of fetching anonymously", async () => {
  const { api, call } = setup();
  data(await call("get_url"));
  const before = api.calls.filter((item) => item.cmd === "open").length;
  data(await call("read"));
  assert.equal(api.calls.filter((item) => item.cmd === "open").length, before);
  data(await call("read", { url: "https://www.youtube.com/feed/subscriptions" }));
  const opens = api.calls.filter((item) => item.cmd === "open");
  assert.equal(opens.at(-1).args.url, "https://www.youtube.com/feed/subscriptions");
  assert.ok(api.calls.some((item) => item.cmd === "read_page"));
  data(await call("read", { url: "https://www.youtube.com/feed/subscriptions" }));
  assert.equal(api.calls.filter((item) => item.cmd === "open" && item.args.url === "https://www.youtube.com/feed/subscriptions").length, 1);
});

test("partial input is not replayed after a human switch; fresh context is returned successfully",async()=>{
 const {api,call}=setup();data(await call('snapshot'));
 api.tabs.push({id:99,url:'https://other.test',title:'Other',active:false});
 api.hook=async cmd=>{if(cmd==='type'){api.tabs[0].active=false;api.tabs[1].active=true;throw Object.assign(new Error('tab changed during typing'),{code:'ACTIVE_TAB_CHANGED'});}};
 const result=await call('type',{selector:'#field',text:'hello'});
 assert.equal(data(result).contextChanged,true);assert.equal(data(result).previousAction,'possibly_partial');
 assert.equal(api.calls.filter(c=>c.cmd==='type').length,1);
 assert.equal(api.calls.filter(c=>c.cmd==='snapshot').at(-1).args.tabId,99);
});
