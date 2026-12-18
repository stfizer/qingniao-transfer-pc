'use strict';

const EventEmitter = require('events');
const fsp = require('fs/promises');
const {
  CHUNK_SIZE, ACK_TIMEOUT_MS, HEARTBEAT_MS, DEAD_TIMEOUT_MS, makeId, sanitizeFilename
} = require('./protocol');

const PROGRESS_INTERVAL_MS = 100;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

/**
 * 一个已建立的连接。同一连接上支持双向同时发送/接收。
 * 控制帧与数据帧统一为「JSON 行 + bytes 指定的二进制负载」。
 */
class TransferSession extends EventEmitter {
  constructor(frameSocket, storage, options = {}) {
    super();
    this.fsock = frameSocket;
    this.storage = storage;
    this.chunkSize = options.chunkSize || CHUNK_SIZE;
    this.ackTimeoutMs = options.ackTimeoutMs || ACK_TIMEOUT_MS;
    this.heartbeatMs = options.heartbeatMs || HEARTBEAT_MS;
    this.deadTimeoutMs = options.deadTimeoutMs || DEAD_TIMEOUT_MS;
    this.closed = false;
    this.closeReason = null;
    this.outgoing = null;
    this.incoming = null;
    this.pendingAck = null;
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
  }

  start() {
    this._readLoop();
    this.heartbeatTimer = setInterval(() => {
      if (!this.closed) this.fsock.send({ type: 'ping' }).catch(() => {});
    }, this.heartbeatMs);
    this.watchdogTimer = setInterval(() => {
      if (!this.closed && Date.now() - this.fsock.lastReceived > this.deadTimeoutMs) {
        this.close('连接超时，对方可能已离线', { notifyPeer: false });
      }
    }, 3000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
  }

  async _readLoop() {
    let reason = '对方已断开连接';
    try {
      for await (const frame of this.fsock.frames()) {
        if (this.closed) break;
        await this._onFrame(frame.header, frame.payload);
        if (this.closed) break;
      }
    } catch (err) {
      if (!this.closed) reason = (err && err.message) || '连接异常';
    }
    if (!this.closed) this._finalizeClose(reason, false);
  }

  async _onFrame(header, payload) {
    switch (header.type) {
      case 'ping':
        this.fsock.send({ type: 'pong' }).catch(() => {});
        break;
      case 'pong':
        break;
      case 'bye':
        this._finalizeClose('对方已断开连接', false);
        break;
      case 'file_ack':
        this._resolveAck(header);
        break;
      case 'batch_start':
        this._onBatchStart(header);
        break;
      case 'file_start':
        await this._onFileStart(header);
        break;
      case 'file_chunk':
        await this._onFileChunk(header, payload);
        break;
      case 'file_end':
        await this._onFileEnd(header);
        break;
      case 'file_cancel':
        await this._onFileCancel(header);
        break;
      case 'batch_cancel':
        await this._onBatchCancel(header);
        break;
      case 'batch_end':
        this._onBatchEnd(header);
        break;
      default:
        throw new Error(`协议错误：未知帧 ${String(header.type).slice(0, 24)}`);
    }
  }

  // ===================== 发送 =====================

  sendBatch(files) {
    if (this.closed) throw new Error('连接已断开');
    if (this.outgoing) throw new Error('已有发送任务正在进行');
    if (!Array.isArray(files) || files.length === 0) throw new Error('没有待发送的文件');
    const normalized = files.map((f) => ({
      id: String(f.id),
      name: String(f.name || '未命名文件'),
      path: String(f.path),
      size: Number.isFinite(f.size) ? f.size : -1,
      status: 'pending',
      error: null,
      savedName: null,
      bytesSent: 0
    }));
    const allKnown = normalized.every((f) => f.size >= 0);
    const totalBytes = allKnown ? normalized.reduce((sum, f) => sum + f.size, 0) : -1;
    const batch = {
      batchId: makeId('batch'),
      files: normalized,
      totalBytes,
      startedAt: Date.now(),
      bytesDone: 0,
      filesDone: 0,
      current: null,
      cancelRequested: false,
      finished: false,
      lastEmit: 0
    };
    this.outgoing = batch;
    this.emit('send-start', {
      batchId: batch.batchId,
      filesTotal: normalized.length,
      totalBytes,
      startedAt: batch.startedAt,
      files: normalized.map((f) => ({ id: f.id, name: f.name, size: f.size }))
    });
    this._runOutgoing(batch).catch((err) => {
      this._rejectPendingAck(new Error('发送已中止'));
      this._finishOutgoing(batch, 'error', (err && err.message) || '发送失败');
    });
    return batch.batchId;
  }

  cancelOutgoing() {
    if (this.outgoing && !this.outgoing.finished) this.outgoing.cancelRequested = true;
  }

  _emitSend(batch, force) {
    const now = Date.now();
    if (!force && now - batch.lastEmit < PROGRESS_INTERVAL_MS) return;
    batch.lastEmit = now;
    this.emit('send-progress', {
      batchId: batch.batchId,
      filesTotal: batch.files.length,
      filesDone: batch.filesDone,
      bytesTotal: batch.totalBytes,
      bytesDone: batch.bytesDone,
      startedAt: batch.startedAt,
      currentFile: batch.current ? Object.assign({}, batch.current) : null
    });
  }

  _finishOutgoing(batch, status, error) {
    if (batch.finished) return;
    batch.finished = true;
    if (this.outgoing === batch) this.outgoing = null;
    const ok = batch.files.filter((f) => f.status === 'ok').length;
    const failed = batch.files.filter((f) => f.status === 'error').length;
    const cancelled = batch.files.filter((f) => f.status === 'cancelled').length;
    this.emit('send-complete', {
      batchId: batch.batchId,
      status,
      filesTotal: batch.files.length,
      ok,
      failed,
      cancelled,
      bytesTotal: batch.totalBytes,
      bytesDone: batch.bytesDone,
      elapsedMs: Math.max(0, Date.now() - batch.startedAt),
      error: error || null,
      files: batch.files.map((f) => ({
        id: f.id,
        name: f.name,
        size: f.size,
        status: f.status,
        error: f.error,
        savedName: f.savedName
      }))
    });
  }

  _expectAck(fileId) {
    if (this.pendingAck) {
      const prev = this.pendingAck;
      this.pendingAck = null;
      clearTimeout(prev.timer);
      prev.reject(new Error('内部错误：ACK 队列错乱'));
    }
    return new Promise((resolve, reject) => {
      const entry = { fileId, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        if (this.pendingAck === entry) {
          this.pendingAck = null;
          reject(new Error('等待接收方确认超时'));
        }
      }, this.ackTimeoutMs);
      this.pendingAck = entry;
    });
  }

