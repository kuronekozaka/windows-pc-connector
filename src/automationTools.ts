import { stat } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { EdgeBridge } from "./edgeBridge.js";
import type { EdgeAutomationRequestType } from "./types.js";
import { toolFailure } from "./toolFailure.js";

const tabId = z.number().int().positive();
const backendNodeId = z.number().int().positive().describe("Use an ID from a recent inspect_tab result, never guess.");
const sessionId = z.string().optional().describe("Child frame session ID from inspect_tab, when the element belongs to that session.");
const modifiers = z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional();
const webUrl = z.url().refine(value => /^https?:\/\//i.test(value), "Only HTTP/HTTPS URLs are allowed.");
const pointFields = { backendNodeId: backendNodeId.optional(), sessionId, x: z.number().nonnegative().optional(), y: z.number().nonnegative().optional() };
function validPoint(value: { backendNodeId?: number; sessionId?: string; x?: number; y?: number }) {
  return value.backendNodeId !== undefined ? value.x === undefined && value.y === undefined : value.x !== undefined && value.y !== undefined && value.sessionId === undefined;
}
const pointSchema = z.object(pointFields).refine(validPoint, "Specify a backendNodeId (and optional sessionId), or both x and y in top-level viewport CSS pixels.");

export function registerAutomationTools(server: McpServer, bridge: EdgeBridge) {
  // 対象が既知の短い操作列を一往復で処理する。任意スクリプトやOS入力は追加しない。
  const batchAction = z.discriminatedUnion("type", [
    z.object({ type: z.literal("type_text"), backendNodeId, sessionId, text: z.string().max(100000), replace: z.boolean().default(false) }),
    z.object({ type: z.literal("select_option"), backendNodeId, sessionId, values: z.array(z.string()).min(1).max(100) }),
    z.object({ type: z.literal("click_tab"), ...pointFields, button: z.enum(["left", "right", "middle"]).default("left"), clickCount: z.number().int().min(1).max(2).default(1), modifiers }).refine(validPoint),
    z.object({ type: z.literal("press_key"), key: z.string().min(1).max(20), modifiers }),
    z.object({ type: z.literal("hover_tab"), ...pointFields }).refine(validPoint),
    z.object({ type: z.literal("scroll_tab"), ...pointFields, deltaX: z.number().min(-10000).max(10000).default(0), deltaY: z.number().min(-10000).max(10000) })
      .refine(args => validPoint(args) || (args.backendNodeId === undefined && args.x === undefined && args.y === undefined && args.sessionId === undefined)),
  ]);
  server.registerTool("run_tab_actions", {
    description: "Run up to 10 authorized Edge page actions sequentially, then return fresh accessibility state and a screenshot in one call. Use actions=[] for initial inspection; add readPage to include final visible text/links without a separate read_tab call. Reuse observed element IDs; batch only known targets whose later actions do not require a new decision. Stops on navigation, dialog, file chooser, error or time limit and reports completedActions. A failed action may have partially executed; inspect the returned state, never replay the batch. No OS mouse/keyboard input or window activation. Requires pc_acquire_desktop for coordination. Verify outcomes in the observation; dispatch is not proof of success.",
    inputSchema: z.object({
      tabId, controlToken: z.string(), actions: z.array(batchAction).max(10).default([]), screenshot: z.boolean().default(true), maxNodes: z.number().int().min(1).max(2000).default(300),
      readPage: z.object({
        scope: z.enum(["auto", "body"]).default("auto"), maxChars: z.number().int().min(1000).max(100000).default(12000),
        offset: z.number().int().nonnegative().default(0), includeLinks: z.boolean().default(false), linkOffset: z.number().int().nonnegative().default(0),
      }).optional().describe("Include visible page text, optionally links. Use scope=body for totals outside main content. Continue page.nextOffset and page.nextLinkOffset until null when complete results are needed."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async args => {
    try {
      const { screenshot, ...result } = await bridge.runTabActions(args);
      return {
        isError: Boolean(result.actionError || result.observationError),
        structuredContent: result,
        content: [
          { type: "text" as const, text: JSON.stringify(result) },
          ...(screenshot ? [{ type: "image" as const, data: screenshot.data, mimeType: screenshot.mimeType }] : []),
        ],
      };
    } catch (error) { return toolFailure(error); }
  });

  // 同じ転送形式の操作だけを共通化する。読み取りと書き込みの権限ヒントは明示する。
  function forward(name: EdgeAutomationRequestType, description: string, inputSchema: z.ZodType<Record<string, unknown>>, readOnly = false) {
    server.registerTool(name, {
      description: description + " Acquire pc_acquire_desktop first; pass controlToken throughout this UI sequence and release afterward. Another task may own the shared desktop.",
      inputSchema: inputSchema.and(z.object({ controlToken: z.string() })),
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
    }, async args => {
      try {
        const result = await bridge.request<Record<string, unknown>>(name, args);
        return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) { return toolFailure(error); }
    });
  }

  forward("inspect_tab", "Inspect an Edge page: accessibility roles/names/backendNodeIds, checked/selected/pressed states, native select options with selected/disabled flags, viewport, frames and pending dialogs. Does not return text input values. Use frameId or sessionId from this result for iframes and offset/nextOffset for more nodes. Verify variant and quantity selections after actions; use screenshot_tab for custom controls without accessible states. Attaches a visible debugger session.", z.object({
    tabId, sessionId, frameId: z.string().optional(), offset: z.number().int().nonnegative().default(0), maxNodes: z.number().int().min(1).max(2000).default(500),
  }), true);

  // 画像はcontentのimageとして返す。構造化メタデータだけを返して画像を失わないようにする。
  server.registerTool("screenshot_tab", {
    description: "Capture an HTTP/HTTPS Edge page. Default: current viewport as JPEG. fullPage=true: page from the top as PNG, optionally ending immediately before an observed top-frame endBeforeNodeId. Coordinates for actions remain viewport CSS pixels. Browser chrome and permission prompts are not captured.",
    inputSchema: z.object({ tabId, controlToken: z.string(), fullPage: z.boolean().default(false), endBeforeNodeId: backendNodeId.optional() })
      .refine(args => !args.endBeforeNodeId || args.fullPage, "endBeforeNodeId requires fullPage"),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, async args => {
    try {
      const result = await bridge.request<{ data: string; mimeType: string; viewport: { width: number; height: number; pageX: number; pageY: number }; capture?: { width: number; height: number } }>("screenshot_tab", args);
      return { content: [
        { type: "text" as const, text: JSON.stringify({ tabId: args.tabId, viewport: result.viewport, capture: result.capture, coordinateUnit: "CSS pixels" }) },
        { type: "image" as const, data: result.data, mimeType: result.mimeType },
      ] };
    } catch (error) { return toolFailure(error); }
  });

  // AI専用Edgeでは作業タブを選択する。tabs.createはWindowsの前面ウィンドウを変更しない。
  forward("open_tab", "Open a new HTTP/HTTPS tab in the AI-dedicated Edge, selected by default (active=true). Page tools automatically restore a minimized Edge window for rendering and clear its taskbar attention without requesting foreground focus. Use active=false when preserving Edge's selected tab is important. Page tools use no OS mouse input. Verify loading with run_tab_actions(actions=[]) or inspect_tab and screenshot_tab.", z.object({ url: webUrl, active: z.boolean().default(true) }));
  forward("activate_tab", "Select an existing Edge tab and focus its window.", z.object({ tabId }));
  forward("close_tab", "Close exactly the specified Edge tab. Clean up finished tabs created by this task, especially easily reopened search, reference and read-only email pages. Preserve pending decisions, filled forms, drafts, unsaved edits, running operations, hard-to-recreate state and needed handoff pages. Inspect if uncertain; do not close pre-existing user tabs or other tasks' tabs without explicit scope.", z.object({ tabId }));
  forward("navigate_tab", "Navigate an Edge tab to a URL, go back/forward in its history, or reload. May leave unsaved content. Returns a navigation request acknowledgement; use inspect_tab to verify the loaded page.", z.object({
    tabId, action: z.enum(["goto", "back", "forward", "reload"]), url: webUrl.optional(),
  }).refine(args => args.action === "goto" ? args.url !== undefined : args.url === undefined, "url is required only for goto."));
  forward("click_tab", "Click a freshly observed element or viewport coordinates with trusted mouse input. Supports left/right/middle and double clicks. Can submit forms, purchase, send or delete: perform only actions the user authorized, and verify the outcome. Hidden or covered element targets fail instead of receiving a forced DOM click.", z.object({
    tabId, ...pointFields, button: z.enum(["left", "right", "middle"]).default("left"), clickCount: z.number().int().min(1).max(2).default(1), modifiers,
  }).refine(validPoint));
  forward("hover_tab", "Move the pointer over an observed element or viewport coordinates to reveal hover UI. Reinspect or capture the result.", z.object({ tabId, ...pointFields }).refine(validPoint));
  forward("scroll_tab", "Scroll using real mouse-wheel input. Positive deltaY scrolls down, negative scrolls up. Optional element or x/y targets a nested scroll region or iframe. Without a target, uses the viewport center. Use screenshot_tab or inspect_tab to check the result.", z.object({
    tabId, ...pointFields, deltaX: z.number().min(-10000).max(10000).default(0), deltaY: z.number().min(-10000).max(10000),
  }).refine(args => validPoint(args) || (args.backendNodeId === undefined && args.x === undefined && args.y === undefined && args.sessionId === undefined)));
  forward("drag_tab", "Drag between two observed points/elements, including HTML drag/drop and pointer-based controls. Both endpoints must be simultaneously visible; use screenshot coordinates when auto-scrolling an element would move the other endpoint.", z.object({ tabId, from: pointSchema, to: pointSchema }));
  forward("type_text", "Insert Unicode text with real browser input into an observed field, or the currently focused editable field. replace=true selects and replaces its contents. Input may trigger autosave or transmission; enter only user-authorized data. Does not press Enter or submit by itself.", z.object({
    tabId, backendNodeId: backendNodeId.optional(), sessionId, text: z.string().max(100000), replace: z.boolean().default(false),
  }));
  forward("press_key", "Press a key in the page (not browser or OS chrome). Supports Latin letters/digits, Enter, Tab, Escape, arrows, Home/End, PageUp/PageDown, Backspace/Delete, Space, F1-F12 and modifiers. Enter can submit a form; use only within user authorization.", z.object({ tabId, key: z.string().min(1).max(20), modifiers }));
  forward("select_option", "Choose values in an observed native HTML select element and dispatch input/change. inspect_tab lists option labels; use an option value only when observed. For custom menus use click_tab and press_key.", z.object({ tabId, backendNodeId, sessionId, values: z.array(z.string()).min(1).max(100) }));

  server.registerTool("upload_file", {
    description: "Select existing files from this Windows PC in an observed HTML file input or an intercepted file chooser. This can immediately upload to the website on change: require user authorization for the specific files and destination. Supply absolute local paths. Does not bypass browser restrictions or read file contents into the model.",
    inputSchema: z.object({ tabId, controlToken: z.string(), backendNodeId: backendNodeId.optional(), sessionId, files: z.array(z.string().min(1)).min(1).max(20) }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async args => {
    try {
      // 存在しないパスやフォルダーを成功扱いにせず、選択前に実ファイルを確認する。
      for (const file of args.files) {
        if (!path.isAbsolute(file)) throw new Error("Upload paths must be absolute paths on this Windows PC.");
        if (!(await stat(file)).isFile()) throw new Error(`Upload target is not a regular file: ${file}`);
      }
      const result = await bridge.request<Record<string, unknown>>("upload_file", args);
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) { return toolFailure(error); }
  });
  forward("download_file", "Download an HTTP/HTTPS URL using Edge into its normal Downloads location. filename is optional and relative to Downloads; existing files are kept with a unique new name. Returns downloadId; use list_downloads to verify completion. Does not open executable files or accept dangerous-download warnings.", z.object({
    url: webUrl, filename: z.string().min(1).optional(),
  }));
  forward("list_downloads", "Check an Edge download by downloadId, or list recent downloads with state, local filename, danger status and errors.", z.object({ downloadId: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(100).default(20) }), true);
  forward("handle_dialog", "Accept or dismiss an observed page JavaScript alert/confirm/prompt/beforeunload dialog. accept=true may confirm a destructive or externally visible action; require that action to be authorized. Does not handle browser permission prompts or CAPTCHA.", z.object({ tabId, accept: z.boolean(), promptText: z.string().max(10000).optional() }));
  forward("set_tab_control", "Enable or release the debugger connection for one HTTP/HTTPS tab. If the user stopped debugging or a tool returned CONTROL_STOPPED, do not re-enable without a new user request to resume control.", z.object({ tabId, enabled: z.boolean() }));
}
