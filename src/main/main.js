'use strict';

const {
  app, BrowserWindow, ipcMain, dialog, shell, Menu
} = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const net = require('net');

const {
  APP_ID, APP_NAME, APP_VERSION, PROTOCOL_VERSION, UDP_PORT, TCP_PORT,
  REQUEST_TIMEOUT_MS, DEVICE_TTL_MS, normalizeIp, isPrivateIPv4, makeId
} = require('./core/protocol');
const { Discovery, getIPv4Interfaces } = require('./core/discovery');
const { FrameSocket } = require('./core/frame-socket');
const { TransferSession } = require('./core/transfer');
const { NodeStorage } = require('./core/storage');
const { ConfigStore } = require('./config');
const {
  readSingleFrame, writeFrameRaw, connectSocket, friendlyConnectError
} = require('./handshake');

const ALLOW_MULTI = process.env.QINGNIAO_ALLOW_MULTI === '1';
const TEST_TCP_PORT = Number(process.env.QINGNIAO_TCP_PORT) || TCP_PORT;
const TEST_UDP_PORT = Number(process.env.QINGNIAO_UDP_PORT) || UDP_PORT;

if (process.env.QINGNIAO_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.QINGNIAO_USER_DATA));
}

let mainWindow = null;
let configStore = null;
let config = null;
let defaultSaveDir = '';
let storage = null;
let discovery = null;
let server = null;
let session = null;
let sessionPeer = null;
let connecting = null;
let incoming = null;
let devices = new Map();
let localDevice = null;
let networkInfo = { hasLan: false, primaryIp: '', interfaces: [] };
let cleanupDone = false;
let pruneTimer = null;
let netTimer = null;

// ===================== 基础工具 =====================

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function computeNetwork() {
  const all = getIPv4Interfaces();
  const priv = all.filter((item) => isPrivateIPv4(item.address));
  return {
    hasLan: priv.length > 0,
    primaryIp: priv.length ? priv[0].address : '',
    interfaces: priv.map((item) => ({ name: item.name, address: item.address }))
  };
}

function currentSaveDirLabel() {
  return config ? config.saveDir : '';
}

function getStatePayload() {
  return {
    appName: APP_NAME,
    version: APP_VERSION,
    configured: config.configured,
    saveDir: config.saveDir,
    defaultSaveDir,
    device: {
      deviceId: localDevice.deviceId,
      name: localDevice.name,
      platform: 'windows',
      ip: networkInfo.primaryIp
    },
    network: networkInfo,
    devices: Array.from(devices.values()),
    session: sessionSnapshot(),
    tcpPort: TEST_TCP_PORT,
    udpPort: TEST_UDP_PORT
  };
}

function sessionSnapshot() {
  return {
    connected: !!session,
    peer: session ? sessionPeer : null,
    connecting: connecting ? {
      device: connecting.device, ip: connecting.ip, startedAt: connecting.startedAt
    } : null
  };
}

function pushSession() {
  sendToRenderer('session', sessionSnapshot());
}

function pushDevices() {
  sendToRenderer('devices', Array.from(devices.values()));
}

function pushConfig() {
  sendToRenderer('config', {
    saveDir: config.saveDir,
    saveDirLabel: currentSaveDirLabel(),
    configured: config.configured
  });
}

function bringToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.flashFrame(true);
  } catch (_) { /* ignore */ }
}

// ===================== 会话与传输 =====================

function createSession(fsock, peer) {
  const s = new TransferSession(fsock, storage);
  session = s;
  sessionPeer = peer;
  const forward = (direction, eventName) => (payload) => {
    sendToRenderer('transfer', Object.assign({ direction, event: eventName }, payload || {}));
  };
  s.on('send-start', forward('send', 'start'));
  s.on('send-progress', forward('send', 'progress'));
  s.on('send-complete', forward('send', 'complete'));
  s.on('receive-start', forward('receive', 'start'));
  s.on('receive-progress', forward('receive', 'progress'));
  s.on('receive-complete', forward('receive', 'complete'));
  s.on('closed', (info) => {
    if (session !== s) return;
    const oldPeer = sessionPeer;
    session = null;
    sessionPeer = null;
    pushSession();
    pushDevices();
    sendToRenderer('disconnected', { reason: (info && info.reason) || '连接已断开', peer: oldPeer });
  });
  s.start();
  pushSession();
  pushDevices();
  return s;
}