  _resolveAck(header) {
    const pending = this.pendingAck;
    if (!pending) return;
    if (header.fileId !== pending.fileId) return;
    clearTimeout(pending.timer);
    this.pendingAck = null;
    pending.resolve(header);
  }

  _rejectPendingAck(err) {
    const pending = this.pendingAck;
    if (!pending) return;
    this.pendingAck = null;
    clearTimeout(pending.timer);
    pending.reject(err);
  }

  async _runOutgoing(batch) {
    const { batchId } = batch;
    await this.fsock.send({
      type: 'batch_start', batchId, count: batch.files.length, totalBytes: batch.totalBytes
    });
    let cancelledAny = false;
    let skippedAny = false;
    this._emitSend(batch, true);

    for (let i = 0; i < batch.files.length; i++) {
      if (batch.finished) return;
      const file = batch.files[i];
      if (batch.cancelRequested) {
        skippedAny = true;
        for (let j = i; j < batch.files.length; j++) {
          if (batch.files[j].status === 'pending') batch.files[j].status = 'cancelled';
        }
        break;
      }

      let handle = null;
      try {
        handle = await fsp.open(file.path, 'r');
      } catch (_) {
        file.status = 'error';
        file.error = '无法读取文件（可能已被移动或删除）';
        batch.filesDone++;
        this._emitSend(batch, true);
        continue;
      }

      let ackPromise = null;
      let fileCancelled = false;
      let readFailed = false;
      batch.current = { fileId: file.id, name: file.name, index: i, size: file.size, transferred: 0 };

      try {
        await this.fsock.send({
          type: 'file_start', batchId, fileId: file.id, index: i, name: file.name, size: file.size
        });
        ackPromise = this._expectAck(file.id);
        ackPromise.catch(() => {});
        let seq = 0;
        let fileSent = 0;

        while (true) {
          if (batch.cancelRequested) { fileCancelled = true; break; }
          const chunk = Buffer.allocUnsafe(this.chunkSize);
          let bytesRead = 0;
          try {
            ({ bytesRead } = await handle.read(chunk, 0, chunk.length, null));
          } catch (_) {
            readFailed = true;
            break;
          }
          if (!bytesRead) break;
          const payload = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
          await this.fsock.send({
            type: 'file_chunk', batchId, fileId: file.id, seq: seq++, offset: fileSent
          }, payload);
          fileSent += bytesRead;
          file.bytesSent = fileSent;
          batch.bytesDone += bytesRead;
          batch.current.transferred = fileSent;
          this._emitSend(batch, false);
          if (batch.cancelRequested) { fileCancelled = true; break; }
        }

        if (readFailed) {
          await this.fsock.send({ type: 'file_cancel', batchId, fileId: file.id, reason: 'error' });
          try { await ackPromise; } catch (_) { /* 连接断开时由外层处理 */ }
          if (this.closed) throw new Error('连接已断开');
          file.status = 'error';
          file.error = '读取文件失败';
        } else if (fileCancelled) {
          await this.fsock.send({ type: 'file_cancel', batchId, fileId: file.id, reason: 'cancelled' });
          try { await ackPromise; } catch (_) { if (this.closed) throw new Error('连接已断开'); }
          file.status = 'cancelled';
          cancelledAny = true;
        } else {
          await this.fsock.send({ type: 'file_end', batchId, fileId: file.id });
          const ack = await ackPromise;
          if (ack && ack.status === 'ok') {
            file.status = 'ok';
            file.savedName = ack.savedName || file.name;
          } else {
            file.status = 'error';
            file.error = (ack && ack.error) || '接收方保存失败';
          }
        }
      } finally {
        if (handle) {
          try { await handle.close(); } catch (_) { /* ignore */ }
        }
      }

      batch.filesDone++;
      batch.current = null;
      this._emitSend(batch, true);
      if (batch.finished) return;
    }

    if (batch.finished) return;
    if (cancelledAny || skippedAny) {
      await this.fsock.send({ type: 'batch_cancel', batchId });
      this._finishOutgoing(batch, 'cancelled');
    } else {
      await this.fsock.send({ type: 'batch_end', batchId });
      this._finishOutgoing(batch, 'complete');
    }
  }

