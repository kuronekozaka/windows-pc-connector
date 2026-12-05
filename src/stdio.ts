import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { EdgeBridge } from "./edgeBridge.js";
import { createBrowserMcpServer } from "./mcp.js";

const config = loadConfig();
const bridge = new EdgeBridge(config);

// Never write logs to stdout in stdio mode; stdout is reserved for MCP JSON-RPC.
console.error("[mcp] Starting stdio MCP server for Secure MCP Tunnel.");
serveStdio(() => createBrowserMcpServer(bridge));

async function shutdown() {
  await bridge.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
