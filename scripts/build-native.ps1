param([string]$OutputPath)
$ErrorActionPreference = 'Stop'
$connectorRoot = Split-Path $PSScriptRoot -Parent
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
if (-not $OutputPath) { $OutputPath = Join-Path $connectorRoot 'tools/edge-native.exe' }
New-Item -ItemType Directory -Force -Path (Split-Path $OutputPath -Parent) | Out-Null
# Windows標準の.NET FrameworkでEdge用ワーカーをビルドする。追加SDKは不要。
& "$framework\csc.exe" /nologo /target:exe /platform:x64 /optimize+ "/out:$OutputPath" "/r:$framework\System.Web.Extensions.dll" "/r:$framework\System.Drawing.dll" "/r:$framework\System.Windows.Forms.dll" "/r:$framework\WPF\UIAutomationClient.dll" "/r:$framework\WPF\UIAutomationTypes.dll" "/r:$framework\WPF\WindowsBase.dll" "$connectorRoot\native\EdgeNative.cs"
if ($LASTEXITCODE -ne 0) { throw "Edge native build failed: $LASTEXITCODE" }

