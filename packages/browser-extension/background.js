/* Lite Code Background Browser Control — Chrome/Edge Manifest V3 Service Worker */
/* Uses chrome.debugger CDP commands for reliable background-tab automation without stealing OS focus. */

const EXTENSION_VERSION = '0.4.6';
const DEFAULT_PORT = 17329;
const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_DELAYS_MS = [1500, 3000, 5000, 8000];

const state = {
  port: DEFAULT_PORT,
  token: '',
  paused: false,
  connected: false,
  connecting: false,
  lastError: '',
  lastConnectedAt: 0,
  managedTabId: null,
  activeTab: null,
};

let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let reconnectAttempt = 0;
const attachedTabs = new Set();

function detectBrowserName() {
  try {
    const ua = navigator.userAgent || '';
    if (ua.includes('Edg/')) return 'Microsoft Edge';
    if (ua.includes('Chrome/')) return 'Google Chrome';
    if (ua.includes('Chromium/')) return 'Chromium';
  } catch {
    // ignore
  }
  return 'Chromium';
}

function updateBadge() {
  try {
    if (state.paused) {
      chrome.action.setBadgeText({ text: 'II' });
      chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
    } else if (state.connected) {
      chrome.action.setBadgeText({ text: 'ON' });
      chrome.action.setBadgeBackgroundColor({ color: '#16A34A' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // ignore badge errors
  }
}

function broadcastPopupState() {
  updateBadge();
  try {
    chrome.runtime.sendMessage({ type: 'bridge_state', state: getPublicState() }).catch(() => {});
  } catch {
    // no popup open
  }
}

function getPublicState() {
  return {
    port: state.port,
    token: state.token,
    paused: state.paused,
    connected: state.connected,
    connecting: state.connecting,
    lastError: state.lastError,
    lastConnectedAt: state.lastConnectedAt,
    activeTab: state.activeTab,
    version: EXTENSION_VERSION,
    browserName: detectBrowserName(),
  };
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(['port', 'token', 'paused', 'manualOverride']);
  let bundled = null;
  try {
    const resp = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
    if (resp.ok) {
      bundled = await resp.json();
    }
  } catch {
    // bridge-config.json is optional when configured manually via popup
  }

  const useBundled = bundled && typeof bundled === 'object' && !stored.manualOverride;
  if (useBundled) {
    if (typeof bundled.port === 'number' && bundled.port > 0) state.port = bundled.port;
    if (typeof bundled.token === 'string' && bundled.token.trim()) state.token = bundled.token.trim();
  } else {
    if (typeof stored.port === 'number' && stored.port > 0) state.port = stored.port;
    else if (bundled && typeof bundled.port === 'number' && bundled.port > 0) state.port = bundled.port;

    if (typeof stored.token === 'string' && stored.token.trim()) state.token = stored.token.trim();
    else if (bundled && typeof bundled.token === 'string' && bundled.token.trim()) state.token = bundled.token.trim();
  }
  state.paused = Boolean(stored.paused);
  broadcastPopupState();
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, delay);
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function syncBridgeStateToHost() {
  sendWs({
    type: 'state',
    paused: state.paused,
    version: EXTENSION_VERSION,
    browserName: detectBrowserName(),
    activeTab: state.activeTab,
  });
}

async function connectBridge() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (!state.token) {
    await loadConfig();
  }
  if (!state.token) {
    state.connected = false;
    state.connecting = false;
    state.lastError = '缺少鉴权 Token，请点击桌面端「获取扩展程序」或在下方填写。';
    broadcastPopupState();
    scheduleReconnect();
    return;
  }

  clearTimers();
  state.connecting = true;
  state.lastError = '';
  broadcastPopupState();

  const url = `ws://127.0.0.1:${state.port}/bridge?token=${encodeURIComponent(state.token)}`;
  try {
    const socket = new WebSocket(url);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      state.connecting = false;
      state.connected = true;
      state.lastError = '';
      state.lastConnectedAt = Date.now();
      syncBridgeStateToHost();
      broadcastPopupState();

      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: 'ping', ts: Date.now() });
        }
      }, HEARTBEAT_INTERVAL_MS);
    };

    socket.onmessage = (event) => {
      if (ws !== socket) return;
      let msg = null;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pong') return;
      if (msg.type === 'cmd' && typeof msg.id === 'string' && typeof msg.action === 'string') {
        void handleBridgeCommand(msg.id, msg.action, msg.params || {});
      }
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      state.lastError = `无法连接到本地桥接 ws://127.0.0.1:${state.port}`;
    };

    socket.onclose = (ev) => {
      if (ws !== socket) return;
      clearTimers();
      ws = null;
      state.connecting = false;
      state.connected = false;
      if (ev.code === 4001) {
        state.lastError = '鉴权失败：Token 不匹配，请更新连接配置。';
      } else if (!state.lastError) {
        state.lastError = '等待 Lite Code 桌面端连接...';
      }
      broadcastPopupState();
      scheduleReconnect();
    };
  } catch (err) {
    state.connecting = false;
    state.connected = false;
    state.lastError = err instanceof Error ? err.message : String(err);
    broadcastPopupState();
    scheduleReconnect();
  }
}

