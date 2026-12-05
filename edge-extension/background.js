import "./local-config.js";
import { initializeAutomation, runAutomation } from "./automation.js";
import { runBookmarks } from "./bookmarks.js";
import { amazonUrl, readAmazonInTab, readAmazonProduct } from "./amazon.js";

// デバッガの接続状態と、ページから開かれるダイアログを監視する。
initializeAutomation();

const CONFIG = globalThis.EDGE_CONNECTOR_CONFIG;
const STATE = {
  connected: false,
  authenticated: false,
  lastError: null,
  reconnectAttempt: 0,
  socket: null
};

if (!CONFIG || !CONFIG.wsUrl || !CONFIG.token) {
  STATE.lastError = "Missing local-config.js. Run scripts/setup.ps1.";
  console.error(STATE.lastError);
} else {
  connect();
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "get_status") {
    sendResponse({
      connected: STATE.connected,
      authenticated: STATE.authenticated,
      lastError: STATE.lastError,
      wsUrl: CONFIG?.wsUrl || null,
      protocolVersion: CONFIG?.protocolVersion || null
    });
  }
});

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

function connect() {
  if (!CONFIG?.wsUrl || !CONFIG?.token) return;
  if (STATE.socket && (STATE.socket.readyState === WebSocket.OPEN || STATE.socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  STATE.connected = false;
  STATE.authenticated = false;
  STATE.lastError = null;

  const socket = new WebSocket(CONFIG.wsUrl);
  STATE.socket = socket;

  socket.onopen = () => {
    STATE.connected = true;
    STATE.reconnectAttempt = 0;
    socket.send(JSON.stringify({
      protocolVersion: CONFIG.protocolVersion,
      type: "hello",
      token: CONFIG.token,
      client: "edge-extension"
    }));
  };

  socket.onmessage = async (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "hello_ack") {
      STATE.authenticated = true;
      STATE.lastError = null;
      return;
    }

    if (message.type === "ping") {
      socket.send(JSON.stringify({
        protocolVersion: CONFIG.protocolVersion,
        type: "pong",
        ts: Date.now()
      }));
      return;
    }

    if (!STATE.authenticated || !message.requestId || !message.type) return;
    await handleRequest(socket, message);
  };

  socket.onerror = () => {
    STATE.lastError = "WebSocket connection error.";
  };

  socket.onclose = (event) => {
    STATE.connected = false;
    STATE.authenticated = false;
    STATE.socket = null;
    if (event.code !== 1001) {
      STATE.lastError = `Disconnected (${event.code}${event.reason ? `: ${event.reason}` : ""})`;
    }
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  const attempt = Math.min(STATE.reconnectAttempt++, 6);
  const delay = Math.min(1000 * (2 ** attempt), 30000);
  setTimeout(connect, delay);
}

async function handleRequest(socket, request) {
  const response = {
    protocolVersion: CONFIG.protocolVersion,
    requestId: request.requestId,
    type: "response",
    ok: false
  };

  try {
    if (request.protocolVersion !== CONFIG.protocolVersion) {
      throw connectorError(
        "PROTOCOL_MISMATCH",
        `Expected protocolVersion ${CONFIG.protocolVersion}, got ${request.protocolVersion}`
      );
    }

    switch (request.type) {
      case "read_bookmarks":
      case "manage_bookmark":
        response.result = await runBookmarks(request.type, request.payload);
        break;
      case "list_tabs":
        response.result = await listTabs();
        break;
      case "get_active_tab":
        response.result = await getActiveTab();
        break;
      case "read_tab":
        response.result = await readTab(request.payload || {});
        break;
      case "read_amazon_product":
        response.result = await readAmazonProduct(request.payload || {});
        break;
      default:
        response.result = await runAutomation(request.type, request.payload || {});
    }
    response.ok = true;
  } catch (error) {
    response.error = normalizeError(error);
  }

  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(response));
  }
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => typeof tab.id === "number" && typeof tab.windowId === "number")
    .map((tab) => ({
      tabId: tab.id,
      windowId: tab.windowId,
      title: tab.title || "",
      url: tab.url || "",
      active: Boolean(tab.active)
    }));
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== "number") {
    throw connectorError("NO_ACTIVE_TAB", "No active Edge tab was found.");
  }
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: tab.url || ""
  };
}