async function connectTo(ip, port, hint) {
  if (session) throw new Error('已连接设备，请先断开连接');
  if (connecting) throw new Error('正在连接其他设备，请稍候');
  const normIp = normalizeIp(ip);
  if (!isPrivateIPv4(normIp)) throw new Error('仅支持同一局域网内的私有 IP 地址');
  if (localDevice && normIp === networkInfo.primaryIp && port === TEST_TCP_PORT) {
    throw new Error('不能连接本机');
  }
  const state = {
    cancelled: false,
    socket: null,
    device: hint || { name: normIp, platform: 'windows', ip: normIp, deviceId: '' },
    ip: normIp,
    startedAt: Date.now()
  };
  connecting = state;
  pushSession();
  try {
    let socket;
    try {
      socket = await connectSocket(normIp, port, 5000);
    } catch (err) {
      if (state.cancelled) throw new Error('已取消连接');
      throw new Error(friendlyConnectError(err));
    }
    state.socket = socket;
    socket.on('error', () => {});
    if (state.cancelled) {
      socket.destroy();
      throw new Error('已取消连接');
    }
    await writeFrameRaw(socket, {
      type: 'hello', app: APP_ID, v: PROTOCOL_VERSION,
      deviceId: localDevice.deviceId, name: localDevice.name, platform: localDevice.platform,
      tcpPort: TEST_TCP_PORT
    });
    let resp;
    try {
      resp = await readSingleFrame(socket, REQUEST_TIMEOUT_MS);
    } catch (err) {
      socket.destroy();
      if (state.cancelled) throw new Error('已取消连接');
      if (err && err.code === 'ETIMEDOUT') throw new Error('等待对方接受超时，请确认对方已打开软件并处理连接请求');
      throw new Error('连接已断开，对方可能已取消或拒绝');
    }
    const h = resp.header || {};
    if (state.cancelled) {
      socket.destroy();
      throw new Error('已取消连接');
    }
    if (h.type === 'reject') { socket.destroy(); throw new Error(h.reason || '对方拒绝了连接请求'); }
    if (h.type === 'busy') { socket.destroy(); throw new Error(h.message || '对方正在连接其他设备，请稍后再试'); }
    if (h.type === 'error') { socket.destroy(); throw new Error(h.message || '连接失败'); }
    if (h.type !== 'accept') { socket.destroy(); throw new Error('协议错误：未知的握手响应'); }
    const info = h.device || {};
    const peer = {
      deviceId: typeof info.deviceId === 'string' ? info.deviceId : '',
      name: String(info.name || hint && hint.name || '对方设备').slice(0, 64),
      platform: info.platform === 'android' ? 'android' : 'windows',
      ip: normIp
    };
    connecting = null;
    const fsock = new FrameSocket(socket);
    socket.resume();
    createSession(fsock, peer);
    return peer;
  } finally {
    if (connecting === state) {
      connecting = null;
      pushSession();
    }
  }
}

function disconnect() {
  if (connecting) {
    const state = connecting;
    connecting = null;
    state.cancelled = true;
    try { if (state.socket) state.socket.destroy(); } catch (_) { /* ignore */ }
    pushSession();
    return;
  }
  if (session) session.close('已断开连接', { notifyPeer: true });
}

function clearIncomingListeners(request) {
  try {
    request.socket.removeListener('close', request.onClose);
    request.socket.removeListener('end', request.onClose);
  } catch (_) { /* ignore */ }
}

async function acceptIncoming(request) {
  clearTimeout(request.timer);
  clearIncomingListeners(request);
  incoming = null;
  const socket = request.socket;
  await writeFrameRaw(socket, {
    type: 'accept', sessionId: makeId('sess'), device: localDevice, tcpPort: TEST_TCP_PORT
  });
  const fsock = new FrameSocket(socket);
  socket.resume();
  createSession(fsock, request.hello);
}

async function rejectIncoming(request, reason) {
  clearTimeout(request.timer);
  clearIncomingListeners(request);
  incoming = null;
  const socket = request.socket;
  try {
    await writeFrameRaw(socket, { type: 'reject', reason: reason || '对方拒绝了连接请求' });
  } catch (_) { /* ignore */ }
  setTimeout(() => { try { socket.end(); } catch (_) { /* ignore */ } }, 30);
  setTimeout(() => { try { socket.destroy(); } catch (_) { /* ignore */ } }, 300);
}