function disconnectBridge() {
  clearTimers();
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, 'Reconnecting');
    } catch {
      // ignore
    }
  }
  state.connected = false;
  state.connecting = false;
}

/* ==================== Chrome Debugger / CDP Primitives ==================== */

async function ensureDebuggerAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Already attached')) {
      attachedTabs.add(tabId);
      return;
    }
    throw err;
  }
}

async function detachAllDebuggers() {
  const ids = Array.from(attachedTabs);
  attachedTabs.clear();
  for (const tabId of ids) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // ignore
    }
  }
}

async function cdp(tabId, method, params = {}) {
  await ensureDebuggerAttached(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source?.tabId === 'number') {
    attachedTabs.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  if (state.managedTabId === tabId) {
    state.managedTabId = null;
    state.activeTab = null;
    syncBridgeStateToHost();
    broadcastPopupState();
  }
});

async function resolveTargetTabId(requestedTabId) {
  if (typeof requestedTabId === 'number') {
    try {
      const tab = await chrome.tabs.get(requestedTabId);
      if (tab?.id) return tab.id;
    } catch {
      // fall through
    }
  }
  if (typeof state.managedTabId === 'number') {
    try {
      const tab = await chrome.tabs.get(state.managedTabId);
      if (tab?.id) return tab.id;
    } catch {
      state.managedTabId = null;
    }
  }
  throw new Error('尚未打开受控后台标签页，请先调用 browser_open 打开目标网址。');
}

async function refreshTabMeta(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    state.activeTab = {
      tabId,
      url: tab.url || '',
      title: tab.title || '',
    };
    syncBridgeStateToHost();
    broadcastPopupState();
    return state.activeTab;
  } catch {
    return { tabId, url: '', title: '' };
  }
}

async function waitForTabComplete(tabId, timeoutMs = 15_000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete' && current.url && current.url !== 'about:blank') {
    return current;
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      try {
        resolve(await chrome.tabs.get(tabId));
      } catch {
        resolve(current);
      }
    };
    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === 'complete') {
        void finish();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => void finish(), timeoutMs);
  });
}

/* ==================== 6 Standard Agent Browser Actions ==================== */