async function readTab(payload) {
  const tabId = Number(payload.tabId);
  const offset = clampInteger(payload.offset ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const maxChars = clampInteger(payload.maxChars ?? 50000, 1000, 100000);

  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw connectorError("INVALID_TAB_ID", "tabId must be a positive integer.");
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw connectorError("TAB_NOT_FOUND", `Tab ${tabId} no longer exists.`);
  }

  const url = tab.url || "";
  if (!/^https?:\/\//i.test(url)) {
    throw connectorError(
      "UNSUPPORTED_URL",
      `Tab ${tabId} uses an unsupported URL scheme. Only http:// and https:// pages can be read by this MVP.`,
      { url }
    );
  }

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: extractVisiblePageText,
      args: [offset, maxChars, { scope: payload.scope, includeLinks: payload.includeLinks === true, linkOffset: clampInteger(payload.linkOffset ?? 0, 0, Number.MAX_SAFE_INTEGER) }]
    });

    const result = injection?.[0]?.result;
    if (!result) {
      throw connectorError("EMPTY_RESULT", `No text result was returned for tab ${tabId}.`);
    }

    // 既存のread_tabからも商品情報を返し、旧ツール一覧のチャットでも説明を読めるようにする。
    let product;
    let isAmazonProduct = false;
    try { amazonUrl(url, false); isAmazonProduct = true; } catch { /* 通常ページには追加抽出を行わない。 */ }
    if (isAmazonProduct) product = await readAmazonInTab(tabId);

    return {
      tabId,
      windowId: tab.windowId,
      title: tab.title || result.title || "",
      url,
      ...result,
      ...(product ? { product } : {})
    };
  } catch (error) {
    if (error?.code) throw error;
    throw connectorError(
      "PAGE_READ_FAILED",
      error?.message || `Failed to read tab ${tabId}.`,
      { url }
    );
  }
}

function extractVisiblePageText(offset, maxChars, options = {}) {
  function clean(text) {
    return String(text || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function visibleText(element) {
    if (!element) return "";
    return clean(element.innerText || "");
  }

  const candidates = [];
  for (const element of document.querySelectorAll("article, main, [role='main']")) {
    const text = visibleText(element);
    if (text.length >= 400) {
      const tag = element.tagName.toLowerCase();
      candidates.push({
        element,
        text,
        source: tag === "article" ? "article" : tag === "main" ? "main" : "role-main"
      });
    }
  }

  candidates.sort((a, b) => b.text.length - a.text.length);
  const bodyText = visibleText(document.body);
  const best = candidates[0];
  // カートなど本文の外にも合計がある画面は、呼び出し側がページ全体を明示できる。
  const chosen = options.scope !== "body" && best && best.text.length >= Math.min(1200, Math.max(400, bodyText.length * 0.15))
    ? best
    : { element: document.body, text: bodyText, source: "body" };

  // 画面上のリンクだけを名前と対応付ける。商品の価格や条件を推測して補わない。
  let linkResult = {};
  if (options.includeLinks) {
    const links = Array.from(chosen.element.querySelectorAll("a[href]"))
      .filter(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible" && /^https?:\/\//i.test(el.href))
      .map(el => ({ text: clean(el.innerText) || clean(el.getAttribute("aria-label")) || clean(el.querySelector("img[alt]")?.getAttribute("alt")), url: el.href }))
      .filter(link => link.text);
    const linkOffset = Math.min(Math.max(0, Number(options.linkOffset) || 0), links.length);
    const linkEnd = Math.min(linkOffset + 100, links.length);
    linkResult = { links: links.slice(linkOffset, linkEnd), linkOffset, totalLinks: links.length, nextLinkOffset: linkEnd < links.length ? linkEnd : null };
  }

  const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"))
    .map((el) => ({
      level: Number(el.tagName.slice(1)),
      text: clean(el.innerText || "")
    }))
    .filter((h) => h.text)
    .slice(0, 200);

  const fullText = chosen.text;
  const safeOffset = Math.min(Math.max(0, Number(offset) || 0), fullText.length);
  const safeMax = Math.min(Math.max(1000, Number(maxChars) || 50000), 100000);
  const text = fullText.slice(safeOffset, safeOffset + safeMax);
  const end = safeOffset + text.length;
  const truncated = end < fullText.length;

  return {
    title: document.title || "",
    headings,
    text,
    source: chosen.source,
    retrievedAt: new Date().toISOString(),
    offset: safeOffset,
    returnedChars: text.length,
    totalChars: fullText.length,
    truncated,
    nextOffset: truncated ? end : null,
    ...linkResult
  };
}

function connectorError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function normalizeError(error) {
  return {
    code: error?.code || "EDGE_EXTENSION_ERROR",
    message: error?.message || String(error),
    ...(error?.details !== undefined ? { details: error.details } : {})
  };
}

function clampInteger(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}
