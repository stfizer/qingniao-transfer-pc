'use strict';

const fs = require('fs');
const path = require('path');
const { makeDeviceId } = require('./core/protocol');

class ConfigStore {
  constructor(filePath, defaultSaveDir) {
    this.filePath = filePath;
    this.defaultSaveDir = defaultSaveDir;
    this.data = null;
  }

  load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || typeof raw !== 'object') raw = {};
    } catch (_) {
      raw = {};
    }
    const data = {
      deviceId: typeof raw.deviceId === 'string' && raw.deviceId.length >= 8 ? raw.deviceId : makeDeviceId(),
      saveDir: typeof raw.saveDir === 'string' && raw.saveDir.trim() ? raw.saveDir : this.defaultSaveDir,
      configured: raw.configured === true
    };
    this.data = data;
    this.save();
    return data;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (_) { /* 配置写失败不阻断主流程 */ }
  }

  update(patch) {
    this.data = Object.assign({}, this.data, patch);
    this.save();
    return this.data;
  }
}

module.exports = { ConfigStore };
