import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, WebSocket } from "ws";
import type { ConnectorConfig } from "./config.js";
import { withDesktop } from "./coordination.js";
import {
  EDGE_PROTOCOL_VERSION,
  type EdgeRequestType,
  type EdgeWireRequest,
  type EdgeWireResponse,
  type ReadTabInput,
  type ReadTabResult,
} from "./types.js";

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
};

type ClientState = {
  socket: WebSocket;
  authenticated: boolean;
  origin?: string;
};

export class EdgeBridge {
  private readonly wss: WebSocketServer;
  private client: ClientState | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(private readonly config: ConnectorConfig) {
    this.wss = new WebSocketServer({
      host: config.wsHost,
      port: config.wsPort,
      // 画面キャプチャのJPEGを受け取れる上限。本文だけの旧上限では大画面が切断される。
      maxPayload: 8 * 1024 * 1024,
    });

    this.wss.on("connection", (socket, request) => {
      const origin = request.headers.origin;
      if (origin && !origin.startsWith("chrome-extension://")) {
        socket.close(1008, "Extension origin required");
        return;
      }

      const state: ClientState = { socket, authenticated: false, origin };
      const authTimer = setTimeout(() => {
        if (!state.authenticated) socket.close(1008, "Authentication timeout");
      }, 3000);

      socket.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;

          if (!state.authenticated) {
            if (
              msg.type !== "hello" ||
              msg.protocolVersion !== EDGE_PROTOCOL_VERSION ||
              typeof msg.token !== "string" ||
              !safeEqual(msg.token, this.config.authToken)
            ) {
              socket.close(1008, "Authentication failed");
              return;
            }

            clearTimeout(authTimer);
            state.authenticated = true;
            if (this.client && this.client.socket !== socket) {
              this.client.socket.close(1012, "Replaced by a new Edge extension connection");
            }
            this.client = state;
            socket.send(
              JSON.stringify({
                protocolVersion: EDGE_PROTOCOL_VERSION,
                type: "hello_ack",
                server: "edge-chatgpt-browser-connector",
              })
            );
            console.error(`[bridge] Edge extension connected${origin ? ` (${origin})` : ""}.`);
            return;
          }

          if (msg.type === "pong") return;
          if (msg.type !== "response" || typeof msg.requestId !== "string") return;
          this.handleResponse(msg as unknown as EdgeWireResponse);
        } catch (error) {
          console.error("[bridge] Invalid extension message:", error);
        }
      });

      socket.on("close", () => {
        clearTimeout(authTimer);
        if (this.client?.socket === socket) {
          this.client = null;
          this.rejectAllPending(
            new BridgeError("EDGE_DISCONNECTED", "The Edge extension disconnected while a request was in flight.")
          );
          console.error("[bridge] Edge extension disconnected.");
        }
      });