async function actionOpen(params) {
  const rawUrl = String(params.url || '').trim();
  if (!rawUrl) throw new Error('url is required');
  const url = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}"; only http/https URLs are permitted.`);
  }

  let tabId = null;
  if (!params.newTab && typeof state.managedTabId === 'number') {
    try {
      await chrome.tabs.get(state.managedTabId);
      tabId = state.managedTabId;
      await chrome.tabs.update(tabId, { url, active: false });
    } catch {
      state.managedTabId = null;
    }
  }
  if (tabId === null) {
    // active: false guarantees zero foreground window focus theft
    const created = await chrome.tabs.create({ url, active: false });
    if (!created.id) throw new Error('Failed to create background tab');
    tabId = created.id;
    state.managedTabId = tabId;
  }

  const timeoutMs = Math.max(2000, Math.min(30_000, Number(params.timeoutMs) || 15_000));
  await waitForTabComplete(tabId, timeoutMs);
  await ensureDebuggerAttached(tabId);
  const meta = await refreshTabMeta(tabId);
  return { ok: true, tabId: meta.tabId, url: meta.url, title: meta.title };
}

async function actionSnapshot(params) {
  const tabId = await resolveTargetTabId(params.tabId);
  const maxElements = Math.max(10, Math.min(300, Number(params.maxElements) || 120));
  const includeText = params.includeText !== false;

  const evalRes = await cdp(tabId, 'Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const MAX = ${maxElements};
      const INCLUDE_TEXT = ${includeText ? 'true' : 'false'};
      const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [contenteditable="true"], h1, h2, h3';
      const nodes = Array.from(document.querySelectorAll(selector));
      const elements = [];
      let seq = 0;

      const isVisible = (el) => {
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width >= 2 && r.height >= 2;
      };

      const inferRole = (el) => {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === 'a') return 'link';
        if (tag === 'button') return 'button';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') return 'combobox';
        if (tag === 'input') {
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          if (t === 'checkbox') return 'checkbox';
          if (t === 'radio') return 'radio';
          if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
          if (t === 'search') return 'searchbox';
          return 'textbox';
        }
        if (/^h[1-6]$/.test(tag)) return 'heading';
        if (el.isContentEditable) return 'textbox';
        return tag;
      };

      const inferName = (el) => {
        const aria = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt');
        if (aria && aria.trim()) return aria.trim().replace(/\\s+/g, ' ').slice(0, 100);
        if (el.tagName.toLowerCase() === 'input') {
          const val = el.value;
          if (val && el.type !== 'password') return String(val).trim().slice(0, 100);
        }
        const txt = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
        return txt.slice(0, 100);
      };

      for (const el of nodes) {
        if (elements.length >= MAX) break;
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        seq += 1;
        const refId = 'e' + seq;
        el.setAttribute('data-lite-ref', refId);
        const tag = el.tagName.toLowerCase();
        const role = inferRole(el);
        const name = inferName(el);
        const item = {
          refId,
          role,
          tag,
          name,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
        if (tag === 'a' && el.href) item.href = String(el.href).slice(0, 180);
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          if (el.type && el.type !== 'password' && typeof el.value === 'string' && el.value) {
            item.value = el.value.slice(0, 120);
          }
          if (el.type === 'checkbox' || el.type === 'radio') item.checked = Boolean(el.checked);
        }
        if (el.disabled) item.disabled = true;
        elements.push(item);
      }

      const textExcerpt = INCLUDE_TEXT
        ? (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 2200)
        : '';

      return {
        url: location.href,
        title: document.title || '',
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: {
          x: Math.round(window.scrollX),
          y: Math.round(window.scrollY),
          scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
        },
        elements,
        textExcerpt,
      };
    })()`,
  });

  if (evalRes?.exceptionDetails) {
    throw new Error(evalRes.exceptionDetails.text || 'Snapshot evaluation failed');
  }
  const value = evalRes?.result?.value || {};
  await refreshTabMeta(tabId);
  return {
    ok: true,
    tabId,
    url: value.url || '',
    title: value.title || '',
    viewport: value.viewport || { width: 1280, height: 800 },
    scroll: value.scroll || { x: 0, y: 0, scrollHeight: 0 },
    elements: Array.isArray(value.elements) ? value.elements : [],
    textExcerpt: typeof value.textExcerpt === 'string' ? value.textExcerpt : '',
  };
}

async function resolveElementCenter(tabId, refId) {
  const res = await cdp(tabId, 'Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const el = document.querySelector('[data-lite-ref=' + ${JSON.stringify(String(refId))} + ']');
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return {
        found: true,
        tag: el.tagName.toLowerCase(),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    })()`,
  });
  const val = res?.result?.value;
  if (!val?.found) {
    throw new Error(`未找到元素 ref_id="${refId}"，请先重新调用 browser_snapshot 获取最新页面快照。`);
  }
  return val;
}

