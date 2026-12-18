(() => {
  'use strict';

  const api = window.qingniao;
  const $ = (id) => document.getElementById(id);

  const state = {
    ready: false,
    appName: '青鸟快传',
    version: '',
    configured: true,
    saveDir: '',
    defaultSaveDir: '',
    device: null,
    network: { hasLan: true, primaryIp: '', interfaces: [] },
    devices: [],
    session: { connected: false, peer: null, connecting: null },
    tcpPort: 0
  };

  let pending = [];
  let pendingBusy = false;
  let localConnectingId = null;
  let manualBusy = false;
  let dragDepth = 0;

  const transfers = { send: null, receive: null };
  const modalStack = [];
  let elapsedTimer = null;

  // ===================== 工具函数 =====================

  function h(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  function icon(href, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    if (className) svg.setAttribute('class', className);
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', href);
    svg.appendChild(use);
    return svg;
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '未知';
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx++;
    }
    const decimals = value >= 100 ? 0 : 1;
    return `${value.toFixed(decimals)} ${units[idx]}`;
  }

  function formatSpeed(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return '—';
    return `${formatBytes(bps)}/s`;
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    const hh = Math.floor(m / 60);
    if (hh > 0) return `${hh}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0.0 秒';
    if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`;
    const total = Math.round(ms / 1000);
    return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  }

  function platformLabel(platform) {
    if (platform === 'android') return 'Android 手机';
    if (platform === 'windows') return 'Windows 电脑';
    return '局域网设备';
  }

  function platformIcon(platform) {
    return platform === 'android' ? '#i-phone' : '#i-monitor';
  }

  function fileExt(name) {
    const base = String(name || '');
    const idx = base.lastIndexOf('.');
    if (idx <= 0 || idx === base.length - 1) return '';
    return base.slice(idx + 1).toLowerCase();
  }

  const EXT_CATEGORY = {
    image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'tif', 'tiff', 'ico', 'raw'],
    video: ['mp4', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm', 'm4v', '3gp', 'ts', 'rmvb'],
    audio: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'ape', 'opus'],
    doc: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'rtf', 'csv', 'epub', 'odt'],
    archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'apk', 'exe', 'msi', 'dmg'],
    code: ['js', 'ts', 'jsx', 'tsx', 'json', 'html', 'css', 'java', 'py', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'xml', 'yml', 'yaml', 'sh', 'bat', 'sql']
  };
  const EXT_TO_CATEGORY = {};
  for (const [cat, list] of Object.entries(EXT_CATEGORY)) {
    for (const ext of list) EXT_TO_CATEGORY[ext] = cat;
  }

  function fileBadge(name) {
    const ext = fileExt(name);
    const category = EXT_TO_CATEGORY[ext] || 'other';
    let text = ext ? ext.toUpperCase().slice(0, 4) : 'FILE';
    return { category, text };
  }

  function toast(message, type = 'info', duration = 3800) {
    const root = $('toastRoot');
    const el = h('div', `toast ${type}`);
    const iconHref = type === 'success' ? '#i-check' : (type === 'error' || type === 'warning') ? '#i-alert' : '#i-shield';
    el.appendChild(icon(iconHref));
    el.appendChild(h('span', '', message));
    root.appendChild(el);
    while (root.children.length > 4) root.removeChild(root.firstElementChild);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
    }, duration);
  }

  function isSending() {
    return pendingBusy || !!(transfers.send && transfers.send.phase === 'running');
  }

  function isTransferActive() {
    return !!((transfers.send && transfers.send.phase === 'running') || (transfers.receive && transfers.receive.phase === 'running'));
  }

  // ===================== 弹窗栈 =====================

  function renderModals() {
    const root = $('modalRoot');
    root.innerHTML = '';
    const top = modalStack[modalStack.length - 1];
    if (!top) {
      root.classList.remove('open');
      return;
    }
    root.classList.add('open');
    const overlay = h('div', 'modal-overlay');
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay && top.dismissible) popModal(top);
    });
    overlay.appendChild(top.el);
    root.appendChild(overlay);
  }

  function pushModal(modal) {
    modalStack.push(modal);
    renderModals();
  }

  function popModal(modal) {
    const idx = modal ? modalStack.indexOf(modal) : modalStack.length - 1;
    if (idx >= 0) modalStack.splice(idx, 1);
    renderModals();
  }

  function shortenPath(p, max = 34) {
    const value = String(p || '');
    if (value.length <= max) return value;
    const sep = value.includes('\\') ? '\\' : '/';
    const parts = value.split(sep).filter(Boolean);
    if (parts.length <= 3) return `${value.slice(0, 14)}…${value.slice(-14)}`;
    const head = parts[0];
    const tail = parts.slice(-2).join(sep);
    const result = `${head}${sep}…${sep}${tail}`;
    return result.length <= max + 4 ? result : `${head}${sep}…${sep}${parts[parts.length - 1]}`;
  }

  function updateSaveDirUI() {
    const dir = state.saveDir || state.defaultSaveDir || '';
    const el = $('saveDirText');
    el.textContent = dir ? shortenPath(dir) : '未设置';
    el.title = dir;
  }

  function updateNetBanner() {
    const show = state.ready && !(state.network && state.network.hasLan);
    $('netBanner').classList.toggle('hidden', !show);
    if (show) {
      $('netBannerText').textContent = '未检测到局域网连接，请先连接 Wi-Fi 或路由器；连接后会自动搜索附近设备。';
    }
  }

  // ===================== 首次运行 / 保存位置弹窗 =====================

  function openStorageModal(firstRun) {
    const modal = { el: h('div', 'modal-card wide'), type: 'storage', dismissible: !firstRun };
    const card = modal.el;
    const iconBox = h('div', 'modal-icon');
    iconBox.appendChild(icon('#i-folder'));
    card.appendChild(iconBox);
    card.appendChild(h('h3', 'modal-title', firstRun ? '选择接收文件的保存位置' : '接收文件保存位置'));
    card.appendChild(h('p', 'modal-desc', firstRun
      ? '首次使用需要先确定接收到的文件保存到哪里。之后可以随时在左侧点击保存位置进行修改。'
      : '对方发送过来的文件会保存到这个文件夹。修改后，新接收的文件会保存到新位置。'));

    const pathBox = h('div', 'path-box');
    pathBox.appendChild(h('div', 'path-label', firstRun ? '默认位置（推荐）' : '当前保存位置'));
    const pathValue = h('div', 'path-value', firstRun ? state.defaultSaveDir : (state.saveDir || state.defaultSaveDir));
    pathBox.appendChild(pathValue);
    card.appendChild(pathBox);
    card.appendChild(h('div', 'modal-note', '手机端默认保存到 Download/青鸟快传；电脑端默认保存到「下载/青鸟快传」。同名文件不会被覆盖。'));

    const errEl = h('div', 'modal-error');
    card.appendChild(errEl);

    const actions = h('div', 'modal-actions');
    const btnChoose = h('button', 'btn ghost');
    btnChoose.appendChild(icon('#i-folder'));
    btnChoose.appendChild(document.createTextNode('选择文件夹…'));
    const btnDefault = h('button', 'btn primary', '使用默认位置');
    if (firstRun) {
      actions.appendChild(btnDefault);
      actions.appendChild(btnChoose);
    } else {
      const btnCancel = h('button', 'btn ghost', '取消');
      btnCancel.addEventListener('click', () => popModal(modal));
      actions.appendChild(btnCancel);
      actions.appendChild(h('div', 'spacer'));
      actions.appendChild(btnChoose);
      actions.appendChild(btnDefault);
    }
    card.appendChild(actions);

    const setBusy = (busy) => {
      btnDefault.disabled = busy;
      btnChoose.disabled = busy;
      actions.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
    };

    const apply = async (mode) => {
      errEl.textContent = '';
      setBusy(true);
      try {
        const res = mode === 'default' ? await api.useDefaultSaveDir() : await api.chooseSaveDir();
        if (!res || !res.ok) {
          setBusy(false);
          errEl.textContent = (res && res.error) || '设置保存位置失败，请重试';
          return;
        }
        if (res.canceled) {
          setBusy(false);
          return;
        }
        state.saveDir = res.saveDir;
        state.configured = true;
        updateSaveDirUI();
        popModal(modal);
        toast(mode === 'default' ? '已使用默认保存位置' : '保存位置已更新', 'success', 2400);
      } catch (err) {
        setBusy(false);
        errEl.textContent = '设置保存位置失败：' + ((err && err.message) || '未知错误');
        console.error('apply save dir failed', err);
      }
    };

    btnDefault.addEventListener('click', () => apply('default'));
    btnChoose.addEventListener('click', () => apply('choose'));
    pushModal(modal);
  }

  // ===================== 连接请求弹窗 =====================

  function openIncomingModal(req) {
    if (modalStack.some((m) => m.type === 'incoming' && m.requestId === req.requestId)) return;
    const device = req.device || {};
    const modal = { el: h('div', 'modal-card'), type: 'incoming', requestId: req.requestId, dismissible: false };
    const card = modal.el;

    const top = h('div', 'incoming-top');
    const iconBox = h('div', 'modal-icon avatar');
    iconBox.appendChild(icon(platformIcon(device.platform)));
    top.appendChild(iconBox);
    const textBox = h('div', '');
    textBox.appendChild(h('div', 'eyebrow', '连接请求'));
    textBox.appendChild(h('div', 'incoming-name', `「${device.name || '未知设备'}」`));
    textBox.appendChild(h('div', 'incoming-meta', `${platformLabel(device.platform)} · ${device.ip || '局域网'}`));
    top.appendChild(textBox);
    top.style.display = 'flex';
    top.style.alignItems = 'center';
    top.style.gap = '13px';
    top.style.marginBottom = '4px';
    card.appendChild(top);

    card.appendChild(h('p', 'modal-desc', '对方请求连接到本机。接受后即可开始互传文件，你也可以向对方发送文件。'));
    card.appendChild(h('div', 'modal-note', '请确认这是你认识的设备。连接仅在同一局域网内建立，传输期间请保持两端应用在前台。'));

    const actions = h('div', 'modal-actions');
    const btnReject = h('button', 'btn ghost danger', '拒绝');
    const btnAccept = h('button', 'btn primary');
    btnAccept.appendChild(icon('#i-check'));
    btnAccept.appendChild(document.createTextNode('接受连接'));
    actions.appendChild(btnReject);
    actions.appendChild(btnAccept);
    card.appendChild(actions);

    const respond = async (accept) => {
      btnReject.disabled = true;
      btnAccept.disabled = true;
      const res = await api.respondIncoming(req.requestId, accept);
      if (!res.ok) {
        toast(res.error || '连接请求已失效', 'warning', 3000);
        popModal(modal);
        return;
      }
      popModal(modal);
      if (accept) toast('已接受连接请求', 'success', 2200);
    };
    btnReject.addEventListener('click', () => respond(false));
    btnAccept.addEventListener('click', () => respond(true));
    pushModal(modal);
  }

  // ===================== 确认发送弹窗 =====================

  function openConfirmSendModal() {
    if (!state.session.connected || !state.session.peer) return;
    if (!pending.length) return;
    if (isSending()) { toast('已有发送任务正在进行', 'warning'); return; }
    const peer = state.session.peer;
    const files = pending.slice();
    const total = files.reduce((sum, f) => sum + (Number.isFinite(f.size) ? f.size : 0), 0);

    const modal = { el: h('div', 'modal-card wide'), type: 'confirm-send', dismissible: true };
    const card = modal.el;
    const iconBox = h('div', 'modal-icon');
    iconBox.appendChild(icon('#i-send'));
    card.appendChild(iconBox);
    card.appendChild(h('h3', 'modal-title', '确认发送文件'));
    const desc = h('p', 'modal-desc');
    desc.appendChild(document.createTextNode('将向 '));
    const b1 = h('b', '', `「${peer.name}」`);
    desc.appendChild(b1);
    desc.appendChild(document.createTextNode(` 发送 ${files.length} 个文件，共 ${formatBytes(total)}。`));
    card.appendChild(desc);

    const list = h('div', 'confirm-files');
    files.slice(0, 5).forEach((f) => {
      const row = h('div', 'confirm-file-row');
      const badge = fileBadge(f.name);
      const badgeEl = h('span', `file-badge cat-${badge.category}`, badge.text);
      badgeEl.style.width = '26px';
      badgeEl.style.height = '26px';
      badgeEl.style.borderRadius = '7px';
      badgeEl.style.fontSize = '8px';
      row.appendChild(badgeEl);
      row.appendChild(h('span', 'cf-name', f.name));
      row.appendChild(h('span', 'cf-size', formatBytes(f.size)));
      list.appendChild(row);
    });
    if (files.length > 5) list.appendChild(h('div', 'confirm-more', `还有另外 ${files.length - 5} 个文件`));
    card.appendChild(list);
    card.appendChild(h('div', 'modal-note', '确认后立即开始传输，请保持两端应用在前台。接收端遇到同名文件不会覆盖，会自动重命名。'));

    const actions = h('div', 'modal-actions');
    const btnCancel = h('button', 'btn ghost', '取消');
    const btnConfirm = h('button', 'btn primary');
    btnConfirm.appendChild(icon('#i-send'));
    btnConfirm.appendChild(document.createTextNode('确认发送'));
    actions.appendChild(btnCancel);
    actions.appendChild(btnConfirm);
    card.appendChild(actions);

    btnCancel.addEventListener('click', () => popModal(modal));
    btnConfirm.addEventListener('click', () => {
      popModal(modal);
      doStartSend();
    });
    pushModal(modal);
  }

  function openGenericConfirm(opts) {
    const modal = { el: h('div', 'modal-card'), type: 'confirm', dismissible: true };
    const card = modal.el;
    const iconBox = h('div', 'modal-icon');
    iconBox.appendChild(icon(opts.icon || '#i-alert'));
    card.appendChild(iconBox);
    card.appendChild(h('h3', 'modal-title', opts.title));
    card.appendChild(h('p', 'modal-desc', opts.desc || ''));
    if (opts.note) card.appendChild(h('div', `modal-note${opts.warn ? ' warn' : ''}`, opts.note));
    const actions = h('div', 'modal-actions');
    const btnCancel = h('button', 'btn ghost', opts.cancelText || '取消');
    const btnOk = h('button', `btn ${opts.danger ? 'ghost danger' : 'primary'}`, opts.confirmText || '确定');
    btnCancel.addEventListener('click', () => popModal(modal));
    btnOk.addEventListener('click', () => {
      popModal(modal);
      if (opts.onConfirm) opts.onConfirm();
    });
    actions.appendChild(btnCancel);
    actions.appendChild(btnOk);
    card.appendChild(actions);
    pushModal(modal);
  }

  // ===================== 待传输列表 =====================

  function genId() {
    return `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function renderPending() {
    const connected = !!state.session.connected;
    const sending = isSending();
    const count = pending.length;
    const selectedCount = pending.filter((p) => p.selected).length;
    const totalSize = pending.reduce((sum, p) => sum + (Number.isFinite(p.size) ? p.size : 0), 0);

    $('pendingCount').textContent = String(count);
    $('pendingSize').textContent = formatBytes(totalSize);
    $('pendingSummary').textContent = selectedCount > 0 ? `${count} 个文件 · 已选 ${selectedCount}` : `${count} 个文件`;

    const selectAll = $('selectAll');
    selectAll.disabled = count === 0 || sending;
    selectAll.checked = count > 0 && selectedCount === count;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < count;

    $('deleteSelectedBtn').disabled = sending || selectedCount === 0;
    $('clearAllBtn').disabled = sending || count === 0;
    $('addFilesBtn').disabled = sending || !connected;
    $('addMoreBtn').disabled = sending || !connected;
    $('sendBtn').disabled = sending || !connected || count === 0;

    $('pendingEmpty').classList.toggle('hidden', count > 0);
    const list = $('pendingList');
    list.classList.toggle('hidden', count === 0);
    $('pendingCard').classList.toggle('sending', sending);

    const prevScroll = list.scrollTop;
    list.innerHTML = '';
    for (const item of pending) {
      const row = h('div', `pending-row${item.selected ? ' selected' : ''}`);

      const label = h('label', 'check-wrap');
      label.title = '选择此文件';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!item.selected;
      input.disabled = sending;
      input.addEventListener('change', () => {
        item.selected = input.checked;
        renderPending();
      });
      label.appendChild(input);
      label.appendChild(h('span', 'checkbox'));

      const badge = fileBadge(item.name);
      const badgeEl = h('div', `file-badge cat-${badge.category}`, badge.text);

      const info = h('div', 'file-info');
      const nameEl = h('div', 'file-name', item.name);
      nameEl.title = item.name;
      info.appendChild(nameEl);
      info.appendChild(h('div', 'file-meta', formatBytes(item.size)));

      const del = h('button', 'row-delete');
      del.title = '从待传输列表移除';
      del.disabled = sending;
      del.appendChild(icon('#i-trash'));
      del.addEventListener('click', () => {
        if (isSending()) return;
        pending = pending.filter((p) => p.id !== item.id);
        renderPending();
      });

      row.appendChild(label);
      row.appendChild(badgeEl);
      row.appendChild(info);
      row.appendChild(del);
      list.appendChild(row);
    }
    list.scrollTop = prevScroll;
  }

  function addFiles(files) {
    if (!files || !files.length) return;
    if (isSending()) {
      toast('正在传输文件，请等待完成或取消后再添加', 'warning');
      return;
    }
    const existing = new Set(pending.map((p) => p.path));
    let added = 0;
    let dup = 0;
    for (const f of files) {
      if (!f || !f.path) continue;
      if (existing.has(f.path)) { dup++; continue; }
      existing.add(f.path);
      pending.push({
        id: f.id || genId(),
        name: f.name || f.path.split(/[\\/]/).pop() || '未命名文件',
        path: f.path,
        size: Number.isFinite(f.size) ? f.size : 0,
        selected: false
      });
      added++;
    }
    renderPending();
    if (added > 0 && dup > 0) toast(`已添加 ${added} 个文件，跳过 ${dup} 个重复文件`, 'info', 2600);
    else if (added === 0 && dup > 0) toast('这些文件已经在待传输列表中', 'info', 2400);
  }

  async function pickAndAdd() {
    if (!state.session.connected) return;
    if (isSending()) { toast('正在传输文件，请等待完成或取消后再添加', 'warning'); return; }
    const res = await api.pickFiles();
    if (!res.ok) { toast(res.error || '选择文件失败', 'error'); return; }
    addFiles(res.files || []);
  }

  async function handleDroppedPaths(paths) {
    if (!paths.length) return;
    if (isSending()) { toast('正在传输文件，请等待完成或取消后再添加', 'warning'); return; }
    const res = await api.inspectPaths(paths);
    if (!res.ok) { toast(res.error || '读取拖入的文件失败', 'error'); return; }
    if (res.files && res.files.length) addFiles(res.files);
    if (res.skipped > 0) toast(`已忽略 ${res.skipped} 个文件夹或无法读取的项目`, 'info', 2600);
  }

  async function doStartSend() {
    if (!state.session.connected || pending.length === 0) return;
    if (isSending()) { toast('已有发送任务正在进行', 'warning'); return; }
    pendingBusy = true;
    renderPending();
    const files = pending.map((f) => ({ id: f.id, path: f.path, name: f.name }));
    const res = await api.startTransfer(files);
    if (!res.ok) {
      pendingBusy = false;
      renderPending();
      toast(res.error || '无法开始传输', 'error', 4200);
    }
  }

  function deleteSelected() {
    if (isSending()) return;
    const n = pending.filter((p) => p.selected).length;
    if (!n) return;
    pending = pending.filter((p) => !p.selected);
    renderPending();
    toast(`已从列表删除 ${n} 个文件`, 'info', 2000);
  }

  function clearAll() {
    if (isSending()) return;
    const n = pending.length;
    if (!n) return;
    pending = [];
    renderPending();
    toast(`已清空 ${n} 个待传输文件`, 'info', 2000);
  }

  // ===================== 传输面板 =====================

  function panelTitleState(st) {
    if (st.direction === 'send') {
      if (st.phase === 'running') return { title: '正在发送', cls: '' };
      if (st.status === 'complete') return st.failed > 0 ? { title: '发送完成（部分失败）', cls: 'done warn' } : { title: '发送完成', cls: 'done' };
      if (st.status === 'cancelled') return { title: '已取消发送', cls: 'done cancelled' };
      return { title: '发送中断', cls: 'done error' };
    }
    if (st.phase === 'running') return { title: '正在接收', cls: '' };
    if (st.status === 'complete') return st.failed > 0 ? { title: '接收完成（部分失败）', cls: 'done warn' } : { title: '接收完成', cls: 'done' };
    if (st.status === 'cancelled') return { title: '接收已取消', cls: 'done cancelled' };
    return { title: '接收中断', cls: 'done interrupted' };
  }

  function buildTransferPanel(st) {
    const root = h('div', 'transfer-panel');
    root.dataset.direction = st.direction;
    root.innerHTML = `
      <div class="tp-head">
        <div class="tp-icon ${st.direction}"><svg><use href="#i-${st.direction === 'send' ? 'arrow-up' : 'arrow-down'}"/></svg></div>
        <div class="tp-title"><strong class="tp-title-text"></strong><span class="tp-sub"></span></div>
        <button class="tp-close hidden" title="关闭"><svg><use href="#i-close"/></svg></button>
      </div>
      <div class="tp-progress"><div class="tp-fill"></div></div>
      <div class="tp-stats">
        <div class="tp-stat"><span>进度</span><strong class="st-percent">0%</strong></div>
        <div class="tp-stat"><span>速度</span><strong class="st-speed speed">—</strong></div>
        <div class="tp-stat"><span>已传输</span><strong class="st-bytes">0 B</strong></div>
        <div class="tp-stat"><span>用时</span><strong class="st-elapsed">00:00</strong></div>
      </div>
      <div class="tp-foot">
        <span class="tp-file"></span>
        <div class="tp-actions"></div>
      </div>`;
    const refs = {
      root,
      title: root.querySelector('.tp-title-text'),
      sub: root.querySelector('.tp-sub'),
      bar: root.querySelector('.tp-fill'),
      percent: root.querySelector('.st-percent'),
      speed: root.querySelector('.st-speed'),
      bytes: root.querySelector('.st-bytes'),
      elapsed: root.querySelector('.st-elapsed'),
      file: root.querySelector('.tp-file'),
      actions: root.querySelector('.tp-actions'),
      close: root.querySelector('.tp-close')
    };
    st.refs = refs;
    refs.close.addEventListener('click', () => {
      if (st.phase === 'running') return;
      removeTransferPanel(st.direction, st.batchId);
    });
    return root;
  }

  function removeTransferPanel(direction, batchId) {
    const st = transfers[direction];
    if (!st || (batchId && st.batchId !== batchId)) return;
    if (st.refs && st.refs.root && st.refs.root.parentNode) st.refs.root.parentNode.removeChild(st.refs.root);
    transfers[direction] = null;
    ensureElapsedTimer();
  }

  function clearTransfers() {
    for (const dir of ['send', 'receive']) {
      const st = transfers[dir];
      if (st && st.refs && st.refs.root && st.refs.root.parentNode) st.refs.root.parentNode.removeChild(st.refs.root);
      transfers[dir] = null;
    }
    pendingBusy = false;
    ensureElapsedTimer();
  }

  function setPanelActions(st) {
    const r = st.refs;
    if (!r) return;
    r.actions.innerHTML = '';
    r.close.classList.toggle('hidden', st.phase === 'running');
    if (st.phase === 'running' && st.direction === 'send') {
      const btn = h('button', 'btn cancel-btn', '取消传输');
      btn.addEventListener('click', async () => {
        if (st.phase !== 'running' || btn.disabled) return;
        btn.disabled = true;
        btn.textContent = '正在取消…';
        const res = await api.cancelTransfer();
        if (!res.ok) {
          btn.disabled = false;
          btn.textContent = '取消传输';
          toast(res.error || '取消失败', 'error');
        }
      });
      r.actions.appendChild(btn);
    } else if (st.phase === 'done' && st.direction === 'receive' && st.ok > 0) {
      const btn = h('button', 'btn ghost open-folder');
      btn.appendChild(icon('#i-folder'));
      btn.appendChild(document.createTextNode('打开文件夹'));
      btn.addEventListener('click', async () => {
        const res = await api.openSaveDir();
        if (!res.ok) toast(res.error || '无法打开文件夹', 'error');
      });
      r.actions.appendChild(btn);
    }
  }

  function updateTransferPanel(st) {
    const r = st.refs;
    if (!r) return;
    const ts = panelTitleState(st);
    r.root.className = `transfer-panel ${ts.cls}`.trim();
    r.title.textContent = ts.title;

    const peerName = (state.session.peer && state.session.peer.name) || '对方';
    const totalKnown = Number.isFinite(st.bytesTotal) && st.bytesTotal >= 0;
    const completeAllOk = st.phase === 'done' && st.status === 'complete' && st.failed === 0 && st.cancelled === 0;
    let ratio = null;
    if (completeAllOk) ratio = 1;
    else if (totalKnown && st.bytesTotal > 0) ratio = Math.max(0, Math.min(1, st.bytesDone / st.bytesTotal));
    else if (totalKnown && st.bytesTotal === 0 && st.phase === 'done' && st.status === 'complete') ratio = 1;

    if (st.phase === 'running' && ratio === null) {
      r.bar.classList.add('indeterminate');
      r.bar.style.width = '';
      r.percent.textContent = '—';
    } else {
      r.bar.classList.remove('indeterminate');
      const pct = ratio === null ? 0 : ratio;
      r.bar.style.width = `${Math.round(pct * 100)}%`;
      r.percent.textContent = ratio === null ? '—' : `${Math.floor(pct * 100)}%`;
    }

    if (st.phase === 'running') {
      r.speed.textContent = formatSpeed(st.speedBps);
      r.elapsed.textContent = formatTime(Date.now() - st.startedAt);
    } else {
      const avg = st.elapsedMs > 0 && st.bytesDone > 0 ? st.bytesDone / (st.elapsedMs / 1000) : 0;
      r.speed.textContent = formatSpeed(avg);
      r.elapsed.textContent = formatTime(st.elapsedMs);
    }
    r.bytes.textContent = totalKnown ? `${formatBytes(st.bytesDone)} / ${formatBytes(st.bytesTotal)}` : formatBytes(st.bytesDone);

    const totalText = totalKnown ? ` · 共 ${formatBytes(st.bytesTotal)}` : '';
    if (st.phase === 'running') {
      r.sub.textContent = st.direction === 'send'
        ? `向「${peerName}」发送 ${st.filesTotal} 个文件${totalText}`
        : `来自「${peerName}」的 ${st.filesTotal} 个文件${totalText}`;
      if (st.currentFile) {
        const idx = Math.min(st.filesTotal, (st.currentFile.index || 0) + 1);
        const verb = st.direction === 'send' ? '发送' : '接收';
        r.file.innerHTML = '';
        r.file.appendChild(document.createTextNode(`正在${verb}：`));
        const b = h('b', '', st.currentFile.name);
        r.file.appendChild(b);
        r.file.appendChild(document.createTextNode(`（${idx}/${st.filesTotal}）· ${formatBytes(st.currentFile.transferred || 0)}`));
      } else {
        r.file.textContent = '正在准备…';
      }
    } else {
      r.sub.textContent = st.direction === 'send'
        ? `向「${peerName}」发送 ${st.filesTotal} 个文件${totalText}`
        : `来自「${peerName}」的 ${st.filesTotal} 个文件${totalText}`;
      let summary = '';
      const parts = [];
      if (st.ok > 0) parts.push(`成功 ${st.ok} 个`);
      if (st.failed > 0) parts.push(`失败 ${st.failed} 个`);
      if (st.cancelled > 0) parts.push(`取消 ${st.cancelled} 个`);
      if (st.direction === 'send') {
        if (st.status === 'complete') {
          summary = `${parts.join(' · ') || '没有发送文件'} · 用时 ${formatDuration(st.elapsedMs)}`;
        } else if (st.status === 'cancelled') {
          summary = `${parts.join(' · ') || '已取消'} · 未完成的文件已保留在待传输列表`;
        } else {
          summary = `${st.error || '连接异常'}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
        }
      } else {
        const saved = st.savedDir ? `已保存到 ${st.savedDir}` : '';
        if (st.status === 'complete') {
          summary = `${parts.join(' · ') || '没有接收文件'}${saved ? ' · ' + saved : ''}`;
        } else if (st.status === 'cancelled') {
          summary = `${parts.length ? parts.join(' · ') + ' · ' : ''}对方取消了发送，未完成的文件已清理`;
        } else {
          summary = `${st.error || '连接异常'}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
        }
      }
      r.file.textContent = summary;
      r.file.title = summary;
    }
  }

  function ensureElapsedTimer() {
    const running = (transfers.send && transfers.send.phase === 'running') || (transfers.receive && transfers.receive.phase === 'running');
    if (running && !elapsedTimer) {
      elapsedTimer = setInterval(() => {
        for (const dir of ['send', 'receive']) {
          const st = transfers[dir];
          if (st && st.phase === 'running' && st.refs) {
            st.refs.elapsed.textContent = formatTime(Date.now() - st.startedAt);
          }
        }
      }, 500);
    } else if (!running && elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function handleTransfer(ev) {
    const dir = ev && ev.direction;
    if (dir !== 'send' && dir !== 'receive') return;

    if (ev.event === 'start') {
      const old = transfers[dir];
      if (old && old.refs && old.refs.root && old.refs.root.parentNode) old.refs.root.parentNode.removeChild(old.refs.root);
      const st = {
        direction: dir,
        batchId: ev.batchId,
        phase: 'running',
        status: 'running',
        filesTotal: ev.filesTotal || 0,
        filesDone: 0,
        bytesTotal: Number.isFinite(ev.totalBytes) ? ev.totalBytes : -1,
        bytesDone: 0,
        startedAt: ev.startedAt || Date.now(),
        elapsedMs: 0,
        currentFile: null,
        speedBps: 0,
        lastBytes: 0,
        lastAt: Date.now(),
        files: [],
        savedDir: ev.savedDir || state.saveDir,
        error: null,
        ok: 0,
        failed: 0,
        cancelled: 0,
        refs: null
      };
      transfers[dir] = st;
      const panel = buildTransferPanel(st);
      $('transferPanels').appendChild(panel);
      setPanelActions(st);
      updateTransferPanel(st);
      if (dir === 'send') { pendingBusy = true; renderPending(); }
      ensureElapsedTimer();
      return;
    }

    const st = transfers[dir];
    if (!st || st.batchId !== ev.batchId) return;

    if (ev.event === 'progress') {
      if (st.phase !== 'running') return;
      st.filesTotal = ev.filesTotal;
      st.filesDone = ev.filesDone;
      st.currentFile = ev.currentFile || null;
      st.bytesDone = (dir === 'send' ? ev.bytesDone : ev.bytesReceived) || 0;
      if (Number.isFinite(ev.bytesTotal)) st.bytesTotal = ev.bytesTotal;
      const now = Date.now();
      const dt = now - st.lastAt;
      if (dt >= 30) {
        const inst = Math.max(0, (st.bytesDone - st.lastBytes) * 1000 / dt);
        st.speedBps = st.speedBps > 0 ? st.speedBps * 0.6 + inst * 0.4 : inst;
        st.lastBytes = st.bytesDone;
        st.lastAt = now;
      }
      updateTransferPanel(st);
      return;
    }

    if (ev.event === 'complete') {
      st.phase = 'done';
      st.status = ev.status;
      st.filesTotal = ev.filesTotal || st.filesTotal;
      st.filesDone = st.filesTotal;
      st.currentFile = null;
      if (Number.isFinite(ev.bytesTotal)) st.bytesTotal = ev.bytesTotal;
      st.bytesDone = (dir === 'send' ? ev.bytesDone : ev.bytesReceived) || 0;
      st.elapsedMs = Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : Math.max(0, Date.now() - st.startedAt);
      st.error = ev.error || null;
      st.ok = ev.ok || 0;
      st.failed = ev.failed || 0;
      st.cancelled = ev.cancelled || 0;
      st.files = ev.files || [];
      st.savedDir = ev.savedDir || st.savedDir;
      updateTransferPanel(st);
      setPanelActions(st);

      if (dir === 'send') {
        pendingBusy = false;
        const okIds = new Set(st.files.filter((f) => f.status === 'ok').map((f) => f.id));
        if (okIds.size > 0) pending = pending.filter((p) => !okIds.has(p.id));
        renderPending();
        if (st.status === 'complete') {
          if (st.failed > 0) toast(`发送完成：成功 ${st.ok} 个，失败 ${st.failed} 个`, 'warning', 4400);
          else toast(`已发送 ${st.ok} 个文件，用时 ${formatDuration(st.elapsedMs)}`, 'success', 3600);
        } else if (st.status === 'cancelled') {
          toast(`已取消发送，${st.ok} 个已完成，其余文件保留在待传输列表`, 'info', 3600);
        } else {
          toast(`发送中断：${st.error || '连接异常'}`, 'error', 4400);
        }
      } else {
        if (st.status === 'complete') {
          if (st.failed > 0) toast(`接收完成：成功 ${st.ok} 个，失败 ${st.failed} 个，保存到 ${st.savedDir}`, 'warning', 4600);
          else toast(`已接收 ${st.ok} 个文件，保存到 ${st.savedDir}`, 'success', 3800);
        } else if (st.status === 'cancelled') {
          toast('对方取消了发送，未完成的文件已清理', 'info', 3600);
        } else {
          toast(`接收中断：${st.error || '连接异常'}`, 'error', 4400);
        }
      }
      ensureElapsedTimer();
    }
  }

  // ===================== 设备与连接 =====================

  function updateHeader() {
    const box = $('titleStatus');
    const text = $('titleStatusText');
    box.classList.remove('connecting', 'connected');
    const s = state.session;
    if (s.connected && s.peer) {
      box.classList.add('connected');
      text.textContent = `已连接 · ${s.peer.name}`;
    } else if (s.connecting) {
      box.classList.add('connecting');
      const c = s.connecting;
      text.textContent = `等待 ${(c.device && c.device.name) || c.ip || '对方'} 接受…`;
    } else {
      text.textContent = '未连接';
    }
  }

  function updateManualUI() {
    const input = $('manualIp');
    const btn = $('manualConnectBtn');
    const s = state.session;
    const busy = s.connected || !!s.connecting || manualBusy;
    input.disabled = busy;
    btn.disabled = busy;
    if (s.connecting) btn.textContent = '等待接受…';
    else if (manualBusy) btn.textContent = '连接中…';
    else btn.textContent = '连接';
  }

  function renderDevices() {
    const list = $('deviceList');
    const empty = $('deviceEmpty');
    const devices = state.devices || [];
    const s = state.session;
    const connecting = s.connecting || (localConnectingId ? { device: { deviceId: localConnectingId }, ip: '' } : null);
    empty.classList.toggle('hidden', devices.length > 0);
    list.innerHTML = '';

    for (const d of devices) {
      const row = h('div', 'device-item');
      const avatar = h('div', 'device-avatar');
      avatar.appendChild(icon(platformIcon(d.platform)));
      const info = h('div', 'device-info');
      const nameEl = h('div', 'device-name', d.name || '未命名设备');
      nameEl.title = d.name || '';
      info.appendChild(nameEl);
      info.appendChild(h('div', 'device-meta', `${platformLabel(d.platform)} · ${d.ip}`));

      const btn = h('button', 'btn small device-btn');
      const isPeer = s.connected && s.peer && (s.peer.deviceId === d.deviceId || (s.peer.ip === d.ip && s.peer.name === d.name));
      if (s.connected) {
        if (isPeer) {
          btn.textContent = '已连接';
          btn.classList.add('connected-state');
          btn.disabled = true;
        } else {
          btn.textContent = '连接';
          btn.disabled = true;
        }
      } else if (connecting) {
        const isTarget = connecting.device && (connecting.device.deviceId === d.deviceId || (connecting.ip && connecting.ip === d.ip));
        if (isTarget) {
          btn.title = '等待对方接受连接请求';
          btn.appendChild(h('span', 'spinner'));
          btn.appendChild(document.createTextNode('等待'));
        } else {
          btn.textContent = '连接';
        }
        btn.disabled = true;
      } else {
        btn.textContent = '连接';
        btn.addEventListener('click', () => onConnectDevice(d));
      }
      row.appendChild(avatar);
      row.appendChild(info);
      row.appendChild(btn);
      list.appendChild(row);
    }
  }

  async function onConnectDevice(d) {
    if (state.session.connected || state.session.connecting || localConnectingId) return;
    localConnectingId = d.deviceId;
    renderDevices();
    const res = await api.connectDevice(d.deviceId);
    localConnectingId = null;
    renderDevices();
    if (!res.ok && res.error !== '已取消连接') {
      toast(res.error || '连接失败', 'error', 4400);
    }
  }

  async function onManualConnect() {
    const input = $('manualIp');
    const ip = input.value.trim();
    if (!ip) {
      toast('请输入对方设备的 IP 地址', 'warning');
      input.focus();
      return;
    }
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.split('.').some((n) => Number(n) > 255 || n.length > 3)) {
      toast('IP 地址格式不正确，例如 192.168.1.23', 'warning');
      input.focus();
      return;
    }
    if (state.session.connected || state.session.connecting || manualBusy) return;
    manualBusy = true;
    updateManualUI();
    const res = await api.connectManual(ip);
    manualBusy = false;
    updateManualUI();
    if (!res.ok) {
      if (res.error !== '已取消连接') toast(res.error || '连接失败', 'error', 4400);
    } else {
      input.value = '';
    }
  }

  function requestDisconnect() {
    const s = state.session;
    if (s.connecting) {
      api.disconnect();
      return;
    }
    if (!s.connected) return;
    if (!isTransferActive()) {
      api.disconnect();
      return;
    }
    openGenericConfirm({
      title: '正在传输文件，确定断开连接？',
      desc: '断开连接会立即中断正在进行的传输，未完成的文件会被清理；待传输列表中的文件会保留。',
      confirmText: '断开连接',
      cancelText: '继续传输',
      danger: true,
      icon: '#i-alert',
      onConfirm: () => api.disconnect()
    });
  }

  function showConnectedView(peer) {
    $('disconnectedView').classList.add('hidden');
    $('connectedView').classList.remove('hidden');
    $('peerName').textContent = peer.name || '对方设备';
    $('peerName').title = peer.name || '';
    $('peerMeta').textContent = `${platformLabel(peer.platform)} · ${peer.ip || '局域网'}`;
    $('peerIconUse').setAttribute('href', platformIcon(peer.platform));
    updateSaveDirUI();
  }

  function showWelcomeView() {
    $('connectedView').classList.add('hidden');
    $('disconnectedView').classList.remove('hidden');
  }

  function handleSession(snap, initial) {
    const prev = state.session || { connected: false, peer: null, connecting: null };
    const wasConnected = !!prev.connected;
    const wasConnecting = !!prev.connecting;
    state.session = snap || { connected: false, peer: null, connecting: null };
    updateHeader();
    updateManualUI();
    renderDevices();

    if (state.session.connected) {
      const peer = state.session.peer || { name: '对方设备', platform: 'windows', ip: '' };
      showConnectedView(peer);
      if (!initial && !wasConnected && wasConnecting) {
        toast(`已连接到「${peer.name}」`, 'success', 2600);
      }
    } else {
      if (wasConnected) {
        clearTransfers();
        showWelcomeView();
      } else if (!initial) {
        showWelcomeView();
      }
      if (!initial && state.session.connecting && !wasConnecting) {
        const c = state.session.connecting;
        toast(`已向「${(c.device && c.device.name) || c.ip}」发送连接请求，等待对方接受…`, 'info', 3200);
      }
    }
    renderPending();
  }

  function handleDisconnected(info) {
    if (!info) return;
    const reason = info.reason || '连接已断开';
    if (reason === '已断开连接') {
      toast('已断开连接', 'info', 2200);
    } else if (info.peer && info.peer.name) {
      toast(`与「${info.peer.name}」的连接已断开：${reason}`, 'warning', 4400);
    } else {
      toast(reason, 'warning', 3800);
    }
  }

  // ===================== 事件绑定 =====================

  function hasFiles(e) {
    if (!e.dataTransfer) return false;
    const types = e.dataTransfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) {
      if (types[i] === 'Files') return true;
    }
    return false;
  }

  function bindEvents() {
    $('btnMinimize').addEventListener('click', () => api.windowMinimize());
    $('btnMaximize').addEventListener('click', () => api.windowToggleMaximize());
    $('btnClose').addEventListener('click', () => {
      if (isTransferActive()) {
        openGenericConfirm({
          title: '正在传输文件，确定关闭软件？',
          desc: '关闭软件会中断正在进行的传输，未完成的文件会被清理。',
          confirmText: '关闭软件',
          cancelText: '继续传输',
          danger: true,
          icon: '#i-alert',
          onConfirm: () => api.windowClose()
        });
      } else {
        api.windowClose();
      }
    });
    $('titlebar').addEventListener('dblclick', (e) => {
      if (e.target.closest('.window-controls')) return;
      api.windowToggleMaximize();
    });

    $('refreshBtn').addEventListener('click', () => {
      const btn = $('refreshBtn');
      btn.classList.add('spinning');
      api.refreshDevices();
      setTimeout(() => btn.classList.remove('spinning'), 800);
    });

    $('manualConnectBtn').addEventListener('click', onManualConnect);
    $('manualIp').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') onManualConnect();
    });

    $('saveLocationBtn').addEventListener('click', () => openStorageModal(false));
    $('disconnectBtn').addEventListener('click', requestDisconnect);

    $('addFilesBtn').addEventListener('click', pickAndAdd);
    $('addMoreBtn').addEventListener('click', pickAndAdd);
    $('sendBtn').addEventListener('click', openConfirmSendModal);
    $('deleteSelectedBtn').addEventListener('click', deleteSelected);
    $('clearAllBtn').addEventListener('click', clearAll);
    $('selectAll').addEventListener('change', () => {
      if (isSending()) return;
      const checked = $('selectAll').checked;
      pending.forEach((p) => { p.selected = checked; });
      renderPending();
    });

    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (!state.session.connected) return;
      dragDepth++;
      $('pendingCard').classList.add('dragging');
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = state.session.connected ? 'copy' : 'none'; } catch (_) { /* ignore */ }
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('pendingCard').classList.remove('dragging');
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('pendingCard').classList.remove('dragging');
      if (!state.session.connected) {
        toast('请先连接设备再添加文件', 'warning');
        return;
      }
      const files = Array.from(e.dataTransfer.files || []);
      const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
      if (!paths.length) {
        toast('无法读取拖入的文件路径，请点击“选择文件”添加', 'warning');
        return;
      }
      handleDroppedPaths(paths);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalStack.length > 0) {
        const top = modalStack[modalStack.length - 1];
        if (top.dismissible) popModal(top);
      }
    });
  }

  function subscribe() {
    api.onDevices((list) => {
      state.devices = Array.isArray(list) ? list : [];
      renderDevices();
    });
    api.onSession((snap) => handleSession(snap, false));
    api.onDisconnected(handleDisconnected);
    api.onTransfer(handleTransfer);
    api.onConfig((cfg) => {
      state.configured = !!cfg.configured;
      state.saveDir = cfg.saveDir;
      updateSaveDirUI();
    });
    api.onNetwork((net) => {
      state.network = net;
      if (state.device) state.device.ip = net.primaryIp;
      $('myIp').textContent = net.hasLan ? (net.primaryIp || '—') : '未连接局域网';
      updateNetBanner();
    });
    api.onIncomingRequest((req) => openIncomingModal(req));
    api.onIncomingCancelled((info) => {
      const modal = modalStack.find((m) => m.type === 'incoming' && m.requestId === info.requestId);
      if (modal) {
        popModal(modal);
        toast(info.reason || '连接请求已取消', 'warning', 3200);
      }
    });
    api.onError((err) => {
      if (err && err.message) toast(err.message, 'error', 6500);
    });
  }

  async function init() {
    bindEvents();
    const res = await api.getState();
    if (!res || !res.ok) {
      toast(`初始化失败：${(res && res.error) || '无法读取应用状态'}`, 'error', 8000);
      return;
    }
    const s = res.state;
    state.ready = true;
    state.appName = s.appName || '青鸟快传';
    state.version = s.version || '';
    state.configured = !!s.configured;
    state.saveDir = s.saveDir || '';
    state.defaultSaveDir = s.defaultSaveDir || '';
    state.device = s.device || null;
    state.network = s.network || { hasLan: false, primaryIp: '', interfaces: [] };
    state.devices = Array.isArray(s.devices) ? s.devices : [];
    state.tcpPort = s.tcpPort || 0;

    if (state.device) {
      $('myName').textContent = state.device.name || 'Windows 电脑';
      $('myName').title = state.device.name || '';
    }
    $('myIp').textContent = state.network.hasLan ? (state.network.primaryIp || '—') : '未连接局域网';
    updateSaveDirUI();
    updateNetBanner();

    state.session = s.session || { connected: false, peer: null, connecting: null };
    handleSession(state.session, true);
    subscribe();
    if (!state.configured) openStorageModal(true);
    api.refreshDevices();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
