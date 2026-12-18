'use strict';

const path = require('path');

const APP_ID = 'qingniao';
const PROTOCOL_VERSION = 1;
const UDP_PORT = 45789;
const TCP_PORT = 45790;
const CHUNK_SIZE = 256 * 1024;
const MAX_FRAME_PAYLOAD = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 45000;
const ACK_TIMEOUT_MS = 30000;
const HEARTBEAT_MS = 8000;
const DEAD_TIMEOUT_MS = 25000;
const DEVICE_TTL_MS = 8000;
const DISCOVERY_INTERVAL_MS = 2000;
const APP_NAME = '青鸟快传';
const APP_VERSION = '1.0.0';

function normalizeIp(ip) {
  if (!ip) return '';
  let value = String(ip).trim();
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (value === '::1') value = '127.0.0.1';
  return value;
}

function parseIPv4(ip) {
  const value = normalizeIp(ip);
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

/** 只允许私有地址、回环地址和链路本地地址，避免经公网传输。 */
function isPrivateIPv4(ip) {
  const p = parseIPv4(ip);
  if (!p) return false;
  const [a, b] = p;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function sanitizeFilename(input) {
  let name = String(input == null ? '' : input);
  // 只取最后一段，杜绝目录穿越
  name = name.replace(/\\/g, '/');
  const slash = name.lastIndexOf('/');
  if (slash >= 0) name = name.slice(slash + 1);
  // 控制字符与 Windows 非法字符
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  // 去掉首尾空白和结尾的点
  name = name.trim().replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') name = '未命名文件';
  // Windows 保留设备名
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = '_' + name;
  return truncateName(name, 180);
}

function splitExt(name) {
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return { base: name, ext: '' };
  return { base: name.slice(0, idx), ext: name.slice(idx) };
}

function truncateName(name, maxChars) {
  const chars = Array.from(name);
  if (chars.length <= maxChars) return name;
  const { base, ext } = splitExt(name);
  const extChars = Array.from(ext).slice(0, 24);
  const baseChars = Array.from(base);
  const keep = Math.max(1, maxChars - extChars.length);
  return baseChars.slice(0, keep).join('') + extChars.join('');
}

function candidateName(name, index) {
  if (index <= 0) return name;
  const { base, ext } = splitExt(name);
  const suffix = ` (${index})`;
  const suffixChars = Array.from(suffix + ext).length;
  const baseChars = Array.from(base);
  const keep = Math.max(1, 180 - suffixChars);
  return baseChars.slice(0, keep).join('') + suffix + ext;
}

async function uniqueName(name, existsFn) {
  const safe = sanitizeFilename(name);
  for (let i = 0; i < 10000; i++) {
    const candidate = candidateName(safe, i);
    if (!(await existsFn(candidate))) return candidate;
  }
  throw new Error('同名文件过多，无法生成保存文件名');
}

function makeDeviceId() {
  // 不依赖 crypto.randomUUID 的可用性
  const crypto = require('crypto');
  return crypto.randomBytes(12).toString('hex');
}

function makeId(prefix) {
  const crypto = require('crypto');
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function platformLabel(platform) {
  return platform === 'android' ? 'Android 手机' : platform === 'windows' ? 'Windows 电脑' : '未知设备';
}

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

module.exports = {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  PROTOCOL_VERSION,
  UDP_PORT,
  TCP_PORT,
  CHUNK_SIZE,
  MAX_FRAME_PAYLOAD,
  MAX_HEADER_BYTES,
  REQUEST_TIMEOUT_MS,
  ACK_TIMEOUT_MS,
  HEARTBEAT_MS,
  DEAD_TIMEOUT_MS,
  DEVICE_TTL_MS,
  DISCOVERY_INTERVAL_MS,
  normalizeIp,
  parseIPv4,
  isPrivateIPv4,
  sanitizeFilename,
  candidateName,
  uniqueName,
  makeDeviceId,
  makeId,
  platformLabel,
  extOf
};