      socket.on("error", (error) => {
        console.error("[bridge] WebSocket error:", error.message);
      });
    });

    this.wss.on("listening", () => {
      console.error(`[bridge] WebSocket listening on ws://${config.wsHost}:${config.wsPort}`);
    });

    this.heartbeat = setInterval(() => {
      if (this.client?.authenticated && this.client.socket.readyState === WebSocket.OPEN) {
        this.client.socket.send(
          JSON.stringify({ protocolVersion: EDGE_PROTOCOL_VERSION, type: "ping", ts: Date.now() })
        );
      }
    }, 20_000);
    this.heartbeat.unref();
  }

  isConnected(): boolean {
    return Boolean(
      this.client?.authenticated && this.client.socket.readyState === WebSocket.OPEN
    );
  }

  async request<T>(type: EdgeRequestType, payload: Record<string, unknown> = {}): Promise<T> {
    // 純粋な一覧・本文読取以外はネイティブ画面と同じ利用権で保護する。
    if (["list_tabs", "get_active_tab", "read_tab", "read_bookmarks", "list_downloads"].includes(type)) return this.send<T>(type, payload);
    const { controlToken, ...request } = payload;
    return withDesktop(typeof controlToken === "string" ? controlToken : undefined, () => this.send<T>(type, request));
  }

  async runTabActions(payload: {
    controlToken: string; tabId: number; actions: Array<{ type: EdgeRequestType; [key: string]: unknown }>;
    screenshot: boolean; maxNodes: number; readPage?: Omit<ReadTabInput, "tabId">;
  }) {
    // 利用権を一連の操作と確認まで保持し、AIとの往復だけをまとめる。拡張の通常操作を再利用する。
    return withDesktop(payload.controlToken, async () => {
      const context = { tabId: payload.tabId, maxNodes: payload.maxNodes };
      type Observation = { url: string; nodes: Array<{ role: string; backendNodeId?: number }>; viewport?: { width: number; height: number }; dialog?: unknown; fileChooser?: unknown };
      let observation = await this.send<Observation>("inspect_tab", context);
      let completedActions = 0;
      let stopReason: string | null = observation.dialog ? "dialog" : observation.fileChooser ? "file_chooser" : null;
      let actionError: { index: number; code: string; message: string; outcomeUnknown: boolean } | undefined;
      let observationError: string | undefined;
      let observationIsCurrent = true;
      let screenshot: { data: string; mimeType: string; viewport: unknown } | undefined;
      let page: ReadTabResult | undefined;
      // 最小化や読込途中で描画領域が消えている場合、入力や画像取得のタイムアウトを待たない。
      const viewportUnavailable = observation.viewport && (observation.viewport.width <= 0 || observation.viewport.height <= 0);
      if (!stopReason && viewportUnavailable) {
        stopReason = "viewport_unavailable";
        observationError = "The page has no drawable viewport after preparing Edge. Wait for loading, then inspect again before sending input.";
      }
      const documentId = (value: Observation) => value.nodes.find(node => node.role === "RootWebArea")?.backendNodeId;
      const initialDocument = documentId(observation);
      const initialUrl = observation.url;
      const deadline = Date.now() + 20000;
      for (let index = 0; index < payload.actions.length && !stopReason; index++) {
        if (Date.now() >= deadline) { stopReason = "time_budget"; break; }
        const { type, ...action } = payload.actions[index]!;
        try {
          await this.send(type, { ...action, tabId: payload.tabId });
          completedActions++;
        } catch (error) {
          // 入力途中の失敗は未実行と断定できない。後続を止め、再送せずに実画面を返す。
          actionError = { index, code: error instanceof BridgeError ? error.code : "ACTION_FAILED", message: error instanceof Error ? error.message : String(error), outcomeUnknown: true };
          stopReason = "action_error";
        }
        try {
          observation = await this.send<Observation>("inspect_tab", context);
          if (!stopReason) stopReason = observation.dialog ? "dialog" : observation.fileChooser ? "file_chooser"
            : observation.url !== initialUrl || documentId(observation) !== initialDocument ? "navigation" : null;
        } catch (error) {
          observationIsCurrent = false;
          observationError = error instanceof Error ? error.message : String(error);
          stopReason ??= "observation_error";
        }
      }
      // 必要な場合だけ最終ページの本文も返し、AIが別の読取要求を出す往復を省く。
      if (payload.readPage && observationIsCurrent && !observation.dialog && !observation.fileChooser && !viewportUnavailable) {
        try {
          const read = await this.send<ReadTabResult>("read_tab", { ...payload.readPage, tabId: payload.tabId });
          if ((payload.readPage.scope === "body" && read.source !== "body") || (payload.readPage.includeLinks && !Array.isArray(read.links))) {
            throw new Error("The Edge extension must be reloaded to support this reading mode.");
          }
          if (read.url !== observation.url) throw new Error("The page navigated during observation. Inspect again before acting.");
          page = read;
        } catch (error) { observationError = error instanceof Error ? error.message : String(error); stopReason ??= "observation_error"; }
      }
      if (payload.screenshot && !observation.dialog && !viewportUnavailable) {
        try { screenshot = await this.send("screenshot_tab", context); }
        catch (error) { observationError = error instanceof Error ? error.message : String(error); stopReason ??= "observation_error"; }
      }
      return { tabId: payload.tabId, actionCount: payload.actions.length, completedActions, stopReason, actionError,
        observation: observationIsCurrent ? observation : null, observationError, screenshot, page };
    });
  }

  private async send<T>(type: EdgeRequestType, payload: Record<string, unknown>): Promise<T> {
    // 再接続中は未送信の要求だけ最大5秒待つ。送信後の切断やタイムアウトは再送しない。
    const reconnectDeadline = Date.now() + Math.min(5000, this.config.requestTimeoutMs);
    while (!this.isConnected() && Date.now() < reconnectDeadline) {
      await delay(Math.min(100, reconnectDeadline - Date.now()));
    }
    const socket = this.client?.socket;
    if (!this.client?.authenticated || !socket || socket.readyState !== WebSocket.OPEN) {
      throw new BridgeError(
        "EDGE_NOT_CONNECTED",
        "Edge extension is not connected. Start the server, load the unpacked Edge extension, and verify its popup says Connected."
      );
    }

    const requestId = crypto.randomUUID();
    const request: EdgeWireRequest = {
      protocolVersion: EDGE_PROTOCOL_VERSION,
      requestId,
      type,
      payload,
    };

    return new Promise<T>((resolve, reject) => {
      // Amazonの読込待ちは拡張内で最大18秒。通常操作の既存タイムアウトは維持する。
      const timeoutMs = type === "screenshot_tab" && payload.fullPage
        ? Math.max(30000, this.config.requestTimeoutMs)
        : type === "read_amazon_product" ? Math.max(25000, this.config.requestTimeoutMs) : this.config.requestTimeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new BridgeError(
            "EDGE_TIMEOUT",
            `Edge did not answer ${type} within ${timeoutMs} ms.`
          )
        );
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      socket.send(JSON.stringify(request), (error) => {
        if (!error) return;
        const pending = this.pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        pending.reject(new BridgeError("EDGE_SEND_FAILED", error.message));
      });
    });
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    this.rejectAllPending(new BridgeError("SERVER_SHUTDOWN", "Connector server is shutting down."));
    if (this.client?.socket.readyState === WebSocket.OPEN) {
      this.client.socket.close(1001, "Server shutdown");
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private handleResponse(response: EdgeWireResponse): void {
    if (response.protocolVersion !== EDGE_PROTOCOL_VERSION) {
      console.error(`[bridge] Ignoring response with protocolVersion=${response.protocolVersion}`);
      return;
    }

    const pending = this.pending.get(response.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.requestId);

    if (response.ok) {
      pending.resolve(response.result);
      return;
    }

    pending.reject(
      new BridgeError(
        response.error?.code || "EDGE_ERROR",
        response.error?.message || "Edge extension returned an unspecified error.",
        response.error?.details
      )
    );
  }

  private rejectAllPending(error: BridgeError): void {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(requestId);
    }
  }
}

function safeEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
