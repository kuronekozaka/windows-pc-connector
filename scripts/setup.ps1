param(
  [switch]$SkipNpmInstall
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js 20 or later is required."
}

$NodeMajor = [int]((node -p "process.versions.node.split('.')[0]").Trim())
if ($NodeMajor -lt 20) {
  throw "Node.js 20 or later is required. Current major version: $NodeMajor"
}

$RuntimeDir = Join-Path $Root "runtime"
$ConfigPath = Join-Path $RuntimeDir "config.json"
$ExtensionConfigPath = Join-Path $Root "edge-extension\local-config.js"
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
$token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')

$config = [ordered]@{
  protocolVersion = 1
  wsHost = "127.0.0.1"
  wsPort = 3211
  mcpHost = "127.0.0.1"
  mcpPort = 3210
  requestTimeoutMs = 10000
  authToken = $token
}
$config | ConvertTo-Json | Set-Content -Encoding UTF8 $ConfigPath

@"
globalThis.EDGE_CONNECTOR_CONFIG = {
  protocolVersion: 1,
  wsUrl: "ws://127.0.0.1:3211",
  token: "$token"
};
"@ | Set-Content -Encoding UTF8 $ExtensionConfigPath

Write-Host "Generated runtime/config.json and edge-extension/local-config.js"

if (-not $SkipNpmInstall) {
  Write-Host "Installing npm dependencies..."
  npm install
}

Write-Host ""
Write-Host "Setup complete."
Write-Host "1. Edge -> edge://extensions -> Developer mode ON -> Load unpacked"
Write-Host "2. Select: $Root\edge-extension"
Write-Host "3. Run: npm run dev:http"
Write-Host "4. Open the extension popup and confirm Connected / Authenticated"
