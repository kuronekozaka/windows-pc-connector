import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const required = [
  "package.json",
  "src/mcp.ts",
  "src/edgeBridge.ts",
  "src/automationTools.ts",
  "src/http.ts",
  "src/stdio.ts",
  "edge-extension/manifest.json",
  "edge-extension/background.js",
  "edge-extension/automation.js",
  "scripts/setup.ps1"
];

for (const file of required) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) fail(`Missing required file: ${file}`);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "edge-extension/manifest.json"), "utf8"));
if (manifest.manifest_version !== 3) fail("Extension must use Manifest V3.");
for (const permission of ["tabs", "scripting", "storage", "debugger", "downloads"]) {
  if (!manifest.permissions?.includes(permission)) fail(`Missing permission: ${permission}`);
}
for (const host of ["http://*/*", "https://*/*"]) {
  if (!manifest.host_permissions?.includes(host)) fail(`Missing host permission: ${host}`);
}

const mcp = fs.readFileSync(path.join(root, "src/mcp.ts"), "utf8");
for (const tool of ["list_tabs", "get_active_tab", "read_tab"]) {
  if (!mcp.includes(`\"${tool}\"`)) fail(`MCP tool not registered: ${tool}`);
}

const bridge = fs.readFileSync(path.join(root, "src/edgeBridge.ts"), "utf8");
for (const marker of ["protocolVersion", "requestId", "EDGE_TIMEOUT", "timingSafeEqual"]) {
  if (!bridge.includes(marker)) fail(`Bridge invariant missing: ${marker}`);
}

const extension = fs.readFileSync(path.join(root, "edge-extension/background.js"), "utf8");
for (const forbidden of ["chrome.cookies", ".value", "executeScript({ code:"]) {
  if (extension.includes(forbidden)) fail(`Forbidden first-version behavior found: ${forbidden}`);
}

console.log("Static verification passed.");
console.log("- Manifest V3 and required read/control permissions are present.");
console.log("- list_tabs, get_active_tab, read_tab are registered.");
console.log("- Protocol version, request IDs, timeout handling, and token comparison are present.");
console.log("- The read_tab extractor has no Cookie API or form-value extraction.");

function fail(message) {
  console.error(`VERIFY FAILED: ${message}`);
  process.exit(1);
}
