'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { sanitizeFilename, candidateName } = require('./protocol');

class NodeStorage {
  constructor(getDir, getLabel) {
    this.getDir = getDir;
    this.getLabel = getLabel || (() => this.getDir());
  }

  label() {
    return this.getLabel();
  }

  async prepareFile(rawName) {
    const dir = this.getDir();
    await fsp.mkdir(dir, { recursive: true });
    const safe = sanitizeFilename(rawName);
    let handle = null;
    let fullPath = '';
    let savedName = '';
    for (let i = 0; i < 10000; i++) {
      const candidate = candidateName(safe, i);
      const candidatePath = path.join(dir, candidate);
      try {
        handle = await fsp.open(candidatePath, 'wx');
        fullPath = candidatePath;
        savedName = candidate;
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
    }
    if (!handle) throw new Error('同名文件过多，无法保存');

    let finished = false;
    return {
      savedName,
      fullPath,
      async write(buffer) {
        if (finished) throw new Error('文件已关闭');
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
          if (!bytesWritten) throw new Error('写入文件失败');
          offset += bytesWritten;
        }
      },
      async commit() {
        if (finished) return;
        finished = true;
        await handle.close();
      },
      async abort() {
        if (!finished) {
          finished = true;
          try { await handle.close(); } catch (_) { /* ignore */ }
        }
        try { await fsp.unlink(fullPath); } catch (_) { /* ignore */ }
      }
    };
  }
}

module.exports = { NodeStorage };
