'use strict';

const net = require('net');
const { MAX_HEADER_BYTES, MAX_FRAME_PAYLOAD } = require('./core/protocol');

/** 从流中读取握手阶段的单个帧；读到后暂停 socket 并保留多余字节。 */
function readSingleFrame(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('end', onClose);
      socket.removeListener('error', onClose);
    };
    const finish = (err, value) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) {
        reject(err);
        return;
      }
      if (value.rest && value.rest.length) {
        try { socket.unshift(value.rest); } catch (_) { /* ignore */ }
      }
      try { socket.pause(); } catch (_) { /* ignore */ }
      resolve(value);
    };
    const onClose = () => {
      const err = new Error('连接已断开');
      err.code = 'ECONNRESET';
      finish(err);
    };
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length > MAX_HEADER_BYTES + MAX_FRAME_PAYLOAD) {
        finish(new Error('握手数据过长'));
        return;
      }
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        if (buf.length > MAX_HEADER_BYTES) finish(new Error('握手帧过长'));
        return;
      }
      if (nl > MAX_HEADER_BYTES) {
        finish(new Error('握手帧过长'));
        return;
      }
      let header;
      try {
        header = JSON.parse(buf.subarray(0, nl).toString('utf8'));
      } catch (_) {
        finish(new Error('握手帧格式错误'));
        return;
      }
      const bytes = header && Number.isInteger(header.bytes) ? header.bytes : 0;
      if (bytes < 0 || bytes > MAX_FRAME_PAYLOAD) {
        finish(new Error('握手帧负载非法'));
        return;
      }
      if (buf.length < nl + 1 + bytes) return;
      const payload = buf.subarray(nl + 1, nl + 1 + bytes);
      const rest = buf.subarray(nl + 1 + bytes);
      finish(null, { header, payload, rest });
    };

    timer = setTimeout(() => {
      const err = new Error('等待响应超时');
      err.code = 'ETIMEDOUT';
      finish(err);
    }, timeoutMs);
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('end', onClose);
    socket.once('error', onClose);
    socket.resume();
  });
}

function writeFrameRaw(socket, header, payload) {
  const body = payload && payload.length ? payload : null;
  const line = Buffer.from(JSON.stringify(Object.assign({}, header, { bytes: body ? body.length : 0 })) + '\n', 'utf8');
  return new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.writable) {
      reject(new Error('连接已断开'));
      return;
    }
    let ok1;
    let ok2 = true;
    try {
      socket.cork();
      ok1 = socket.write(line);
      if (body) ok2 = socket.write(body);
      socket.uncork();
    } catch (err) {
      reject(err);
      return;
    }
    if (ok1 && ok2) { resolve(); return; }
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('连接已断开')); };
    const cleanup = () => {
      socket.removeListener('drain', onDrain);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onClose);
    };
    socket.once('drain', onDrain);
    socket.once('close', onClose);
    socket.once('error', onClose);
  });
}

function connectSocket(ip, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host: ip, port });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const err = new Error('连接超时');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.setNoDelay(true); socket.setKeepAlive(true, 10000); } catch (_) { /* ignore */ }
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function friendlyConnectError(err) {
  const code = err && err.code;
  if (code === 'ECONNREFUSED') return '连接被拒绝：对方未打开青鸟快传，或防火墙拦截了连接';
  if (code === 'ETIMEDOUT') return '连接超时：请确认两台设备连接同一 Wi-Fi/局域网，且对方已打开软件';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '无法访问对方地址，请检查网络连接';
  if (code === 'ECONNRESET' || code === 'EPIPE') return '对方已断开连接';
  if (code === 'EACCES') return '网络访问被系统拒绝，请检查防火墙设置';
  return (err && err.message) || '连接失败';
}

module.exports = { readSingleFrame, writeFrameRaw, connectSocket, friendlyConnectError };