  // ===================== 接收 =====================

  _emitReceive(inc, force) {
    const now = Date.now();
    if (!force && now - inc.lastEmit < PROGRESS_INTERVAL_MS) return;
    inc.lastEmit = now;
    this.emit('receive-progress', {
      batchId: inc.batchId,
      filesTotal: inc.filesTotal,
      filesDone: inc.filesDone,
      bytesTotal: inc.declaredTotal,
      bytesReceived: inc.bytesReceived,
      startedAt: inc.startedAt,
      currentFile: inc.current ? {
        fileId: inc.current.fileId,
        name: inc.current.name,
        index: inc.current.index,
        size: inc.current.size,
        transferred: inc.current.received
      } : null
    });
  }

  _finishIncoming(inc, status, error) {
    if (inc.finished) return;
    inc.finished = true;
    if (this.incoming === inc) this.incoming = null;
    const ok = inc.results.filter((r) => r.status === 'ok').length;
    const failed = inc.results.filter((r) => r.status === 'error').length;
    const cancelled = inc.results.filter((r) => r.status === 'cancelled').length;
    this.emit('receive-complete', {
      batchId: inc.batchId,
      status,
      filesTotal: inc.filesTotal,
      ok,
      failed,
      cancelled,
      bytesTotal: inc.declaredTotal,
      bytesReceived: inc.bytesReceived,
      elapsedMs: Math.max(0, Date.now() - inc.startedAt),
      error: error || null,
      files: inc.results.slice(),
      savedDir: this.storage.label()
    });
  }

