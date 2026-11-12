#!/usr/bin/env bun
// stdio MCP entry for pi: pi spawns this (like the other mcp-* services) and
// speaks MCP over stdin/stdout. The extension WebSocket bridge (EXTENSION_PORT)
// lives in this process; the Zen/Firefox add-on connects here, exactly as it
// does with server.js (HTTP mode). The two modes share one lock file so they
// can never double-bind the extension port.
import path from "node:path";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BrowserAPI } from "./browser-api.js";
import { AgentBrowserAdapter } from "./adapter.js";
import { createMcpServer } from "./mcp.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(dir, ".env")); } catch {}
const lockPath = process.env.MCP_ZEN_LOCK || `${process.env.XDG_RUNTIME_DIR || "/tmp"}/mcp-zen.lock`;
try {
  const pid = Number(readFileSync(lockPath, "utf8").trim());
  if (pid && pid !== process.pid) {
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = error.code !== "ESRCH"; }
    if (alive) { console.error(`mcp-zen: already running (pid ${pid}, lock: ${lockPath})`); process.exit(1); }
  }
} catch {}
writeFileSync(lockPath, `${process.pid}\n`);
process.on("exit", () => {
  try { if (Number(readFileSync(lockPath, "utf8").trim()) === process.pid) unlinkSync(lockPath); } catch {}
});

const browserApi = new BrowserAPI();
await browserApi.init();
const adapter = new AgentBrowserAdapter(browserApi, { screenshotDir: process.env.MCP_SCREENSHOT_DIR || path.join(dir, "screenshots") });
await createMcpServer(adapter).connect(new StdioServerTransport());
console.error("mcp-zen: stdio MCP server connected; waiting for extension on port " + (process.env.EXTENSION_PORT || 8765));

function shutdown() {
  browserApi.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