async function dispatchTrustedClick(tabId, x, y, button = 'left', clickCount = 1) {
  const btn = button === 'right' || button === 'middle' ? button : 'left';
  const count = Math.max(1, Math.min(3, Number(clickCount) || 1));
  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
    buttons: 0,
  });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: btn,
      clickCount: i,
    });
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: btn,
      clickCount: i,
    });
  }
}

async function actionClick(params) {
  const tabId = await resolveTargetTabId(params.tabId);
  let x = Number(params.x);
  let y = Number(params.y);
  let refId = typeof params.refId === 'string' && params.refId.trim() ? params.refId.trim() : undefined;

  if (refId) {
    const pos = await resolveElementCenter(tabId, refId);
    x = pos.x;
    y = pos.y;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('browser_click requires either ref_id or numeric (x, y) coordinates');
  }

  await dispatchTrustedClick(tabId, x, y, params.button, params.clickCount);
  await new Promise((r) => setTimeout(r, 150));
  const meta = await refreshTabMeta(tabId);
  return {
    ok: true,
    tabId,
    url: meta.url,
    title: meta.title,
    x,
    y,
    refId,
  };
}

async function actionType(params) {
  const tabId = await resolveTargetTabId(params.tabId);
  const text = String(params.text ?? '');
  const refId = typeof params.refId === 'string' && params.refId.trim() ? params.refId.trim() : undefined;

  if (refId) {
    const pos = await resolveElementCenter(tabId, refId);
    await dispatchTrustedClick(tabId, pos.x, pos.y, 'left', 1);
    await cdp(tabId, 'Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const el = document.querySelector('[data-lite-ref=' + ${JSON.stringify(refId)} + ']');
        if (el && typeof el.focus === 'function') el.focus();
        return true;
      })()`,
    });
  }

  if (params.clear) {
    await cdp(tabId, 'Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const el = document.activeElement;
        if (el && ('value' in el)) {
          el.select?.();
        } else if (el && el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        return true;
      })()`,
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
  }

  if (text.length > 0) {
    // Trusted CDP Input.insertText dispatches native input/beforeinput events for modern React/Vue SPAs & CJK
    await cdp(tabId, 'Input.insertText', { text });
  }

  if (params.submit) {
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  await new Promise((r) => setTimeout(r, 120));
  const meta = await refreshTabMeta(tabId);
  return {
    ok: true,
    tabId,
    url: meta.url,
    title: meta.title,
    typedChars: text.length,
    submitted: Boolean(params.submit),
    refId,
  };
}

async function actionScroll(params) {
  const tabId = await resolveTargetTabId(params.tabId);
  const direction = String(params.direction || 'down').toLowerCase();
  const amount = Math.max(60, Math.min(4000, Math.round(Number(params.amount) || 520)));
  let deltaX = 0;
  let deltaY = 0;
  if (direction === 'down') deltaY = amount;
  else if (direction === 'up') deltaY = -amount;
  else if (direction === 'right') deltaX = amount;
  else if (direction === 'left') deltaX = -amount;
  else deltaY = amount;

  let x = 640;
  let y = 400;
  if (typeof params.refId === 'string' && params.refId.trim()) {
    const pos = await resolveElementCenter(tabId, params.refId.trim());
    x = pos.x;
    y = pos.y;
  }

  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
  });

  await new Promise((r) => setTimeout(r, 140));
  const posRes = await cdp(tabId, 'Runtime.evaluate', {
    returnByValue: true,
    expression: `({ x: Math.round(window.scrollX), y: Math.round(window.scrollY), scrollHeight: Math.round(document.documentElement.scrollHeight || 0) })`,
  });
  const scroll = posRes?.result?.value || { x: 0, y: 0, scrollHeight: 0 };
  const meta = await refreshTabMeta(tabId);
  return {
    ok: true,
    tabId,
    url: meta.url,
    title: meta.title,
    direction,
    amount,
    scroll,
  };
}

