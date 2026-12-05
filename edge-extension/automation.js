// タブ単位の接続だけを保持する。Cookie取得や任意CDP/JavaScript実行は公開しない。
const connections = new Map();
const stopped = new Set();
const busy = new Set();
const observers = new Map();
const autoAttach = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe", exclude: false }] };

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}
function webUrl(url) {
  if (!/^https?:\/\//i.test(url)) throw fail("UNSUPPORTED_URL", "Only HTTP/HTTPS pages are supported.");
  return url;
}
function command(target, method, params = {}) {
  return chrome.debugger.sendCommand(target, method, params);
}
function targetOf(payload) {
  return payload.sessionId ? { tabId: payload.tabId, sessionId: payload.sessionId } : { tabId: payload.tabId };
}
function tabInfo(tab) {
  return { tabId: tab.id, windowId: tab.windowId, title: tab.title || "", url: tab.url || "", active: Boolean(tab.active) };
}

async function restoreForPage(tab) {
  // 最小化で止まった描画を再開する。通常・最大化時の配置と、他アプリの前面は変えない。
  const window = await chrome.windows.get(tab.windowId);
  // 自動処理で残ったタスクバーの注意表示も、この対象ウィンドウだけ解除する。
  await chrome.windows.update(tab.windowId, {
    ...(window.state === "minimized" ? { state: "normal", focused: false } : {}),
    drawAttention: false
  });
  return tab;
}

export function initializeAutomation() {
  // 対象終了は通常の切断として再接続を許可し、明示停止と不明な停止理由だけを保持する。
  chrome.debugger.onDetach.addListener((source, reason) => {
    connections.delete(source.tabId);
    if (reason !== "target_closed") stopped.add(source.tabId);
    observers.delete(source.tabId);
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    connections.delete(tabId);
    stopped.delete(tabId);
    observers.delete(tabId);
    busy.delete(tabId);
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const state = observers.get(source.tabId);
    if (!state) return;
    if (method === "Page.screencastFrame" && state.captureStreaming) {
      // 背面タブの描画を撮影中だけ継続する。フレーム画像は保存・転送せず、その場で受領確認する。
      void command(source, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      return;
    }
    if (method === "Page.javascriptDialogOpening") {
      state.dialog = { type: params.type, message: params.message, sessionId: source.sessionId };
      for (const notify of state.dialogWaiters) notify();
    } else if (method === "Page.javascriptDialogClosed") {
      state.dialog = null;
    } else if (method === "Page.fileChooserOpened") {
      state.fileChooser = { backendNodeId: params.backendNodeId, mode: params.mode, sessionId: source.sessionId };
    } else if (method === "Input.dragIntercepted") {
      state.dragData = params.data;
    } else if (method === "Target.attachedToTarget") {
      const sessionId = params.sessionId;
      const child = { sessionId, frameId: params.targetInfo.targetId, url: params.targetInfo.url, parentSessionId: source.sessionId };
      state.sessions.set(sessionId, child);
      // 別プロセスのiframeにもページ操作とダイアログ監視を有効化する。
      child.ready = initializeTarget({ tabId: source.tabId, sessionId }).catch(error => { child.error = error.message; });
    } else if (method === "Target.detachedFromTarget") {
      state.sessions.delete(params.sessionId);
    }
  });
}

async function initializeTarget(target) {
  await command(target, "Page.enable");
  await command(target, "Page.setInterceptFileChooserDialog", { enabled: true });
  await command(target, "Target.setAutoAttach", autoAttach);
}
async function attach(tabId) {
  const tab = await chrome.tabs.get(tabId);
  webUrl(tab.url || "");
  if (stopped.has(tabId)) throw fail("CONTROL_STOPPED", "Control was stopped. Ask the user before explicitly enabling it with set_tab_control.");
  if (!connections.has(tabId)) {
    // 同時の読み取り要求でもattachを二重実行しない。
    const connecting = (async () => {
      await chrome.debugger.attach({ tabId }, "1.3");
      observers.set(tabId, { sessions: new Map(), dialog: null, fileChooser: null, dragData: null, dialogWaiters: new Set() });
      await initializeTarget({ tabId });
    })();
    connections.set(tabId, connecting);
    try { await connecting; } catch (error) { connections.delete(tabId); throw error; }
  }
  await connections.get(tabId);
  return restoreForPage(tab);
}

// ダイアログが開くクリックは、応答が保留されてもダイアログ情報を返して次の操作を可能にする。
async function dialogAware(tabId, action) {
  const state = observers.get(tabId);
  let notify;
  const opened = new Promise(resolve => { notify = () => resolve({ dialogOpened: true }); });
  state.dialogWaiters.add(notify);
  try { return await Promise.race([action(), opened]); }
  finally { state.dialogWaiters.delete(notify); }
}

async function viewport(tabId) {
  const { cssVisualViewport: view } = await command({ tabId }, "Page.getLayoutMetrics");
  return { width: view.clientWidth, height: view.clientHeight, pageX: view.pageX, pageY: view.pageY };
}
async function inspect(payload) {
  const { tabId } = payload;
  const tab = await chrome.tabs.get(tabId);
  const state = observers.get(tabId);
  if (state.dialog) return { ...tabInfo(tab), dialog: state.dialog, nodes: [], fileChooser: state.fileChooser };
  const target = targetOf(payload);
  const { frameTree } = await command(target, "Page.getFrameTree");
  const frames = [];
  function addFrame(tree) {
    frames.push({ frameId: tree.frame.id, url: tree.frame.url, name: tree.frame.name || "", sessionId: payload.sessionId });
    for (const child of tree.childFrames || []) addFrame(child);
  }
  addFrame(frameTree);
  const { nodes } = await command(target, "Accessibility.getFullAXTree", payload.frameId ? { frameId: payload.frameId } : {});
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  function inField(node) {
    let parent = byId.get(node.parentId);
    while (parent) {
      if (["textbox", "searchbox"].includes(parent.role?.value)) return true;
      parent = byId.get(parent.parentId);
    }
    return false;
  }
  // フォームの現在値を列挙せず、操作対象の名前・役割・状態だけを返す。
  const visible = nodes.filter(node => !node.ignored && !["InlineTextBox", "none", "generic"].includes(node.role?.value) && !inField(node));
  const compact = visible.map(node => ({
    backendNodeId: node.backendDOMNodeId,
    sessionId: payload.sessionId,
    role: node.role?.value || "",
    name: String(node.name?.value || "").slice(0, 2000),
    states: Object.fromEntries((node.properties || []).filter(prop => ["disabled", "checked", "selected", "pressed", "expanded", "focused", "required", "multiselectable"].includes(prop.name)).map(prop => [prop.name, prop.value.value]))
  }));
  // selectの候補値は選択操作に必要なため提示する。入力欄の現在値は対象外。
  for (const node of compact.filter(node => ["combobox", "listbox"].includes(node.role) && node.backendNodeId)) {
    const options = await onNode({ tabId, backendNodeId: node.backendNodeId, sessionId: payload.sessionId }, function () {
      return this.tagName === "SELECT" ? [...this.options].map(option => ({ label: option.label, value: option.value, selected: option.selected, disabled: this.matches(":disabled") || option.matches(":disabled") })) : null;
    });
    if (options) node.options = options;
  }
  const offset = payload.offset || 0;
  const count = payload.maxNodes || 500;
  const end = Math.min(offset + count, compact.length);
  const sessions = [];
  for (const child of state.sessions.values()) {
    await child.ready;
    sessions.push({ sessionId: child.sessionId, frameId: child.frameId, url: child.url, ...(child.error ? { error: child.error } : {}) });
  }
  return { ...tabInfo(tab), viewport: await viewport(tabId), frames, childSessions: sessions, nodes: compact.slice(offset, end), totalNodes: compact.length, nextOffset: end < compact.length ? end : null, dialog: state.dialog, fileChooser: state.fileChooser };
}

// 要素で固定した短い関数だけを実行する。呼び出し元から任意コードは受け取らない。
async function onNode(payload, fn, args = []) {
  const target = targetOf(payload);
  const { object } = await command(target, "DOM.resolveNode", { backendNodeId: payload.backendNodeId });
  try {
    const result = await command(target, "Runtime.callFunctionOn", {
      objectId: object.objectId, functionDeclaration: fn.toString(), arguments: args.map(value => ({ value })), returnByValue: true,
    });
    if (result.exceptionDetails) throw fail("ELEMENT_ACTION_FAILED", result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  } finally {
    await command(target, "Runtime.releaseObject", { objectId: object.objectId });
  }
}
async function frameOffset(tabId, sessionId) {
  if (!sessionId) return { x: 0, y: 0 };
  const child = observers.get(tabId).sessions.get(sessionId);
  if (!child) throw fail("FRAME_GONE", "Frame session no longer exists. Inspect the tab again.");
  const parent = child.parentSessionId ? { tabId, sessionId: child.parentSessionId } : { tabId };
  const { backendNodeId } = await command(parent, "DOM.getFrameOwner", { frameId: child.frameId });
  await command(parent, "DOM.scrollIntoViewIfNeeded", { backendNodeId });
  const { model } = await command(parent, "DOM.getBoxModel", { backendNodeId });
  const offset = await frameOffset(tabId, child.parentSessionId);
  return { x: offset.x + model.content[0], y: offset.y + model.content[1] };
}
async function point(payload) {
  if (payload.backendNodeId !== undefined) {
    const target = targetOf(payload);
    await command(target, "DOM.scrollIntoViewIfNeeded", { backendNodeId: payload.backendNodeId });
    const checked = await onNode(payload, function () {
      if (!this.isConnected || this.disabled) throw new Error("Element is detached or disabled.");
      const rect = this.getBoundingClientRect();
      const x = Math.max(0, rect.left) + (Math.min(this.ownerDocument.defaultView.innerWidth, rect.right) - Math.max(0, rect.left)) / 2;
      const y = Math.max(0, rect.top) + (Math.min(this.ownerDocument.defaultView.innerHeight, rect.bottom) - Math.max(0, rect.top)) / 2;
      let hit = this.ownerDocument.elementFromPoint(x, y);
      while (hit?.shadowRoot?.elementFromPoint) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (rect.width <= 0 || rect.height <= 0 || !(this === hit || this.contains(hit))) throw new Error("Element is hidden or covered. Inspect or capture the page again.");
      return true;
    });
    if (!checked) throw fail("ELEMENT_NOT_VISIBLE", "Element is not visible.");
    const offset = await frameOffset(payload.tabId, payload.sessionId);
    const { quads } = await command(target, "DOM.getContentQuads", { backendNodeId: payload.backendNodeId });
    const view = await viewport(payload.tabId);
    for (const quad of quads) {
      const xs = [quad[0], quad[2], quad[4], quad[6]].map(x => x + offset.x);
      const ys = [quad[1], quad[3], quad[5], quad[7]].map(y => y + offset.y);
      const left = Math.max(0, Math.min(...xs)), right = Math.min(view.width, Math.max(...xs));
      const top = Math.max(0, Math.min(...ys)), bottom = Math.min(view.height, Math.max(...ys));
      if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
    throw fail("ELEMENT_NOT_VISIBLE", "No visible clickable area. Inspect the tab again.");
  }
  const view = await viewport(payload.tabId);
  const x = payload.x ?? view.width / 2, y = payload.y ?? view.height / 2;
  if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw fail("OUTSIDE_VIEWPORT", "Coordinates must be inside the current viewport, in CSS pixels.");
  return { x, y };
}
function modifiers(names = []) {
  return names.reduce((mask, name) => mask | { Alt: 1, Control: 2, Meta: 4, Shift: 8 }[name], 0);
}
async function keyPress(tabId, key, modifierNames = []) {
  const special = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32 };
  const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key;
  const virtual = special[key] ?? (/^F(?:[1-9]|1[0-2])$/.test(key) ? 111 + Number(key.slice(1)) : key.length === 1 ? key.toUpperCase().charCodeAt(0) : undefined);
  if (virtual === undefined) throw fail("UNSUPPORTED_KEY", "Use a single Latin character, digit, Enter/Tab/Escape/arrows/Home/End/PageUp/PageDown/Backspace/Delete/Space, or F1-F12.");
  const mask = modifiers(modifierNames);
  const base = { key: key === "Space" ? " " : key, code, windowsVirtualKeyCode: virtual, modifiers: mask };
  const text = !(mask & 7) ? key === "Enter" ? "\r" : key === "Space" ? " " : key.length === 1 ? key : undefined : undefined;
  await dialogAware(tabId, () => command({ tabId }, "Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(text ? { text } : {}) }));
  await command({ tabId }, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}
async function click(payload) {
  const position = await point(payload);
  const target = { tabId: payload.tabId };
  const button = payload.button || "left";
  const count = payload.clickCount || 1;
  await command(target, "Input.dispatchMouseEvent", { type: "mouseMoved", ...position });
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    const params = { ...position, button, clickCount, modifiers: modifiers(payload.modifiers) };
    await command(target, "Input.dispatchMouseEvent", { type: "mousePressed", ...params });
    await dialogAware(payload.tabId, () => command(target, "Input.dispatchMouseEvent", { type: "mouseReleased", ...params }));
  }
  return position;
}
async function drag(payload) {
  const target = { tabId: payload.tabId };
  const from = await point({ ...payload.from, tabId: payload.tabId });
  const to = await point({ ...payload.to, tabId: payload.tabId });
  const state = observers.get(payload.tabId);
  state.dragData = null;
  await command(target, "Input.setInterceptDrags", { enabled: true });
  try {
    await command(target, "Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
    await command(target, "Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 12; step++) {
      await command(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + (to.x - from.x) * step / 12, y: from.y + (to.y - from.y) * step / 12, button: "left", buttons: 1 });
    }
    if (state.dragData) {
      for (const type of ["dragEnter", "dragOver", "drop"]) await command(target, "Input.dispatchDragEvent", { type, ...to, data: state.dragData });
    }
  } finally {
    await command(target, "Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1 });
    await command(target, "Input.setInterceptDrags", { enabled: false });
  }
  return { from, to };
}

export async function runAutomation(type, payload) {
  // タブの作成・移動・ダウンロードは拡張APIを使い、ページ内操作だけCDPへ渡す。
  switch (type) {
    case "open_tab": return tabInfo(await restoreForPage(await chrome.tabs.create({ url: webUrl(payload.url), active: payload.active ?? true })));
    case "activate_tab": {
      const tab = await chrome.tabs.update(payload.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true, drawAttention: false });
      return tabInfo(tab);
    }
    case "close_tab": await chrome.tabs.remove(payload.tabId); return { closed: true, tabId: payload.tabId };
    case "navigate_tab": {
      const tab = await chrome.tabs.get(payload.tabId);
      webUrl(tab.url || "");
      await restoreForPage(tab);
      if (payload.action === "goto") await chrome.tabs.update(payload.tabId, { url: webUrl(payload.url) });
      else if (payload.action === "back") await chrome.tabs.goBack(payload.tabId);
      else if (payload.action === "forward") await chrome.tabs.goForward(payload.tabId);
      else if (payload.action === "reload") await chrome.tabs.reload(payload.tabId);
      else throw fail("INVALID_ACTION", "Unknown navigation action.");
      return { requested: payload.action, tabId: payload.tabId, verifyWith: "inspect_tab" };
    }
    case "download_file": return { downloadId: await chrome.downloads.download({ url: webUrl(payload.url), ...(payload.filename ? { filename: payload.filename } : {}), conflictAction: "uniquify", saveAs: false }) };
    case "list_downloads": {
      const downloads = await chrome.downloads.search({ ...(payload.downloadId !== undefined ? { id: payload.downloadId } : {}), limit: payload.limit || 20, orderBy: ["-startTime"] });
      return { downloads: downloads.map(item => ({ downloadId: item.id, filename: item.filename, url: item.url, state: item.state, danger: item.danger, bytesReceived: item.bytesReceived, totalBytes: item.totalBytes, ...(item.error ? { error: item.error } : {}) })) };
    }
    case "set_tab_control": {
      if (!payload.enabled) {
        stopped.add(payload.tabId);
        if (connections.has(payload.tabId)) { await connections.get(payload.tabId); await chrome.debugger.detach({ tabId: payload.tabId }); }
        connections.delete(payload.tabId);
        observers.delete(payload.tabId);
      } else {
        stopped.delete(payload.tabId);
        await attach(payload.tabId);
      }
      return { tabId: payload.tabId, enabled: payload.enabled };
    }
  }
  const allowed = ["inspect_tab", "screenshot_tab", "click_tab", "hover_tab", "scroll_tab", "drag_tab", "type_text", "press_key", "select_option", "upload_file", "handle_dialog"];
  if (!allowed.includes(type)) throw fail("UNKNOWN_REQUEST", `Unsupported request type: ${type}`);
  await attach(payload.tabId);
  const state = observers.get(payload.tabId);
  const mutation = !["inspect_tab", "screenshot_tab", "handle_dialog"].includes(type);
  if (mutation && busy.has(payload.tabId)) throw fail("TAB_BUSY", "Another action is in progress. Do not run actions on the same tab in parallel.");
  if (mutation) busy.add(payload.tabId);
  try {
    const target = targetOf(payload);
    let detail = {};
    switch (type) {
      case "inspect_tab": return await inspect(payload);
      case "screenshot_tab": {
        const view = await viewport(payload.tabId);
        if (payload.endBeforeNodeId && !payload.fullPage) throw fail("INVALID_CAPTURE", "endBeforeNodeId requires fullPage.");
        // 全体撮影はブラウザの描画面から直接取得し、保存UI・前面表示・Downloadsを経由しない。
        let clip;
        if (payload.fullPage) {
          const { cssContentSize: size } = await command(target, "Page.getLayoutMetrics");
          let bottom = size.height;
          if (payload.endBeforeNodeId) {
            const { model } = await command(target, "DOM.getBoxModel", { backendNodeId: payload.endBeforeNodeId });
            bottom = Math.min(bottom, Math.min(...model.border.filter((_, i) => i % 2)) + view.pageY);
          }
          if (!(size.width > 0 && bottom > 0 && size.width <= 12000 && bottom <= 60000 && size.width * bottom <= 60000000)) {
            throw fail("INVALID_CAPTURE", "Page capture dimensions exceed the supported limits.");
          }
          clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(bottom), scale: 1 };
        }
        let shot, timer;
        try {
          if (payload.fullPage) {
            // Chromiumが非選択タブの新しい描画を待ち続けるため、対象タブだけ一時的に描画を要求する。
            // タブ選択・OSフォーカス・マウスやキーボードは変更しない。
            state.captureStreaming = true;
            await command(target, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 });
          }
          shot = await Promise.race([
            command(target, "Page.captureScreenshot", payload.fullPage
              ? { format: "png", captureBeyondViewport: true, fromSurface: true, clip }
              : { format: "jpeg", quality: 75, captureBeyondViewport: false }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(fail("CAPTURE_TIMEOUT", "Page capture did not finish within 20 seconds.")), 20000); }),
          ]);
        } finally {
          clearTimeout(timer);
          if (payload.fullPage) {
            try { await command(target, "Page.stopScreencast"); }
            finally { state.captureStreaming = false; }
          }
        }
        return { data: shot.data, mimeType: payload.fullPage ? "image/png" : "image/jpeg", viewport: view, ...(clip ? { capture: clip } : {}) };
      }
      case "click_tab": detail = await click(payload); break;
      case "hover_tab": {
        detail = await point(payload);
        await command({ tabId: payload.tabId }, "Input.dispatchMouseEvent", { type: "mouseMoved", ...detail });
        break;
      }
      case "scroll_tab": {
        detail = await point(payload);
        await command({ tabId: payload.tabId }, "Input.dispatchMouseEvent", { type: "mouseWheel", ...detail, deltaX: payload.deltaX || 0, deltaY: payload.deltaY || 0 });
        break;
      }
      case "drag_tab": detail = await drag(payload); break;
      case "type_text": {
        if (payload.backendNodeId !== undefined) await click(payload);
        if (payload.replace) await keyPress(payload.tabId, "a", ["Control"]);
        await command({ tabId: payload.tabId }, "Input.insertText", { text: payload.text });
        detail = { insertedCharacters: payload.text.length };
        break;
      }
      case "press_key": await keyPress(payload.tabId, payload.key, payload.modifiers); break;
      case "select_option": {
        detail = await onNode(payload, function (values) {
          if (this.tagName !== "SELECT" || this.matches(":disabled")) throw new Error("Target must be an enabled select element.");
          if (!this.multiple && values.length !== 1) throw new Error("Single select requires exactly one value.");
          // optgroupやfieldset由来の無効状態も、ブラウザと同じ条件で判定する。
          for (const value of values) if (![...this.options].some(option => option.value === value && !option.matches(":disabled"))) throw new Error(`Option not found or disabled: ${value}`);
          for (const option of this.options) option.selected = values.includes(option.value);
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { selected: values };
        }, [payload.values]);
        break;
      }
      case "upload_file": {
        const chosen = payload.backendNodeId !== undefined ? payload : { ...payload, ...state.fileChooser };
        if (!chosen.backendNodeId) throw fail("NO_FILE_INPUT", "Inspect the file input or click an upload button first.");
        const info = await onNode(chosen, function () { return { isFile: this.tagName === "INPUT" && this.type === "file", multiple: this.multiple }; });
        if (!info.isFile || (!info.multiple && payload.files.length > 1)) throw fail("INVALID_FILE_INPUT", "Target must be a file input supporting this file count.");
        await command(targetOf(chosen), "DOM.setFileInputFiles", { backendNodeId: chosen.backendNodeId, files: payload.files });
        state.fileChooser = null;
        detail = await onNode(chosen, function () { return { fileNames: [...this.files].map(file => file.name) }; });
        if (detail.fileNames.length !== payload.files.length) throw fail("UPLOAD_SELECTION_FAILED", "File selection did not match the requested file count.");
        break;
      }
      case "handle_dialog": {
        if (!state.dialog) throw fail("NO_DIALOG", "No page JavaScript dialog is open.");
        await command(targetOf({ tabId: payload.tabId, sessionId: state.dialog.sessionId }), "Page.handleJavaScriptDialog", { accept: payload.accept, ...(payload.promptText !== undefined ? { promptText: payload.promptText } : {}) });
        state.dialog = null;
        break;
      }
    }
    return { performed: type, tabId: payload.tabId, ...detail, dialog: state.dialog, fileChooser: state.fileChooser, verifyWith: "inspect_tab or screenshot_tab" };
  } finally {
    if (mutation) busy.delete(payload.tabId);
  }
}
