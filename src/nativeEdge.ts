import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { toolFailure } from "./toolFailure.js";
import { withDesktop } from "./coordination.js";

type NativeReply = { ok: boolean; result: Record<string, unknown>; error: string };
// ワーカーはサーバー配下で1つだけ起動し、画面観測と入力を直列に保つ。
export class NativeEdge {
  constructor(private readonly desktop = false) {}
  private worker: ChildProcessWithoutNullStreams | null = null;
  private snapshotOwner: string | null = null;
  private observation: { windowId: string; maxNodes: number } | null = null;
  private pending: { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;

  request(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args.action === "list") return this.send(args);
    const { controlToken, observeAfter = true, ...request } = args;
    return withDesktop(typeof controlToken === "string" ? controlToken : undefined, async () => {
      // 利用権を渡した後の古い観測は、画面位置が一致していても再利用させない。
      if (args.action !== "inspect" && this.snapshotOwner !== controlToken) throw new Error("STALE_SNAPSHOT: Inspect again with the current desktop lease.");
      // エラーや入力後は古い観測を無効にし、成功した再観測だけを次の入力に使う。
      this.snapshotOwner = null;
      const result = await this.send(request);
      if (args.action === "inspect") {
        this.observation = { windowId: String(args.windowId), maxNodes: typeof args.maxNodes === "number" ? args.maxNodes : 300 };
        this.snapshotOwner = String(controlToken);
        return result;
      }
      if (!observeAfter || !this.observation) return result;
      // 同じ利用権を保持したまま再取得する。フォーカスは奪わず、入力は絶対に再送しない。
      try {
        const observed = await this.send({ action: "inspect", ...this.observation, activate: false });
        this.snapshotOwner = String(controlToken);
        const { verifyWith: _verifyWith, ...performed } = result;
        return { ...performed, ...observed };
      } catch (error) {
        return { ...result, observationError: error instanceof Error ? error.message : String(error),
          nextStep: "Input was dispatched once, but observation failed. Inspect the actual window before deciding what to do; do not repeat the input automatically." };
      }
    });
  }

  private send(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.desktop && existsSync(fileURLToPath(new URL("../runtime/pc-control.disabled", import.meta.url)))) return Promise.reject(new Error("PC_CONTROL_STOPPED"));
    if (this.pending) return Promise.reject(new Error("NATIVE_BUSY: Finish the current Edge window operation first."));
    if (!this.worker) {
      const worker = spawn(fileURLToPath(new URL("../tools/edge-native.exe", import.meta.url)), this.desktop ? ["--desktop"] : [], { windowsHide: true, stdio: "pipe" });
      this.worker = worker;
      const lines = createInterface({ input: worker.stdout });
      lines.on("line", line => {
        const pending = this.pending;
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending = null;
        try {
          const reply = JSON.parse(line) as NativeReply;
          if (reply.ok) pending.resolve(reply.result);
          else pending.reject(new Error(reply.error));
        } catch (error) { pending.reject(error instanceof Error ? error : new Error(String(error))); }
      });
      const failed = (error: Error) => {
        if (this.worker !== worker) return;
        this.worker = null;
        lines.close();
        if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(error); this.pending = null; }
      };
      worker.on("error", failed);
      worker.on("exit", code => failed(new Error(`NATIVE_EXIT: Edge worker exited (${code}). Inspect again before any action.`)));
      worker.stderr.on("data", data => process.stderr.write(data));
    }
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        this.worker = null;
        worker.kill();
        reject(new Error("NATIVE_TIMEOUT: Outcome is unknown. Inspect the actual window; never repeat an action automatically."));
      }, 20000);
      this.pending = { resolve, reject, timer };
      worker.stdin.write(`${JSON.stringify(args)}\n`, error => {
        if (error && this.pending) { clearTimeout(timer); this.pending = null; reject(error); }
      });
    });
  }
}