async function actionScreenshot(params) {
  const tabId = await resolveTargetTabId(params.tabId);
  const format = params.format === 'png' ? 'png' : 'jpeg';
  const quality = format === 'jpeg' ? Math.max(40, Math.min(95, Number(params.quality) || 82)) : undefined;
  const fullPage = Boolean(params.fullPage);

  const shot = await cdp(tabId, 'Page.captureScreenshot', {
    format,
    ...(quality !== undefined ? { quality } : {}),
    captureBeyondViewport: fullPage,
  });

  const metricsRes = await cdp(tabId, 'Runtime.evaluate', {
    returnByValue: true,
    expression: `({ width: window.innerWidth, height: window.innerHeight, url: location.href, title: document.title || '' })`,
  });
  const m = metricsRes?.result?.value || {};
  await refreshTabMeta(tabId);
  return {
    ok: true,
    tabId,
    url: m.url || '',
    title: m.title || '',
    width: m.width || 1280,
    height: m.height || 800,
    mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
    imageBase64: String(shot?.data || ''),
  };
}

async function handleBridgeCommand(id, action, params) {
  if (state.paused) {
    sendWs({
      type: 'res',
      id,
      ok: false,
      error: '浏览器扩展当前已暂停控制，请在浏览器扩展弹窗中恢复。',
    });
    return;
  }
  try {
    let data;
    switch (action) {
      case 'open':
        data = await actionOpen(params);
        break;
      case 'snapshot':
        data = await actionSnapshot(params);
        break;
      case 'click':
        data = await actionClick(params);
        break;
      case 'type':
        data = await actionType(params);
        break;
      case 'scroll':
        data = await actionScroll(params);
        break;
      case 'screenshot':
        data = await actionScreenshot(params);
        break;
      default:
        throw new Error(`Unsupported browser action: ${action}`);
    }
    sendWs({ type: 'res', id, ok: true, data });
  } catch (err) {
    sendWs({
      type: 'res',
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/* ==================== Popup Message API ==================== */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'get_state') {
    sendResponse(getPublicState());
    return false;
  }
  if (msg.type === 'set_paused') {
    state.paused = Boolean(msg.paused);
    void chrome.storage.local.set({ paused: state.paused });
    if (state.paused) {
      void detachAllDebuggers();
    }
    syncBridgeStateToHost();
    broadcastPopupState();
    sendResponse(getPublicState());
    return false;
  }
  if (msg.type === 'save_config') {
    const nextPort = Number(msg.port);
    const nextToken = String(msg.token || '').trim();
    if (Number.isFinite(nextPort) && nextPort > 0 && nextPort <= 65535) {
      state.port = Math.round(nextPort);
    }
    state.token = nextToken;
    void chrome.storage.local.set({
      port: state.port,
      token: state.token,
      manualOverride: true,
    });
    disconnectBridge();
    reconnectAttempt = 0;
    void connectBridge();
    sendResponse(getPublicState());
    return false;
  }
  if (msg.type === 'reconnect') {
    disconnectBridge();
    reconnectAttempt = 0;
    void loadConfig().then(() => connectBridge());
    sendResponse(getPublicState());
    return false;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  void loadConfig().then(() => connectBridge());
});

chrome.runtime.onStartup.addListener(() => {
  void loadConfig().then(() => connectBridge());
});

void loadConfig().then(() => connectBridge());
