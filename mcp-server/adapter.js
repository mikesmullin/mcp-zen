import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { coreTools, extraTools, zenTools, enabledTools, upstream, asZenBrowserName } from "@mcp-zen/common";
import {createCursorNotifier,cursorEvent} from './cursor-notifier.js';
import { normalizeUrl, readContent, urlsMatch } from "./read.js";

export class CapabilityError extends Error {
  code = "UNSUPPORTED_CAPABILITY";
}
const unsupportedCommon = ["restore", "restoreSave", "restoreCheckUrl", "restoreCheckText", "restoreCheckFn", "allowedDomains", "caCert", "clearCaCert", "idleTimeout", "extraArgs"];
function runXdotool(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("xdotool", args.map(String), { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (error) => reject(Object.assign(new Error(`xdotool failed (${error.message})`), { code: "VERIFICATION_FAILED" })));
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(`xdotool ${args[0]} failed (${err.trim() || code})`), { code: "VERIFICATION_FAILED" }));
    });
  });
}
function parseGeom(shell) {
  const g = {};
  for (const line of String(shell || "").split("\n")) {
    const m = /^(WINDOW|X|Y|WIDTH|HEIGHT|SCREEN)=(-?\d+)/.exec(line.trim());
    if (m) g[m[1]] = Number(m[2]);
  }
  return g;
}
async function zenWindowId() {
  const vis = await runXdotool(["search", "--onlyvisible", "--class", "zen"]);
  const ids = vis.trim().split(/\s+/).map(Number).filter(Boolean);
  if (!ids.length) throw Object.assign(new Error("No visible Zen window for OS pointer"), { code: "VERIFICATION_FAILED" });
  let active;
  try { active = Number((await runXdotool(["getactivewindow"])).trim()); } catch { active = 0; }
  if (ids.includes(active)) return active;
  let best = ids[0], bestArea = -1;
  for (const id of ids) {
    const g = parseGeom(await runXdotool(["getwindowgeometry", "--shell", String(id)]));
    const area = (g.WIDTH || 0) * (g.HEIGHT || 0);
    if (area > bestArea) { bestArea = area; best = id; }
  }
  await runXdotool(["windowactivate", "--sync", String(best)]);
  return best;
}
function activeTab(tabs) {
  const selected = tabs.filter(tab => tab.active && tab.windowLastFocused !== false);
  if (selected.length !== 1) throw Object.assign(new Error("Cannot identify one active tab in the current browser window. Switch to the intended tab first; multiple-window support requires the updated extension."), {code:"ACTIVE_TAB_REQUIRED"});
  return selected[0];
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
  signal.addEventListener("abort", abort, { once: true });
});

export function toolResult(data, error, images = []) {
  const response = error ? { success: false, error: error.message || String(error), data: { code: error.code || "BROWSER_ERROR" } } : { success: true, data };
  const stdout = JSON.stringify(response);
  const textKey = ["snapshot", "text", "html", "report", "value", "content", "title", "url", "path"].find((key) => typeof data?.[key] === "string");
  const text = error ? response.error : textKey ? data[textKey] : data && "result" in data ? JSON.stringify(data.result, null, 2) : JSON.stringify(response, null, 2);
  return {
    content: [{ type: "text", text }, ...images],
    structuredContent: { exitCode: error ? 1 : 0, stdout, stderr: "", response },
    isError: Boolean(error),
  };
}

export class AgentBrowserAdapter {
  constructor(browserApi, { screenshotDir = path.resolve("screenshots"), cursor = createCursorNotifier() } = {}) {
    this.api = browserApi;
    this.cursor = cursor;
    this.screenshotDir = screenshotDir;
    this.sessions = new Map();
    this.queues = new Map();
    this.barrier = Promise.resolve();
  }

  key(args) { return JSON.stringify([args.namespace || "default", args.session || "default"]); }
  session(args) {
    const key = this.key(args);
    if (!this.sessions.has(key)) this.sessions.set(key, {
      key, id: randomUUID(), name: args.session || "default", namespace: args.namespace || "default",
      isolated: (args.session || "default") !== "default" || (args.namespace || "default") !== "default",
      cookieStoreId: null, tabId: null, frameId: 0, tabs: new Map(), nextTab: 1, nextRef: 1, refs: new Map(), retiredTabRefs: new Set(), owned: new Set(),
    });
    return this.sessions.get(key);
  }