async function handleIncomingSocket(socket) {
  socket.on('error', () => {});
  const remoteIp = normalizeIp(socket.remoteAddress);
  if (!isPrivateIPv4(remoteIp)) {
    try { await writeFrameRaw(socket, { type: 'error', code: 'lan_only', message: '仅允许同一局域网内的设备连接' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  if (session || incoming) {
    try { await writeFrameRaw(socket, { type: 'busy', message: '对方正在连接其他设备，请稍后再试' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  let first;
  try {
    first = await readSingleFrame(socket, 8000);
  } catch (_) {
    socket.destroy();
    return;
  }
  const hello = first.header || {};
  if (hello.type !== 'hello' || hello.app !== APP_ID) {
    try { await writeFrameRaw(socket, { type: 'error', code: 'protocol', message: '协议不匹配，请使用同一版本青鸟快传' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  if (hello.v !== PROTOCOL_VERSION) {
    try { await writeFrameRaw(socket, { type: 'error', code: 'version', message: '两端软件版本不一致，请升级到同一版本' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  if (typeof hello.deviceId !== 'string' || !hello.deviceId || hello.deviceId === localDevice.deviceId) {
    try { await writeFrameRaw(socket, { type: 'error', code: 'self', message: '不能连接到本机' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  if (session || incoming) {
    try { await writeFrameRaw(socket, { type: 'busy', message: '对方正在连接其他设备，请稍后再试' }); } catch (_) { /* ignore */ }
    socket.end();
    return;
  }
  const peer = {
    deviceId: hello.deviceId,
    name: String(hello.name || '未命名设备').slice(0, 64),
    platform: hello.platform === 'android' ? 'android' : 'windows',
    ip: remoteIp
  };
  const request = { requestId: makeId('req'), hello: peer, timer: null, socket, onClose: null };
  incoming = request;
  request.onClose = () => {
    if (incoming !== request) return;
    clearTimeout(request.timer);
    incoming = null;
    sendToRenderer('incoming-cancelled', { requestId: request.requestId, reason: '对方已取消连接请求' });
  };
  socket.once('close', request.onClose);
  socket.once('end', request.onClose);
  request.timer = setTimeout(() => {
    if (incoming !== request) return;
    incoming = null;
    clearIncomingListeners(request);
    writeFrameRaw(socket, { type: 'reject', reason: '连接请求超时，对方未处理' })
      .catch(() => {}).finally(() => setTimeout(() => socket.destroy(), 100));
    sendToRenderer('incoming-cancelled', { requestId: request.requestId, reason: '连接请求超时未处理' });
  }, REQUEST_TIMEOUT_MS);
  bringToFront();
  sendToRenderer('incoming-request', { requestId: request.requestId, device: peer });
}

async function respondIncoming(requestId, accept) {
  const request = incoming;
  if (!request || request.requestId !== requestId) throw new Error('连接请求已失效');
  if (accept) {
    await acceptIncoming(request);
    return { accepted: true };
  }
  await rejectIncoming(request, '对方拒绝了连接请求');
  return { accepted: false };
}

async function startTransfer(items) {
  if (!session) throw new Error('尚未连接设备');
  if (!Array.isArray(items) || items.length === 0) throw new Error('没有待传输的文件');
  if (items.length > 2000) throw new Error('一次最多发送 2000 个文件');
  const files = [];
  for (const item of items) {
    if (!item || typeof item.path !== 'string' || !item.path) throw new Error('文件路径无效');
    let size = 0;
    try {
      const st = await fsp.stat(item.path);
      if (st.isFile()) size = st.size;
    } catch (_) { size = 0; }
    files.push({
      id: typeof item.id === 'string' && item.id ? item.id : makeId('f'),
      path: item.path,
      name: path.basename(item.path),
      size
    });
  }
  return session.sendBatch(files);
}

// ===================== 网络服务 =====================

function startServer() {
  server = net.createServer((socket) => {
    handleIncomingSocket(socket).catch(() => {
      try { socket.destroy(); } catch (_) { /* ignore */ }
    });
  });
  server.on('error', (err) => {
    const message = err && err.code === 'EADDRINUSE'
      ? `TCP 端口 ${TEST_TCP_PORT} 被占用，无法接收连接。请关闭占用该端口的程序后重启软件。`
      : `接收服务启动失败：${(err && err.message) || '未知错误'}`;
    sendToRenderer('error', { message });
  });
  server.listen(TEST_TCP_PORT, '0.0.0.0');
}

function startDiscovery() {
  discovery = new Discovery({
    deviceId: localDevice.deviceId,
    deviceName: localDevice.name,
    platform: 'windows',
    tcpPort: TEST_TCP_PORT,
    udpPort: TEST_UDP_PORT
  });
  discovery.on('device', (device) => {
    const prev = devices.get(device.deviceId);
    const changed = !prev || prev.ip !== device.ip || prev.name !== device.name || prev.platform !== device.platform || prev.tcpPort !== device.tcpPort;
    devices.set(device.deviceId, device);
    if (changed) pushDevices();
  });
  discovery.on('remove', (deviceId) => {
    if (devices.delete(deviceId)) pushDevices();
  });
  discovery.on('error', (err) => {
    sendToRenderer('error', { message: (err && err.message) || '设备发现服务异常，可通过手动输入 IP 连接' });
  });
  discovery.start();
}

function startTimers() {
  pruneTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [id, dev] of devices) {
      if (now - dev.lastSeen > DEVICE_TTL_MS) {
        devices.delete(id);
        changed = true;
      }
    }
    if (changed) pushDevices();
  }, 2000);
  netTimer = setInterval(() => {
    const next = computeNetwork();
    if (JSON.stringify(next) !== JSON.stringify(networkInfo)) {
      networkInfo = next;
      localDevice.ip = next.primaryIp;
      sendToRenderer('network', next);
    }
  }, 4000);
}

function cleanup() {
  if (cleanupDone) return;
  cleanupDone = true;
  if (pruneTimer) clearInterval(pruneTimer);
  if (netTimer) clearInterval(netTimer);
  if (connecting) {
    connecting.cancelled = true;
    try { if (connecting.socket) connecting.socket.destroy(); } catch (_) { /* ignore */ }
    connecting = null;
  }
  if (incoming) {
    clearTimeout(incoming.timer);
    clearIncomingListeners(incoming);
    try { incoming.socket.destroy(); } catch (_) { /* ignore */ }
    incoming = null;
  }
  if (session) {
    try { session.close('软件已关闭', { notifyPeer: true }); } catch (_) { /* ignore */ }
    session = null;
  }
  if (discovery) {
    try { discovery.stop(); } catch (_) { /* ignore */ }
    discovery = null;
  }
  if (server) {
    try { server.close(); } catch (_) { /* ignore */ }
    server = null;
  }
}

// ===================== 窗口与 IPC =====================

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 980,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: '#F3F8F7',
    title: APP_NAME,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });
  mainWindow.on('focus', () => {
    try { mainWindow.flashFrame(false); } catch (_) { /* ignore */ }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  if (process.env.QINGNIAO_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function safeHandle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, error: '非法请求' };
    }
    try {
      const result = await fn(...args);
      return result === undefined ? { ok: true } : result;
    } catch (err) {
      return { ok: false, error: (err && err.message) || '操作失败' };
    }
  });
}

function registerIpc() {
  safeHandle('app:getState', () => ({ ok: true, state: getStatePayload() }));

  safeHandle('config:chooseSaveDir', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择接收文件的保存位置',
      defaultPath: config.saveDir || defaultSaveDir,
      buttonLabel: '选择此文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true };
    const dir = result.filePaths[0];
    await fsp.mkdir(dir, { recursive: true });
    await fsp.access(dir, fs.constants.W_OK);
    config = configStore.update({ saveDir: dir, configured: true });
    pushConfig();
    return { ok: true, canceled: false, saveDir: dir, saveDirLabel: dir };
  });

  safeHandle('config:useDefaultSaveDir', async () => {
    await fsp.mkdir(defaultSaveDir, { recursive: true });
    await fsp.access(defaultSaveDir, fs.constants.W_OK);
    config = configStore.update({ saveDir: defaultSaveDir, configured: true });
    pushConfig();
    return { ok: true, saveDir: defaultSaveDir, saveDirLabel: defaultSaveDir };
  });

  safeHandle('config:openSaveDir', async () => {
    await fsp.mkdir(config.saveDir, { recursive: true });
    const err = await shell.openPath(config.saveDir);
    if (err) throw new Error('无法打开文件夹：' + err);
    return { ok: true };
  });

  safeHandle('devices:refresh', () => {
    if (discovery) discovery.discover();
    return { ok: true };
  });

  safeHandle('devices:connect', async (deviceId) => {
    const dev = devices.get(deviceId);
    if (!dev) throw new Error('设备已离线，请刷新后重试');
    await connectTo(dev.ip, dev.tcpPort || TEST_TCP_PORT, dev);
    return { ok: true };
  });

  safeHandle('devices:connectManual', async (ipInput) => {
    const ip = normalizeIp(String(ipInput || '').trim());
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('请输入正确的 IPv4 地址，例如 192.168.1.23');
    if (!isPrivateIPv4(ip)) throw new Error('仅支持同一局域网内的私有 IP 地址（如 192.168.x.x）');
    await connectTo(ip, TEST_TCP_PORT, { name: ip, platform: 'windows', ip, deviceId: '' });
    return { ok: true };
  });

  safeHandle('incoming:respond', async (requestId, accept) => {
    const res = await respondIncoming(requestId, accept === true);
    return Object.assign({ ok: true }, res);
  });

  safeHandle('session:disconnect', () => {
    disconnect();
    return { ok: true };
  });

  safeHandle('files:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择要发送的文件',
      buttonLabel: '加入待传输列表',
      properties: ['openFile', 'multiSelections']
    });
    if (result.canceled) return { ok: true, files: [] };
    const files = [];
    for (const p of result.filePaths) {
      try {
        const st = await fsp.stat(p);
        if (!st.isFile()) continue;
        files.push({ id: makeId('f'), name: path.basename(p), path: p, size: st.size });
      } catch (_) { /* 忽略无法访问的文件 */ }
    }
    return { ok: true, files };
  });

  safeHandle('files:inspectPaths', async (paths) => {
    if (!Array.isArray(paths)) return { ok: true, files: [], skipped: 0 };
    const files = [];
    let skipped = 0;
    for (const p of paths.slice(0, 500)) {
      if (typeof p !== 'string' || !p) { skipped++; continue; }
      try {
        const st = await fsp.stat(p);
        if (!st.isFile()) { skipped++; continue; }
        files.push({ id: makeId('f'), name: path.basename(p), path: p, size: st.size });
      } catch (_) { skipped++; }
    }
    return { ok: true, files, skipped: skipped + Math.max(0, paths.length - 500) };
  });

  safeHandle('transfer:start', async (files) => {
    const batchId = await startTransfer(files);
    return { ok: true, batchId };
  });

  safeHandle('transfer:cancel', () => {
    if (session) session.cancelOutgoing();
    return { ok: true };
  });

  safeHandle('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  safeHandle('window:toggleMaximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
  });
  safeHandle('window:close', () => { if (mainWindow) mainWindow.close(); });
}

// ===================== 启动 =====================

async function bootstrap() {
  await app.whenReady();
  defaultSaveDir = process.env.QINGNIAO_SAVE_DIR
    ? path.resolve(process.env.QINGNIAO_SAVE_DIR)
    : path.join(app.getPath('downloads'), APP_NAME);
  configStore = new ConfigStore(path.join(app.getPath('userData'), 'config.json'), defaultSaveDir);
  config = configStore.load();
  try {
    await fsp.mkdir(config.saveDir, { recursive: true });
    await fsp.access(config.saveDir, fs.constants.W_OK);
  } catch (_) {
    // 上次选择的目录不可用时，回到首次运行流程
    config = configStore.update({ saveDir: defaultSaveDir, configured: false });
  }
  storage = new NodeStorage(() => config.saveDir, () => config.saveDir);
  networkInfo = computeNetwork();
  localDevice = {
    deviceId: config.deviceId,
    name: process.env.QINGNIAO_DEVICE_NAME || os.hostname() || 'Windows 电脑',
    platform: 'windows',
    ip: networkInfo.primaryIp
  };
  Menu.setApplicationMenu(null);
  registerIpc();
  createWindow();
  startServer();
  startDiscovery();
  startTimers();
}

const gotLock = ALLOW_MULTI ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => bringToFront());
  app.on('before-quit', () => cleanup());
  app.on('window-all-closed', () => {
    cleanup();
    app.quit();
  });
  bootstrap().catch((err) => {
    dialog.showErrorBox(APP_NAME, '启动失败：' + ((err && err.message) || '未知错误'));
    app.quit();
  });
}
