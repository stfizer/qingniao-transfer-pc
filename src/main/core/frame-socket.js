'use strict';

const { MAX_HEADER_BYTES, MAX_FRAME_PAYLOAD } = require('./protocol');

const EMPTY = Buffer.alloc(0);

/**
 * 在 TCP 流上收发「JSON 头一行 + 可选二进制负载」的帧。
 * 同一时刻只允许一个读循环，写操作通过 sendChain 串行化并带背压。
 */
class FrameSocket {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this.closeReason = null;
    this.sendChain = Promise.resolve();
    this.lastReceived = Date.now();
    // 防止对端异常断开时出现未处理的 error 事件导致进程崩溃
    socket.on('error', () => {});
    try {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10000);
    } catch (_) { /* ignore */ }
  }

  get remoteAddress() {
    return this.socket.remoteAddress;
  }

  send(header, payload) {
    const body = payload && payload.length ? payload : EMPTY;
    const line = Buffer.from(JSON.stringify(Object.assign({}, header, { bytes: body.length })) + '\n', 'utf8');
    const task = this.sendChain.then(() => this._writeRaw(line, body));
    this.sendChain = task.catch(() => {});
    return task;
  }

  _writeRaw(line, body) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.destroyed || !this.socket.writable) {
        reject(new Error('连接已断开'));
        return;
      }
      let ok1;
      let ok2 = true;
      try {
        this.socket.cork();
        ok1 = this.socket.write(line);
        if (body.length) ok2 = this.socket.write(body);
        this.socket.uncork();
      } catch (err) {
        reject(err);
        return;
      }
      if (ok1 && ok2) {
        resolve();
        return;
      }
      const cleanup = () => {
        this.socket.removeListener('drain', onDrain);
        this.socket.removeListener('close', onClose);
        this.socket.removeListener('error', onClose);
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(new Error('连接已断开')); };
      this.socket.once('drain', onDrain);
      this.socket.once('close', onClose);
      this.socket.once('error', onClose);
    });
  }

  async *frames() {
    let buf = EMPTY;
    let need = -1;
    let header = null;
    for await (const chunk of this.socket) {
      this.lastReceived = Date.now();
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (true) {
        if (need < 0) {
          const nl = buf.indexOf(0x0a);
          if (nl < 0) {
            if (buf.length > MAX_HEADER_BYTES) throw new Error('协议错误：控制帧过长');
            break;
          }
          if (nl > MAX_HEADER_BYTES) throw new Error('协议错误：控制帧过长');
          const line = buf.subarray(0, nl).toString('utf8');
          buf = buf.subarray(nl + 1);
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch (_) {
            throw new Error('协议错误：无法解析控制帧');
          }
          if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
            throw new Error('协议错误：缺少帧类型');
          }
          const bytes = parsed.bytes == null ? 0 : parsed.bytes;
          if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_FRAME_PAYLOAD) {
            throw new Error('协议错误：负载长度非法');
          }
          header = parsed;
          need = bytes;
          if (need === 0) {
            yield { header, payload: EMPTY };
            need = -1;
            header = null;
            continue;
          }
        } else if (buf.length >= need) {
          const payload = buf.subarray(0, need);
          buf = buf.subarray(need);
          const h = header;
          header = null;
          need = -1;
          yield { header: h, payload };
        } else {
          break;
        }
      }
    }
  }

  end() {
    try {
      this.socket.end();
    } catch (_) { /* ignore */ }
  }

  destroy() {
    try {
      this.socket.destroy();
    } catch (_) { /* ignore */ }
  }
}

module.exports = { FrameSocket };
