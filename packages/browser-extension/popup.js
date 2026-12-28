const statusBadge = document.getElementById('statusBadge');
const statusText = document.getElementById('statusText');
const pauseToggle = document.getElementById('pauseToggle');
const pauseHint = document.getElementById('pauseHint');
const tabCard = document.getElementById('tabCard');
const tabTitle = document.getElementById('tabTitle');
const tabUrl = document.getElementById('tabUrl');
const errorText = document.getElementById('errorText');
const portInput = document.getElementById('portInput');
const tokenInput = document.getElementById('tokenInput');
const saveBtn = document.getElementById('saveBtn');
const reconnectBtn = document.getElementById('reconnectBtn');

let currentState = null;

function render(st) {
  if (!st) return;
  currentState = st;

  statusBadge.classList.remove('connected', 'paused', 'disconnected');
  if (st.paused) {
    statusBadge.classList.add('paused');
    statusText.textContent = '已暂停';
  } else if (st.connected) {
    statusBadge.classList.add('connected');
    statusText.textContent = '已连接';
  } else {
    statusBadge.classList.add('disconnected');
    statusText.textContent = '等待连接';
  }

  const active = !st.paused;
  pauseToggle.classList.toggle('on', active);
  pauseToggle.setAttribute('aria-checked', String(active));
  pauseHint.textContent = active
    ? '允许 Lite Code 在后台标签页静默执行操作'
    : '已暂停：所有来自桌面端的浏览器控制指令均已拦截';

  if (st.activeTab && st.activeTab.url) {
    tabCard.classList.remove('hidden');
    tabTitle.textContent = st.activeTab.title || '后台受控标签页';
    tabUrl.textContent = st.activeTab.url;
  } else {
    tabCard.classList.add('hidden');
  }

  if (st.lastError && !st.connected) {
    errorText.classList.remove('hidden');
    errorText.textContent = st.lastError;
  } else {
    errorText.classList.add('hidden');
  }

  if (document.activeElement !== portInput && st.port) {
    portInput.value = String(st.port);
  }
  if (document.activeElement !== tokenInput && typeof st.token === 'string') {
    tokenInput.value = st.token;
  }
}

pauseToggle.addEventListener('click', () => {
  const nextPaused = !(currentState?.paused ?? false);
  chrome.runtime.sendMessage({ type: 'set_paused', paused: nextPaused }, (res) => {
    render(res);
  });
});

saveBtn.addEventListener('click', () => {
  const port = Number(portInput.value) || 17329;
  const token = tokenInput.value.trim();
  chrome.runtime.sendMessage({ type: 'save_config', port, token }, (res) => {
    render(res);
  });
});

reconnectBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'reconnect' }, (res) => {
    render(res);
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'bridge_state' && msg.state) {
    render(msg.state);
  }
});

chrome.runtime.sendMessage({ type: 'get_state' }, (res) => {
  render(res);
});
