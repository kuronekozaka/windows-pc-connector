# Windows PC Connector

An independent Model Context Protocol (MCP) connector for controlling one's own Windows computer and Microsoft Edge from an authorized AI client.

## Features

- Read browser tabs and page content; interact with pages, bookmarks and browser windows.
- Read and manage files and run PowerShell jobs within the Windows user's existing permissions.
- Inspect desktop application windows and perform authorized UI actions using a native Windows helper.
- Coordinate concurrent jobs using resource locks and desktop leases.
- Keep the Edge extension's WebSocket bridge authenticated and bound to loopback.

## Local development

Requirements: Windows, Microsoft Edge, Node.js 20+, PowerShell 7 and the Windows .NET Framework compiler.

1. Run `pwsh -NoProfile -File scripts/setup.ps1` to generate local credentials and install dependencies. Do not share the generated configuration.
2. Open Edge's extensions page, enable Developer mode, and load the `edge-extension` directory as an unpacked extension.
3. Run `npm run build` and then `npm run start:http` (or use `npm run start:stdio` for a local stdio client).
4. The default local HTTP MCP endpoint is `http://127.0.0.1:3210/mcp`. Run `npm run verify` for a static check.

## Security and scope

This is a developer preview for a trusted, owner-authorized Windows environment. File and PowerShell tools are powerful and are not sandboxed. The local HTTP MCP endpoint is not a public authentication boundary. Do not expose it directly to the internet. Use an authenticated transport if integrating a remote client, and authorize individual actions. The extension has broad browser permissions; only install it on a machine you control.

This public source snapshot excludes deployment credentials, live configuration, logs, packaged binaries, personal tunnel settings, and private deployment/gateway tooling. Remote deployment is not configured by this repository. No claim of a comprehensive security audit or compatibility with every MCP client is made.

## Future work

Improve client interoperability, permission controls and test coverage, including evaluation with Grok-based developer workflows.
