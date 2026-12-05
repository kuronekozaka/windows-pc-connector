import { createServer } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { loadConfig } from "./config.js";
import { EdgeBridge } from "./edgeBridge.js";
import { createBrowserMcpServer } from "./mcp.js";

const config = loadConfig();
const bridge = new EdgeBridge(config);
const mcpHandler = createMcpHandler(() => createBrowserMcpServer(bridge), {
  responseMode: "json",
});
const nodeMcpHandler = toNodeHandler(mcpHandler);
const validateHost = localhostHostValidation();
const validateOrigin = localhostOriginValidation();

const httpServer = createServer((req, res) => {
  const host = req.headers.host || `${config.mcpHost}:${config.mcpPort}`;
  const url = new URL(req.url || "/", `http://${host}`);

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        edgeConnected: bridge.isConnected(),
        protocolVersion: config.protocolVersion,
      })
    );
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "NOT_FOUND" }));
    return;
  }

  if (!validateHost(req, res) || !validateOrigin(req, res)) return;
  void nodeMcpHandler(req, res);
});

httpServer.listen(config.mcpPort, config.mcpHost, () => {
  console.error(`[mcp] HTTP endpoint: http://${config.mcpHost}:${config.mcpPort}/mcp`);
  console.error(`[mcp] Health check: http://${config.mcpHost}:${config.mcpPort}/healthz`);
});

async function shutdown() {
  httpServer.close();
  await mcpHandler.close();
  await bridge.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
