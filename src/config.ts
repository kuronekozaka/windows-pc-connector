import fs from "node:fs";
import path from "node:path";
import { EDGE_PROTOCOL_VERSION } from "./types.js";

export interface ConnectorConfig {
  protocolVersion: number;
  wsHost: string;
  wsPort: number;
  mcpHost: string;
  mcpPort: number;
  requestTimeoutMs: number;
  authToken: string;
}

export function getConfigPath(): string {
  return process.env.EDGE_CONNECTOR_CONFIG || path.resolve(process.cwd(), "runtime", "config.json");
}

export function loadConfig(): ConnectorConfig {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Config not found: ${configPath}. Run scripts/setup.ps1 from PowerShell first.`
    );
  }

  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<ConnectorConfig>;
  const config: ConnectorConfig = {
    protocolVersion: Number(raw.protocolVersion ?? EDGE_PROTOCOL_VERSION),
    wsHost: String(raw.wsHost ?? "127.0.0.1"),
    wsPort: Number(raw.wsPort ?? 3211),
    mcpHost: String(raw.mcpHost ?? "127.0.0.1"),
    mcpPort: Number(raw.mcpPort ?? 3210),
    requestTimeoutMs: Number(raw.requestTimeoutMs ?? 10000),
    authToken: String(raw.authToken ?? ""),
  };

  if (config.protocolVersion !== EDGE_PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported protocolVersion ${config.protocolVersion}; expected ${EDGE_PROTOCOL_VERSION}.`
    );
  }
  if (!config.authToken || config.authToken.length < 24) {
    throw new Error("authToken is missing or too short. Re-run scripts/setup.ps1.");
  }
  if (config.wsHost !== "127.0.0.1" && config.wsHost !== "localhost") {
    throw new Error("wsHost must remain loopback-only for this MVP.");
  }
  if (config.mcpHost !== "127.0.0.1" && config.mcpHost !== "localhost") {
    throw new Error("mcpHost must remain loopback-only for this MVP.");
  }
  if (!Number.isInteger(config.wsPort) || !Number.isInteger(config.mcpPort)) {
    throw new Error("wsPort and mcpPort must be integers.");
  }
  return config;
}
