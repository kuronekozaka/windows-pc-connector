$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root
$env:EDGE_CONNECTOR_CONFIG = Join-Path $Root "runtime\config.json"
npm run dev:stdio