  _requireIncoming(header) {
    const inc = this.incoming;
    if (!inc || inc.finished || inc.batchId !== header.batchId) {
      throw new Error('协议错误：接收批次不匹配');
    }
    return inc;
  }

  _onBatchStart(header) {
    if (!isNonEmptyString(header.batchId)) throw new Error('协议错误：批次号非法');
    if (this.incoming) throw new Error('协议错误：上一接收批次尚未结束');
    const totalBytes = Number.isFinite(header.totalBytes) ? header.totalBytes : -1;
    const inc = {
      batchId: header.batchId,
      filesTotal: Number.isInteger(header.count) && header.count >= 0 ? header.count : 0,
      declaredTotal: totalBytes,
      startedAt: Date.now(),
      bytesReceived: 0,
      filesDone: 0,
      current: null,
      results: [],
      finished: false,
      lastEmit: 0
    };
    this.incoming = inc;
    this.emit('receive-start', {
      batchId: inc.batchId,
      filesTotal: inc.filesTotal,
      totalBytes: inc.declaredTotal,
      startedAt: inc.startedAt,
      savedDir: this.storage.label()
    });
    this._emitReceive(inc, true);
  }

  async _onFileStart(header) {
    const inc = this._requireIncoming(header);
    if (!isNonEmptyString(header.fileId)) throw new Error('协议错误：文件编号非法');
    if (inc.current) throw new Error('协议错误：上一文件尚未结束');
    const rawName = String(header.name == null ? '' : header.name).slice(0, 512);
    const size = Number.isFinite(header.size) ? header.size : -1;
    const current = {
      fileId: header.fileId,
      rawName,
      name: sanitizeFilename(rawName),
      index: Number.isInteger(header.index) && header.index >= 0 ? header.index : inc.filesDone,
      size,
      received: 0,
      writer: null,
      failed: false,
      error: null
    };
    inc.current = current;
    try {
      current.writer = await this.storage.prepareFile(rawName);
      current.name = current.writer.savedName;
    } catch (err) {
      current.failed = true;
      current.error = '无法创建保存文件：' + ((err && err.message) || '未知错误');
    }
    if (this.closed || inc.finished) {
      if (current.writer) { try { await current.writer.abort(); } catch (_) { /* ignore */ } }
      return;
    }
    this._emitReceive(inc, true);
  }

  async _onFileChunk(header, payload) {
    const inc = this._requireIncoming(header);
    const cur = inc.current;
    if (!cur || cur.fileId !== header.fileId) throw new Error('协议错误：数据块与文件不匹配');
    cur.received += payload.length;
    inc.bytesReceived += payload.length;
    if (cur.writer && !cur.failed) {
      try {
        await cur.writer.write(payload);
      } catch (err) {
        cur.failed = true;
        cur.error = '写入文件失败：' + ((err && err.message) || '可能是存储空间不足');
        const writer = cur.writer;
        cur.writer = null;
        try { await writer.abort(); } catch (_) { /* ignore */ }
      }
    }
    if (this.closed || inc.finished) return;
    this._emitReceive(inc, false);
  }