// HTTPモードは要求ごとにMcpServerを作るため、観測を保持するワーカーはプロセスで共有する。
const native = new NativeEdge();
const desktopNative = new NativeEdge(true);
export function registerNativeEdgeTools(server: McpServer, desktop = false) {
  // 既存Edgeツールの対象制限を保ち、PC全体用には別ワーカーと観測IDを使う。
  const worker = desktop ? desktopNative : native;
  server.registerTool(desktop ? "list_pc_windows" : "list_edge_windows", {
    description: desktop
      ? "List visible desktop application windows in the current Windows logon session, including process names and native windowId handles. Use inspect_pc_window next. Does not launch or focus apps. Window IDs differ from browser tab IDs."
      : "List visible Microsoft Edge desktop windows, including native browser UI. These windowId strings are Windows handles, NOT list_tabs windowIds. Use the returned ID with inspect_edge_window. Does not launch or focus Edge.",
    inputSchema: z.object({}), annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => {
    try {
      const result = await worker.request({ action: "list" });
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) { return toolFailure(error); }
  });
  server.registerTool(desktop ? "inspect_pc_window" : "inspect_edge_window", {
    description: desktop
      ? "Inspect a visible Windows application window: returns screenshot and UI Automation names/roles/bounds, plus a single-use snapshotId valid for 120 seconds. Coordinates are physical pixels relative to the screenshot. activate=true brings it forward; avoid simultaneous user input. Visible sensitive content may appear in the image; password values are not enumerated. Does not bypass UAC, secure desktop or Windows permission boundaries. Verify the target application/title before acting."
      : "Observe Edge's whole visible desktop window: favorites, history, settings, browser menus, toolbar and page. Returns screenshot plus UI Automation names/roles/bounds and a single-use snapshotId valid for 120 seconds. Coordinates are physical screenshot pixels, NOT page CSS pixels. activate=true brings this Edge window forward; the user must not operate it concurrently. Password values are not enumerated; visible screen content is captured. Prefer page tools for web page content and read_bookmarks for favorites data. This does not bypass authentication, OS secure desktop, or permission barriers.",
    inputSchema: z.object({ controlToken: z.string().describe("Token from pc_acquire_desktop; shared with browser actions."), windowId: z.string().regex(/^\d+$/), activate: z.boolean().default(true), maxNodes: z.number().int().min(0).max(1000).default(300).describe("Use 0 for a fast screenshot without UI Automation node enumeration. Reused for observation after actions."),
      refreshTree: z.boolean().default(false).describe("Force rediscovery of UI elements when the screenshot shows controls absent from the node list. Normally element handles are reused for up to 10 seconds, invalidated by structure/geometry events; properties and screenshots are always fresh.") }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async args => {
    try {
      const result = await worker.request({ ...args, action: "inspect" });
      const { image, mimeType, ...observation } = result;
      if (typeof image !== "string" || typeof mimeType !== "string") throw new Error("NATIVE_IMAGE_MISSING");
      return { content: [
        { type: "text" as const, text: JSON.stringify(observation) },
        { type: "image" as const, data: image, mimeType },
      ] };
    } catch (error) { return toolFailure(error); }
  });
  const common = { snapshotId: z.string().min(1), controlToken: z.string().min(1),
    observeAfter: z.boolean().default(true).describe("Return the immediate post-input screenshot and a fresh snapshotId in this call. Verify the returned image; if the UI is still changing, inspect again. observationError means input was dispatched: never retry blindly. false returns input status only.") };
  const point = { x: z.number().int().nonnegative(), y: z.number().int().nonnegative() };
  server.registerTool(desktop ? "act_on_pc_window" : "act_on_edge_window", {
    description: desktop
      ? "Perform ONE input action on the freshly inspected Windows app and return its immediate screenshot and fresh snapshotId by default. Verify that image; inspect_pc_window again if observationError is present or the UI is still changing. Click, hover, scroll, drag, Unicode typing or keyboard shortcut; Control/Shift/Alt/Win modifiers are separate. Only use coordinates from the current screenshot. Snapshot is consumed and input is rejected if focus, target process or geometry changed. Positive deltaY scrolls down, 120 units per notch. This can modify files/settings or send data: stay within user authorization and verify outcomes. Do not retry uncertain actions automatically. Does not enter password fields or bypass secure desktop/UAC. Prefer file/PowerShell tools when they can perform the requested task directly."
      : "Perform ONE native input action on the freshly inspected Edge window and return its immediate screenshot and fresh snapshotId by default. Verify that image; inspect_edge_window again if observationError is present or the UI is still changing. Supports browser chrome, favorites/history/settings and context menus, as well as pages. Use coordinates only from the latest screenshot or its observed bounds. Snapshot IDs are single-use; input fails if focus/window changed or another app covers the point. type inserts literal Unicode into the observed focused non-password editable field; use key Control+A separately to replace. key modifiers are separate. Positive deltaY scrolls down (wheel units, 120 per notch). Do not perform actions outside the user's authorization, accept security/privacy permission prompts, bypass warnings/CAPTCHA, enter passwords, or automate authentication. Ask the user for such steps. Inputs may submit/send/delete/change settings, so verify the outcome and do not automatically retry errors. This is not an unrestricted desktop or shell tool.",
    inputSchema: z.discriminatedUnion("action", [
      z.object({ ...common, action: z.literal("click"), ...point, button: z.enum(["left", "right", "middle"]).default("left"), clickCount: z.number().int().min(1).max(2).default(1) }).strict(),
      z.object({ ...common, action: z.literal("hover"), ...point }).strict(),
      z.object({ ...common, action: z.literal("scroll"), ...point, deltaX: z.number().int().min(-5000).max(5000).default(0), deltaY: z.number().int().min(-5000).max(5000) }).strict(),
      z.object({ ...common, action: z.literal("drag"), ...point, toX: z.number().int().nonnegative(), toY: z.number().int().nonnegative() }).strict(),
      z.object({ ...common, action: z.literal("type"), text: z.string().min(1).max(10000) }).strict(),
      z.object({ ...common, action: z.literal("key"), key: z.string().regex(/^(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2]))$/), modifiers: z.array(z.enum(desktop ? ["Control", "Shift", "Alt", "Win"] : ["Control", "Shift", "Alt"])).max(4).default([]) }).strict(),
    ]),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async args => {
    try {
      const result = await worker.request(args);
      const { image, mimeType, ...observation } = result;
      // 画像はMCPの画像ブロックだけに載せ、JSONへのbase64重複掲載を避ける。
      return { structuredContent: observation, content: [
        { type: "text" as const, text: JSON.stringify(observation) },
        ...(typeof image === "string" && typeof mimeType === "string" ? [{ type: "image" as const, data: image, mimeType }] : []),
      ] };
    } catch (error) { return toolFailure(error); }
  });
}
