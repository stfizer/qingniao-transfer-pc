'use strict';

const EventEmitter = require('events');
const dgram = require('dgram');
const os = require('os');
const {
  APP_ID, PROTOCOL_VERSION, UDP_PORT, TCP_PORT, DISCOVERY_INTERVAL_MS, normalizeIp
} = require('./protocol');

function ipToInt(ip) {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function getIPv4Interfaces() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      const family = typeof info.family === 'string' ? info.family : (info.family === 4 ? 'IPv4' : '');
      if (family !== 'IPv4' || info.internal) continue;
      const address = normalizeIp(info.address);
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) continue;
      let broadcast = null;
      try {
        if (info.netmask) {
          const ipInt = ipToInt(address);
          const maskInt = ipToInt(info.netmask);
          broadcast = intToIp((ipInt | (~maskInt >>> 0)) >>> 0);
        }
      } catch (_) { /* ignore */ }
      result.push({ name, address, netmask: info.netmask || '', broadcast });
    }
  }
  return result;
}

function broadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  for (const item of getIPv4Interfaces()) {
    if (item.broadcast && item.broadcast !== '255.255.255.255') targets.add(item.broadcast);
  }
  return Array.from(targets);
}

class Discovery extends EventEmitter {
  constructor(options) {
    super();
    this.deviceId = options.deviceId;
    this.deviceName = options.deviceName;
    this.platform = options.platform || 'windows';
    this.tcpPort = options.tcpPort || TCP_PORT;
    this.udpPort = options.udpPort || UDP_PORT;
    this.socket = null;
    this.timer = null;
    this.started = false;
    this.seenNonce = new Set();
  }

  start() {
    if (this.started) return;
    this.started = true;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;
    socket.on('error', (err) => {
      this.emit('error', new Error(`设备发现服务异常：${err.message}`));
      try { socket.close(); } catch (_) { /* ignore */ }
      if (this.socket === socket) {
        this.socket = null;
        this.started = false;
      }
    });
    socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    socket.bind(this.udpPort, () => {
      try { socket.setBroadcast(true); } catch (_) { /* ignore */ }
      this.announce();
      this.discover();
      this.timer = setInterval(() => this.announce(), DISCOVERY_INTERVAL_MS);
    });
  }

  _baseMessage(kind, extra) {
    return Object.assign({
      app: APP_ID,
      v: PROTOCOL_VERSION,
      kind,
      deviceId: this.deviceId,
      name: this.deviceName,
      platform: this.platform,
      tcpPort: this.tcpPort,
      ts: Date.now()
    }, extra || {});
  }

  _send(obj, target, port) {
    if (!this.socket) return;
    const data = Buffer.from(JSON.stringify(obj), 'utf8');
    try {
      this.socket.send(data, 0, data.length, port || this.udpPort, target, () => {});
    } catch (_) { /* 某些网卡不允许广播，忽略 */ }
  }

  announce() {
    if (!this.socket) return;
    const msg = this._baseMessage('announce');
    for (const target of broadcastTargets()) this._send(msg, target, this.udpPort);
  }

  discover() {
    if (!this.socket) return;
    const msg = this._baseMessage('discover');
    for (const target of broadcastTargets()) this._send(msg, target, this.udpPort);
  }

  _onMessage(buf, rinfo) {
    if (!buf || buf.length > 8192) return;
    let msg;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || msg.app !== APP_ID || msg.v !== PROTOCOL_VERSION) return;
    if (typeof msg.deviceId !== 'string' || !msg.deviceId || msg.deviceId === this.deviceId) return;
    const ip = normalizeIp(rinfo.address);
    if (msg.kind === 'bye') {
      this.emit('remove', msg.deviceId);
      return;
    }
    if (msg.kind !== 'announce' && msg.kind !== 'discover') return;
    const port = Number.isInteger(msg.tcpPort) && msg.tcpPort > 0 && msg.tcpPort < 65536 ? msg.tcpPort : this.tcpPort;
    const device = {
      deviceId: msg.deviceId,
      name: String(msg.name || '未命名设备').slice(0, 64),
      platform: msg.platform === 'android' ? 'android' : 'windows',
      ip,
      tcpPort: port,
      lastSeen: Date.now()
    };
    this.emit('device', device);

    if (msg.kind === 'discover') {
      this._send(this._baseMessage('announce', { unicast: true }), rinfo.address, rinfo.port);
    } else if (!msg.unicast) {
      // 单播回应广播方，兼容只允许单向广播的网络
      this._send(this._baseMessage('announce', { unicast: true }), rinfo.address, rinfo.port);
    }
  }

  stop() {
    if (!this.started && !this.socket) return;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        const bye = Buffer.from(JSON.stringify(this._baseMessage('bye')), 'utf8');
        for (const target of broadcastTargets()) {
          try { sock.send(bye, 0, bye.length, this.udpPort, target, () => {}); } catch (_) { /* ignore */ }
        }
      } catch (_) { /* ignore */ }
      setTimeout(() => { try { sock.close(); } catch (_) { /* ignore */ } }, 60);
    }
  }
}

module.exports = { Discovery, getIPv4Interfaces, broadcastTargets };