  async _onFileEnd(header) {
    const inc = this._requireIncoming(header);
    const cur = inc.current;
    if (!cur || cur.fileId !== header.fileId) throw new Error('协议错误：文件结束帧不匹配');
    inc.current = null;
    let status = 'ok';
    let error = '';
    let savedName = cur.name;
    if (cur.failed) {
      status = 'error';
      error = cur.error || '保存文件失败';
      if (cur.writer) { try { await cur.writer.abort(); } catch (_) { /* ignore */ } }
    } else if (cur.writer) {
      try {
        await cur.writer.commit();
        savedName = cur.writer.savedName;
      } catch (err) {
        status = 'error';
        error = '保存文件失败：' + ((err && err.message) || '未知错误');
        try { await cur.writer.abort(); } catch (_) { /* ignore */ }
      }
    } else {
      status = 'error';
      error = '保存文件失败';
    }
    if (this.closed || inc.finished) return;
    inc.results.push({
      fileId: cur.fileId, name: cur.name, rawName: cur.rawName, size: cur.size,
      bytes: cur.received, status, savedName, error: error || null
    });
    inc.filesDone++;
    this._emitReceive(inc, true);
    try {
      await this.fsock.send({
        type: 'file_ack', batchId: inc.batchId, fileId: cur.fileId, status, savedName, error: error || ''
      });
    } catch (_) { /* 断开由读循环处理 */ }
  }

  async _onFileCancel(header) {
    const inc = this._requireIncoming(header);
    const cur = inc.current;
    if (!cur || cur.fileId !== header.fileId) throw new Error('协议错误：取消帧与文件不匹配');
    inc.current = null;
    if (cur.writer) { try { await cur.writer.abort(); } catch (_) { /* ignore */ } }
    const failed = header.reason === 'error';
    const status = failed ? 'error' : 'cancelled';
    inc.results.push({
      fileId: cur.fileId, name: cur.name, rawName: cur.rawName, size: cur.size,
      bytes: cur.received, status, savedName: null, error: failed ? '发送方读取文件失败' : null
    });
    inc.filesDone++;
    if (this.closed || inc.finished) return;
    this._emitReceive(inc, true);
    try {
      await this.fsock.send({
        type: 'file_ack', batchId: inc.batchId, fileId: cur.fileId, status,
        savedName: '', error: failed ? '发送方读取文件失败' : ''
      });
    } catch (_) { /* ignore */ }
  }

  async _onBatchCancel(header) {
    const inc = this.incoming;
    if (!inc || inc.finished || inc.batchId !== header.batchId) return;
    if (inc.current) {
      const cur = inc.current;
      inc.current = null;
      if (cur.writer) { try { await cur.writer.abort(); } catch (_) { /* ignore */ } }
      inc.results.push({
        fileId: cur.fileId, name: cur.name, rawName: cur.rawName, size: cur.size,
        bytes: cur.received, status: 'cancelled', savedName: null, error: null
      });
      inc.filesDone++;
    }
    this._finishIncoming(inc, 'cancelled');
  }

  _onBatchEnd(header) {
    const inc = this._requireIncoming(header);
    if (inc.current) throw new Error('协议错误：批次结束时仍有文件未关闭');
    this._finishIncoming(inc, 'complete');
  }

  // ===================== 关闭 =====================

  close(reason, options = {}) {
    const notifyPeer = options.notifyPeer !== false;
    if (this.closed) return;
    if (notifyPeer) {
      // 先发 bye，再关闭 socket；读循环稍后会退出
      const done = () => {
        try { this.fsock.end(); } catch (_) { /* ignore */ }
        setTimeout(() => this.fsock.destroy(), 150);
      };
      this.fsock.send({ type: 'bye', reason: reason || '' }).then(done, done);
    }
    this._finalizeClose(reason || '连接已断开', notifyPeer);
  }

  _finalizeClose(reason, notifyPeer) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
    this._rejectPendingAck(new Error('连接已断开'));

    const batch = this.outgoing;
    if (batch && !batch.finished) {
      for (const f of batch.files) {
        if (f.status === 'pending') f.status = 'error';
      }
      this._finishOutgoing(batch, 'error', reason);
    }
    const inc = this.incoming;
    if (inc && !inc.finished) {
      if (inc.current) {
        const cur = inc.current;
        inc.current = null;
        if (cur.writer) {
          cur.writer.abort().catch(() => {});
          cur.writer = null;
        }
      }
      this._finishIncoming(inc, 'interrupted', reason);
    }
    if (!notifyPeer) {
      // 对端已断开 / 读循环结束：确保本端句柄释放
      try { this.fsock.destroy(); } catch (_) { /* ignore */ }
    }
    this.emit('closed', { reason });
  }
}

module.exports = { TransferSession };