  async call(name, args, { signal: externalSignal } = {}) {
    const cmd = name.replace(/^zen__browser_/, "");
    const controller = new AbortController();
    const timeout = Math.min(args.timeoutMs ?? 120000, 2147483647);
    const deadline = Date.now() + timeout;
    const timer = setTimeout(() => controller.abort(Object.assign(new Error("Tool deadline exceeded"), { code: "TIMEOUT" })), timeout);
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
    const context = { signal, deadline };
    let work;
    try {
      for (const key of unsupportedCommon) if (args[key] !== undefined) throw new CapabilityError(`${key} is not supported by the attached Firefox backend; it has not been applied`);
      for (const key of ["session", "namespace"]) if (args[key] !== undefined && !args[key].trim()) throw new Error(`${key} must not be empty`);
      if (cmd === "open") for (const key of ["headed", "webgpu", "webmcp"]) if (args[key] !== undefined) throw new CapabilityError(`${key} is a browser-launch option and cannot be changed on your running Zen browser`);
      if (cmd === "wait_for_load" && args.state === "networkidle") throw new CapabilityError("networkidle is not supported without network instrumentation; use load or domcontentloaded");
      if (cmd === "tools_profiles") return toolResult({
        activeProfiles: ["core", "checkout", "zen"],
        profiles: [
          { name: "zen", enabled: true, tools: zenTools.map((tool) => asZenBrowserName(tool.name)), description: "CSP-independent verified media controls, read-only locating, reveal and relative input." },
          { name: "core", enabled: true, tools: coreTools.map((tool) => asZenBrowserName(tool.name)), description: "Core browser API on attached Firefox. DOM-derived snapshots and synthetic input; see docs/parity.md." },
          { name: "checkout", enabled: true, tools: extraTools.map((tool) => asZenBrowserName(tool.name)), description: "Frames, find/hover, dialogs, URL waits, element queries, new windows, tap/swipe, console." },
        ],
        tools: enabledTools.map((tool) => tool.name),
        upstream: { revision: upstream.revision, version: upstream.version },
      });
      if (cmd === "close" && args.all) {
        const previous = [this.barrier, ...this.queues.values()];
        work = Promise.all(previous).then(async () => {
          signal.throwIfAborted();
          for (const session of [...this.sessions.values()]) await this.closeSession(session, context);
          return toolResult({ closed: true, scope: "mcp-zen-owned tabs and containers only; personal browser remains open" });
        });
        this.barrier = work.catch(() => {});
      } else {
        const key = this.key(args);
        const barrier = this.barrier;
        work = Promise.all([this.queues.get(key), barrier]).then(async () => {
          signal.throwIfAborted();
          return this.followActive(cmd, args, this.session(args), context);
        });
        const tail = work.catch(() => {});
        this.queues.set(key, tail);
        // One visible browser is shared by all sessions; serialize tab changes too.
        this.barrier = tail;
        tail.finally(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
      }
      // Queue time counts toward timeout. Timed-out queued work checks signal before starting.
      return await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
    } catch (error) { return toolResult(null, error); }
    finally { clearTimeout(timer); }
  }

  changed(session, tab, context) {
    if (session.tabId !== null && session.tabId !== tab.id) {
      const previous = session.tabs.get(session.tabId);
      (context.warnings ||= []).push(`Detected active tab change from ${JSON.stringify(previous?.title || String(session.tabId))} (${previous?.url || "URL unavailable"}) to ${JSON.stringify(tab.title || String(tab.id))} (${tab.url || "URL unavailable"}). Subsequent commands will apply to the newly selected tab.`);
      context.tabChanged = true;
      for (const ref of session.refs.keys()) session.retiredTabRefs.add(ref);
      while(session.retiredTabRefs.size>10000)session.retiredTabRefs.delete(session.retiredTabRefs.values().next().value);
      session.refs.clear(); session.frameId = 0;
    }
    session.tabId = tab.id;
  }

  warn(result, context) {
    if (!context.warnings?.length) return result;
    const warnings = [...new Set(context.warnings)];
    result.content.unshift({type:"text",text:warnings.map(w=>`Warning: ${w}`).join("\n")});
    result.structuredContent.response.warnings = warnings;
    result.structuredContent.stdout = JSON.stringify(result.structuredContent.response);
    return result;
  }

  async followActive(cmd, args, session, context) {
    // A manual switch is steering. Follow it without replaying partially delivered input.
    for (let attempt=0; attempt<3; attempt++) {
      try { return this.warn(await this.execute(cmd,args,session,context),context); }
      catch(error) {
        const switched = error.code === "ACTIVE_TAB_CHANGED" && cmd !== "tab_close";
        const oldRef = error.code === "TARGET_TAB_CHANGED" || (error.code === "STALE_REF" && context.tabChanged);
        if (!switched && !oldRef) throw error;
        const id = await this.current(session,context);
        if (!context.possibleInput && !oldRef && !['tab_close','close'].includes(cmd) && attempt<2) continue;
        const snapshot = await this.page("snapshot",{interactive:true},session,context,id);
        (context.warnings ||= []).push(context.possibleInput
          ? "Input may already have occurred before the tab changed. Continuing with fresh targets; do not blindly replay the previous action."
          : "The old target belongs to the previous tab. Choose a fresh target below and continue here.");
        return this.warn(toolResult({contextChanged:true,previousAction:context.possibleInput?'possibly_partial':'not_sent',currentTab:this.publicTab(session,id),...snapshot}),context);
      }
    }
  }

  async request(cmd, args, context) {
    context.signal.throwIfAborted();
    if (Number.isInteger(args.tabId) && cmd !== "tab_switch") {
      const current = activeTab(await this.api.request("tab_list", {}, context));
      if (current.id !== args.tabId) throw Object.assign(new Error("Active tab changed or target is in the background. Switch tabs explicitly, then take a fresh snapshot."), {code:"ACTIVE_TAB_CHANGED"});
    }
    const reads = new Set(['interaction_prepare','tab_list','get_url','get_title','snapshot','read_page','get_text','get_attr','get_value','is_visible','is_enabled','is_checked','locate','media_state','media_list','frame_info','frame_switch','wait_for_url','wait_for_text','wait_for_selector','wait_for_load']);
    if (Number.isInteger(args.tabId) && !reads.has(cmd)) context.possibleInput = true;
    const result = await this.api.request(cmd, args, context);
    if (Number.isInteger(args.tabId) && cmd !== "tab_switch" && cmd !== "tab_close") {
      const after = activeTab(await this.api.request("tab_list", {}, context));
      if (after.id !== args.tabId) throw Object.assign(new Error("Active tab changed during the operation"), {code:"ACTIVE_TAB_CHANGED"});
    }
    return result;
  }

  async list(session, context) {
    if (session.isolated && !session.cookieStoreId) {
      const created = await this.request("session_create", { name: `${session.namespace}/${session.name}` }, context);
      session.cookieStoreId = created.cookieStoreId;
    }
    const all = await this.request("tab_list", {}, context);
    session.liveTabs = all;
    const tabs = all.filter((tab) => session.cookieStoreId ? tab.cookieStoreId === session.cookieStoreId : !tab.cookieStoreId || tab.cookieStoreId === "firefox-default");
    const live = new Set(tabs.map((tab) => tab.id));
    for (const [id] of session.tabs) if (!live.has(id)) session.tabs.delete(id);
    for (const tab of tabs) {
      let info = session.tabs.get(tab.id);
      if (!info) { info = { publicId: `t${session.nextTab++}` }; session.tabs.set(tab.id, info); }
      Object.assign(info, tab);
    }
    return tabs;
  }

  publicTab(session, id) {
    const tab = session.tabs.get(id);
    return { id: tab.publicId, targetId: `firefox:${id}`, label: tab.label || null, url: tab.url || "", title: tab.title || "", active: Boolean(tab.active), windowId: tab.windowId, current: Boolean(tab.active && tab.windowLastFocused !== false && session.liveTabs?.filter(t => t.active && t.windowLastFocused !== false).length === 1) };
  }

  async current(session, context) {
    await this.list(session, context);
    const tab = activeTab(session.liveTabs);
    if (!session.tabs.has(tab.id)) throw Object.assign(new Error("The active tab is outside this session's container. Use tab_switch to visibly select a tab in this session."), {code:"ACTIVE_TAB_REQUIRED"});
    this.changed(session,tab,context);
    return tab.id;
  }

  async newTab(args, session, context) {
    await this.list(session, context);
    if (args.label !== undefined) {
      if (!args.label.trim() || /^t\d+$/.test(args.label) || args.label.startsWith("firefox:")) throw new Error("Tab label is empty or reserved");
      if ([...session.tabs.values()].some((tab) => tab.label === args.label)) throw new Error(`Tab label already exists: ${args.label}`);
    }
    // Validate before creating a tab. Register ownership before navigation can fail.
    const url = args.url ? normalizeUrl(args.url) : "about:blank";
    const created = await this.request("tab_new", { cookieStoreId: session.cookieStoreId || undefined }, context);
    session.owned.add(created.id);
    session.tabId = created.id;
    session.frameId = 0;
    session.tabs.set(created.id, { ...created, publicId: `t${session.nextTab++}`, label: args.label });
    session.refs.clear();
    await this.request("tab_switch", {tabId:created.id}, context);
    await this.list(session, context);
    if (url !== "about:blank") {
      const result = await this.request("open", { tabId: created.id, url }, context);
      Object.assign(session.tabs.get(created.id), result);
    }
    return this.publicTab(session, created.id);
  }

  resolveTab(session, value) {
    const matches = [...session.tabs.entries()].filter(([id, tab]) => tab.publicId === value || tab.label === value || `firefox:${id}` === value);
    if (matches.length !== 1) throw new Error(`Unknown or ambiguous tab: ${value}`);
    return matches[0][0];
  }

  remember(session, tabId, data) {
    if (!data?.documentId || !data.refs) return;
    // Keep refs bounded and tied to the exact document, tab, and session.
    if (session.refs.size > 10000) session.refs.clear();
    const frameId = data.frameId ?? session.frameId ?? 0;
    for (const ref of Object.keys(data.refs)) session.refs.set(ref, { tabId, documentId: data.documentId, frameId });
    session.nextRef = Math.max(session.nextRef, data.nextRef || 1);
  }

  async page(cmd, args, session, context, tabId) {
    tabId ??= await this.current(session, context);
    let documentId;
    let frameId = session.frameId ?? 0;
    // Every ref-bearing field shares session/tab/document/frame validation.
    for (const target of [args.selector, args.frame, args.scope]) {
      if (typeof target !== "string" || !/^@?e\d+$/.test(target)) continue;
      const key=target.replace(/^@/, "");
      if(session.retiredTabRefs.has(key))throw Object.assign(new Error("Target belongs to a previous active tab"), {code:"TARGET_TAB_CHANGED"});
      const ref = session.refs.get(key);
      if (!ref || ref.tabId !== tabId || (documentId && (documentId !== ref.documentId || frameId !== ref.frameId))) {
        throw Object.assign(new Error(`Stale, unknown or cross-frame ref ${target}; take a snapshot in this session/tab`), { code: "STALE_REF" });
      }
      documentId = ref.documentId;
      frameId = ref.frameId ?? frameId;
    }
    const common={tabId,frameId,sessionId:session.id,documentId,nextRef:session.nextRef};
    const event=cursorEvent(cmd,args);let cursorToken;
    if(event && this.cursor.available()) {
      try {
        const prepared=await this.request("interaction_prepare",{...args,...common,operation:cmd},context);
        if(prepared.position && prepared.cursorToken) {
          cursorToken=prepared.cursorToken;
          await this.cursor.notify(event,prepared.position,context);
        }
      } catch(error) {
        // Old extensions can still operate without the optional animation capability.
        if(!/Command 'interaction_prepare' is disabled/.test(error.message))throw error;
      }
    }
    try {
      const data = await this.request(cmd, { ...args, ...common, ...(cursorToken?{cursorToken}:{}) }, context);
      this.remember(session, tabId, data);
      return { ...data, tabId, frameId: data.frameId ?? frameId };
    } finally {
      if(event==='before_type' && cursorToken)await this.cursor.notify('typing_end',undefined,{deadline:Date.now()+200});
    }
  }

  async hoverVideo(session, context, tabId, selector, wid, journal = []) {
    const aim = await this.page("pointer_aim", { selector }, session, context, tabId);
    const vis = aim.box.visual || aim.box.viewport;
    const dpr = aim.box.dpr || 1;
    const geom = parseGeom(await runXdotool(["getwindowgeometry", "--shell", String(wid)]));
    const hitX = ((aim.box.mozInnerScreenX || 0) * dpr - (geom.X || 0)) + (vis.x + vis.w / 2) * dpr;
    const hitY = ((aim.box.mozInnerScreenY || 0) * dpr - (geom.Y || 0)) + (vis.y + vis.h / 2) * dpr;
    await runXdotool(["mousemove", "--window", String(wid), "--sync", String(Math.round(hitX)), String(Math.round(hitY))]);
    journal.push({ hoverVideo: true, hitX, hitY, painted: aim.painted, geom, mozInner: [aim.box.mozInnerScreenX, aim.box.mozInnerScreenY] });
  }

  async servoClick(session, context, tabId, selector, wid, journal = []) {
    const aim = await this.page("pointer_aim", { selector }, session, context, tabId);
    if (!aim.painted) throw Object.assign(new Error(`Target ${selector} is not painted/hit-testable; refusing to click (would hit the video).`), { code: "CHROME_HIDDEN" });
    const vis = aim.box.visual || aim.box.viewport;
    const cx = vis.x + vis.w / 2;
    const cy = vis.y + vis.h / 2;
    const dpr = aim.box.dpr || 1;
    const geom = parseGeom(await runXdotool(["getwindowgeometry", "--shell", String(wid)]));
    const originX = (aim.box.mozInnerScreenX || 0) * dpr;
    const originY = (aim.box.mozInnerScreenY || 0) * dpr;
    let hitX = (originX - (geom.X || 0)) + cx * dpr;
    let hitY = (originY - (geom.Y || 0)) + cy * dpr;
    for (let i = 0; i < 5; i++) {
      await runXdotool(["mousemove", "--window", String(wid), "--sync", String(Math.round(hitX)), String(Math.round(hitY))]);
      await sleep(50, context.signal);
      const probe = await this.page("pointer_last", {}, session, context, tabId);
      const move = probe.move;
      journal.push({ i, hitX, hitY, cx, cy, dpr, geom, mozInner: [aim.box.mozInnerScreenX, aim.box.mozInnerScreenY], move, painted: aim.painted });
      if (!move) continue;
      const errX = cx - move.clientX;
      const errY = cy - move.clientY;
      if (Math.hypot(errX, errY) <= 3) {
        const hit = await this.page("pointer_hit", { selector, clientX: move.clientX, clientY: move.clientY }, session, context, tabId);
        journal.at(-1).hit = hit;
        if (!hit.ok) throw Object.assign(new Error(`Pointer is on <${hit.hit || "unknown" }>, not the Full screen control. Aborting so we do not pause the video.`), { code: "CHROME_HIDDEN" });
        await this.cursor.notify('before_click',{space:'screen-device-pixels',x:Math.round(hitX),y:Math.round(hitY)},context);
        const stillHit=await this.page("pointer_hit", {selector,clientX:move.clientX,clientY:move.clientY},session,context,tabId);
        if(!stillHit.ok)throw Object.assign(new Error("Target moved during cursor animation"),{code:"STALE_REF"});
        await runXdotool(["click", "1"]);
        return journal;
      }
      hitX += errX * dpr;
      hitY += errY * dpr;
    }
    throw Object.assign(new Error(`Closed-loop pointer never acquired the control. journal=${JSON.stringify(journal)}`), { code: "VERIFICATION_FAILED" });
  }

  async closeSession(session, context) {
    // Never claim ownership of a user's pre-existing tabs or close their browser.
    const tabs = await this.request("tab_list", {}, context);
    for (const id of [...session.owned]) {
      if (tabs.some((tab) => tab.id === id)) {
        await this.request("tab_switch", {tabId:id}, context);
        await this.request("tab_close", { tabId: id }, context);
      }
      session.owned.delete(id);
    }
    if (session.cookieStoreId) await this.request("session_remove", { cookieStoreId: session.cookieStoreId }, context);
    this.sessions.delete(session.key);
  }

  async execute(cmd, args, session, context) {
    if (cmd === "wait_ms") { await sleep(args.ms, context.signal); return toolResult({ waited: args.ms }); }
    if (cmd === "close") { await this.closeSession(session, context); return toolResult({ closed: true, scope: "mcp-zen-owned tabs and containers only; personal browser remains open" }); }
    if (cmd === "tab_new") return toolResult(await this.newTab(args, session, context));
    if (cmd === "tab_list") {
      await this.list(session, context);
      const selected = session.liveTabs.filter(t=>t.active && t.windowLastFocused !== false);
      if (selected.length===1 && session.tabs.has(selected[0].id)) this.changed(session,selected[0],context);
      return toolResult({ tabs: [...session.tabs.keys()].map((id) => this.publicTab(session, id)) });
    }
    if (cmd === "tab_switch" || cmd === "tab_close") {
      await this.list(session, context);
      const tabId = args.tab ? this.resolveTab(session, args.tab) : await this.current(session, context);
      await this.request(cmd, { tabId }, context);
      session.refs.clear();
      session.frameId = 0;
      if (cmd === "tab_switch") { session.tabId = tabId; await this.list(session, context); return toolResult(this.publicTab(session, tabId)); }
      session.tabs.delete(tabId);
      session.owned.delete(tabId);
      if (session.tabId === tabId) session.tabId = null;
      return toolResult({ closed: true });
    }
    if (cmd === "read") {
      const tabId = await this.current(session, context);
      if (args.url && !args.llms) {
        const target = normalizeUrl(args.url);
        const current = await this.request("get_url", { tabId }, context);
        if (!urlsMatch(current.url, target)) {
          session.refs.clear();
          session.frameId = 0;
          const navigated = await this.request("open", { tabId, url: target }, context);
          Object.assign(session.tabs.get(tabId), navigated);
        }
      }
      return toolResult(await readContent(args, { ...context, activePage: () => this.page("read_page", {}, session, context, tabId) }));
    }
    if (cmd === "window_new") {
      await this.list(session, context);
      const created = await this.request("window_new", { cookieStoreId: session.cookieStoreId || undefined }, context);
      session.owned.add(created.id);
      session.tabId = created.id;
      session.frameId = 0;
      session.tabs.set(created.id, { ...created, publicId: `t${session.nextTab++}` });
      session.refs.clear();
      await this.request("tab_switch", {tabId:created.id}, context);
      await this.list(session, context);
      return toolResult(this.publicTab(session, created.id));
    }
    if (cmd === "frame_main") {
      await this.current(session, context);
      session.frameId = 0;
      return toolResult({ frameId: 0 });
    }
    const tabId = await this.current(session, context);
    if (cmd === "frame_switch") {
      const data = await this.page("frame_switch", args, session, context, tabId);
      session.frameId = data.frameId;
      return toolResult(data);
    }
    if (cmd === "wait_for_url") {
      return toolResult(await this.request("wait_for_url", { tabId, url: args.url, waitTimeoutMs: args.waitTimeoutMs, deadline: context.deadline }, context));
    }
    if (["open", "back", "forward", "reload"].includes(cmd)) {
      const url = cmd === "open" ? normalizeUrl(args.url ?? "about:blank") : undefined;
      session.refs.clear();
      session.frameId = 0;
      const data = await this.request(cmd, { tabId, url }, context);
      Object.assign(session.tabs.get(tabId), data);
      return toolResult(data);
    }
    if (cmd === "screenshot") {
      if (args.selector && args.fullPage) throw new Error("selector and fullPage cannot be combined");
      const format = args.format || (/\.jpe?g$/i.test(args.path || "") ? "jpeg" : "png");
      if (args.quality !== undefined && format !== "jpeg") throw new Error("quality is only valid for JPEG screenshots");
      const data = await this.page(cmd, { ...args, format }, session, context, tabId);
      const match = /^data:(image\/(?:png|jpeg));base64,([\s\S]+)$/.exec(data.dataUrl || "");
      if (!match) throw new Error("Extension returned invalid screenshot data");
      const bytes = Buffer.from(match[2], "base64");
      const filename = args.path ? path.resolve(args.path) : path.join(path.resolve(args.screenshotDir || this.screenshotDir), `screenshot-${Date.now()}-${randomUUID().slice(0, 8)}.${format === "jpeg" ? "jpg" : "png"}`);
      if (!filename.toLowerCase().endsWith(format === "png" ? ".png" : ".jpg") && !(format === "jpeg" && filename.toLowerCase().endsWith(".jpeg"))) throw new Error("Screenshot file extension does not match format");
      context.signal.throwIfAborted();
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, bytes, { signal: context.signal });
      const images = args.includeImage === true && bytes.length <= 10 * 1024 * 1024 ? [{ type: "image", data: match[2], mimeType: match[1] }] : [];
      return toolResult({ path: filename, ...(data.refs ? { refs: data.refs } : {}) }, null, images);
    }
    const data = await this.page(cmd, args, session, context, tabId);
    if (cmd === "media_fullscreen" && data.servo) {
      await this.request("get_url", { tabId }, context);
      const wid = await zenWindowId();
      const journal = [];
      const resumeWanted = Boolean(data.servo.resume);
      const sel = data.servo.mediaSelector || args.selector;
      if (data.servo.action === "escape") {
        await runXdotool(["key", "--window", String(wid), "Escape"]);
        await sleep(400, context.signal);
      } else {
        if (data.servo.action === "reveal") {
          await this.hoverVideo(session, context, tabId, sel, wid, journal);
          await sleep(450, context.signal);
          Object.assign(data, await this.page("media_fullscreen", { ...args, phase: "target", resume: resumeWanted }, session, context, tabId));
        }
        if (data.servo?.action === "paused-reveal") {
          await sleep(400, context.signal);
          Object.assign(data, await this.page("media_fullscreen", { ...args, phase: "target", resume: true }, session, context, tabId));
        }
        if (data.servo?.action === "click") {
          await this.servoClick(session, context, tabId, data.servo.selector, wid, journal);
          await sleep(400, context.signal);
        } else if (data.servo?.action !== "escape") {
          throw Object.assign(new Error(`Fullscreen reveal did not produce a painted control. journal=${JSON.stringify(journal)} ${JSON.stringify(data.servo)}`), { code: data.servo ? "CHROME_HIDDEN" : "VERIFICATION_FAILED" });
        }
      }
      const check = await this.page("media_state", { selector: sel }, session, context, tabId);
      const item = check.media?.[0];
      if (Boolean(item?.fullscreen) !== Boolean(data.requested)) {
        throw Object.assign(new Error(`Fullscreen ${data.requested ? "enter" : "exit"} not verified after closed-loop pointer. Observed fullscreen=${item?.fullscreen}. journal=${JSON.stringify(journal)}`), { code: "VERIFICATION_FAILED" });
      }
      if (resumeWanted && item?.paused) {
        try { await this.page("media_play", { selector: sel }, session, context, tabId); }
        catch { /* play is best-effort after a trusted click */ }
      }
      return toolResult({ verified: true, method: data.servo.action === "escape" ? "escape" : "servo", requested: data.requested, fullscreen: item.fullscreen, after: item, journal });
    }
    if (cmd === "click" && data.newTabUrl) return toolResult(await this.newTab({ url: data.newTabUrl }, session, context));
    const { documentId, nextRef, tabId: _tabId, ...publicData } = data;
    return toolResult(publicData);
  }
}
