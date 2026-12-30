/**
 * 本地软件授权（A 模式：本地授权 + 用户自带 API Key）
 *
 * 密钥体系：Ed25519。私钥只保留在运营方（scripts/license-tool.js 生成于 data/license-private.key，
 * 不入库、不随代码分发）；客户端仅持有 config/license-public.key 用于离线验签。
 * 授权状态与机器码写入本地 SQLite meta，用量事件写入 usage_events。
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const store = require('./lead-store');
const usage = require('./usage-store');

const TOKEN_PREFIX = 'B2BLIC1';
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
let cachedMachine = null;

function publicKeyPath() {
  const custom = process.env.LICENSE_PUBLIC_KEY_PATH;
  return custom ? path.resolve(custom) : path.join(ROOT, 'config', 'license-public.key');
}

function loadPublicKey() {
  const file = publicKeyPath();
  try {
    const pem = fs.readFileSync(file, 'utf8').trim();
    if (pem.includes('PUBLIC KEY')) return pem;
  } catch { /* ignore missing public key */ }
  return null;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function getMachineInfo() {
  if (cachedMachine) return cachedMachine;
  const saltFile = path.join(ROOT, 'data', '.machine-id');
  let salt = '';
  try {
    if (fs.existsSync(saltFile)) {
      salt = fs.readFileSync(saltFile, 'utf8').trim();
    } else {
      fs.mkdirSync(path.dirname(saltFile), { recursive: true });
      salt = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(saltFile, salt, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    salt = 'no-salt';
  }
  const macs = Object.values(os.networkInterfaces())
    .flat()
    .filter(n => n && n.mac && !/^00:00:00:00:00:00$|:{0,2}00:00:00:00:00:00$/i.test(n.mac) && !n.internal)
    .map(n => n.mac.replace(/[^a-f0-9]/gi, '').toLowerCase())
    .sort();
  const parts = [
    'b2b-license-v1',
    os.hostname(),
    os.platform(),
    os.arch(),
    (os.cpus()[0] || {}).model || 'unknown-cpu',
    macs.join(','),
    salt,
  ];
  const fingerprint = crypto.createHash('sha256').update(parts.join('\u001f')).digest('hex');
  const compact = fingerprint.slice(0, 16).toUpperCase();
  const code = `B2B-${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
  cachedMachine = {
    code,
    fingerprint,
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    cpu: (os.cpus()[0] || {}).model || '',
    macCount: macs.length,
    saltFile,
  };
  return cachedMachine;
}

function getMachineCode() {
  return getMachineInfo().code;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(s) {
  return Buffer.from(String(s), 'base64url');
}

function signPayload(payload, privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  return TOKEN_PREFIX + '.' + b64url(Buffer.from(stableStringify(payload), 'utf8')) +
    '.' + b64url(crypto.sign(null, Buffer.from(stableStringify(payload), 'utf8'), privateKey));
}

function parseToken(raw) {
  let text = String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, '');
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(String(raw));
      text = String(obj.token || '').trim();
    } catch { return null; }
  }
  const parts = text.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) return null;
  try {
    const payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    return { payload, signature: fromB64url(parts[2]), compact: text, canonical: stableStringify(payload) };
  } catch {
    return null;
  }
}

function verifySignature(parsed, publicKeyPem) {
  if (!parsed) return false;
  try {
    const publicKey = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, Buffer.from(parsed.canonical, 'utf8'), publicKey, parsed.signature);
  } catch {
    return false;
  }
}

function isValidPayload(p) {
  if (!p || p.v !== 1) return false;
  if (!p.id || typeof p.id !== 'string') return false;
  if (typeof p.machine !== 'string' || !p.machine.trim()) return false;
  if (!Number.isFinite(Date.parse(p.issuedAt)) || !Number.isFinite(Date.parse(p.expiresAt))) return false;
  if (p.runLimit !== undefined && p.runLimit !== null && (!Number.isFinite(Number(p.runLimit)) || Number(p.runLimit) < 0)) return false;
  return true;
}

function getInstalledToken() {
  return process.env.LICENSE_TOKEN || store.getMeta('licenseToken') || '';
}

function activate(token, publicKeyPem = loadPublicKey()) {
  const parsed = parseToken(token);
  if (!parsed) return { ok: false, status: 'invalid_license', reason: 'License 令牌格式不正确，请粘贴完整的 B2BLIC1... 令牌' };
  if (!publicKeyPem) return { ok: false, status: 'no_public_key', reason: '未找到公钥 config/license-public.key，请联系授权方' };
  if (!verifySignature(parsed, publicKeyPem)) return { ok: false, status: 'invalid_signature', reason: 'License 签名验证失败，令牌可能被篡改或不是本软件签发' };
  if (!isValidPayload(parsed.payload)) return { ok: false, status: 'invalid_license', reason: 'License 内容字段不完整或已损坏' };
  store.setMeta('licenseToken', parsed.compact);
  store.setMeta('licenseActivatedAt', new Date().toISOString());
  return { ok: true, status: 'activated', license: parsed.payload };
}

const STATUS_TEXT = {
  active: '授权有效',
  unlicensed: '未激活授权',
  dev_mode: '开发模式（未启用授权校验）',
  expired: '授权已过期',
  machine_mismatch: '机器码不匹配',
  invalid_signature: 'License 签名无效',
  invalid_license: 'License 内容无效',
  no_public_key: '缺少公钥文件',
  run_limit_reached: '运行次数已达上限',
  clock_rollback: '检测到系统时间回拨',
};

function checkLicense({ token = null, publicKeyPem = loadPublicKey() } = {}) {
  const machineCode = getMachineCode();
  const required = process.env.LICENSE_REQUIRED !== 'false' && process.env.LICENSE_REQUIRED !== '0';
  const base = {
    required,
    machineCode,
    valid: false,
    status: 'unlicensed',
    reason: '',
    license: null,
    expiresAt: null,
    daysLeft: null,
    runsUsed: usage.countUsage('run'),
    runLimit: null,
    activatedAt: store.getMeta('licenseActivatedAt'),
  };

  const rawToken = token || getInstalledToken();
  if (!rawToken) {
    return {
      ...base,
      status: required ? 'unlicensed' : 'dev_mode',
      reason: required
        ? `尚未激活授权。请将机器码 ${machineCode} 发给授权方获取 License，然后在面板「授权与用量」中粘贴激活；开发调试可在 .env 设 LICENSE_REQUIRED=false`
        : '当前为本地开发模式（LICENSE_REQUIRED=false），可免费运行；正式分发请设为 true',
    };
  }

  const parsed = parseToken(rawToken);
  if (!parsed) {
    return { ...base, status: 'invalid_license', reason: 'License 令牌格式不正确' };
  }
  if (!publicKeyPem) {
    return { ...base, status: 'no_public_key', reason: '未找到公钥 config/license-public.key' };
  }
  if (!verifySignature(parsed, publicKeyPem)) {
    return { ...base, status: 'invalid_signature', reason: 'License 签名无效，令牌可能被篡改' };
  }
  if (!isValidPayload(parsed.payload)) {
    return { ...base, status: 'invalid_license', reason: 'License 字段不完整或已损坏' };
  }

  const payload = parsed.payload;
  const now = Date.now();
  const lastSeenRaw = Number(store.getMeta('licenseLastSeenAt'));
  const lastSeen = Number.isFinite(lastSeenRaw) && lastSeenRaw > 0 ? lastSeenRaw : now;
  // 已签名令牌通过验签后才刷新观测时间，防止通过回拨系统时间延长授权期
  store.setMeta('licenseLastSeenAt', new Date(now).toISOString());
  if (now < lastSeen - CLOCK_TOLERANCE_MS) {
    return {
      ...base, status: 'clock_rollback', license: payload, expiresAt: payload.expiresAt,
      reason: '检测到系统时间被回拨，请校准时间后重试',
    };
  }
  const effectiveNow = Math.max(now, lastSeen);
  const expiresAtMs = Date.parse(payload.expiresAt);
  const issuedAtMs = Date.parse(payload.issuedAt);
  const runLimit = payload.runLimit !== undefined && payload.runLimit !== null ? Number(payload.runLimit) : 0;

  let status = 'active';
  let reason = STATUS_TEXT.active;
  if (payload.machine !== '*' && String(payload.machine).toUpperCase() !== machineCode) {
    status = 'machine_mismatch';
    reason = `此 License 绑定机器码 ${payload.machine}，当前机器码为 ${machineCode}；请联系授权方重新签发`;
  } else if (effectiveNow > expiresAtMs) {
    status = 'expired';
    reason = `授权已于 ${payload.expiresAt.slice(0, 10)} 到期，请续费获取新 License`;
  } else if (effectiveNow + CLOCK_TOLERANCE_MS < issuedAtMs) {
    status = 'invalid_license';
    reason = 'License 签发时间晚于当前时间，请校准系统时间';
  } else if (runLimit > 0 && base.runsUsed >= runLimit) {
    status = 'run_limit_reached';
    reason = `已用 ${base.runsUsed}/${runLimit} 次挖掘额度，请联系授权方扩容或续费`;
  }

  return {
    ...base,
    valid: status === 'active',
    status,
    reason,
    license: payload,
    expiresAt: payload.expiresAt,
    daysLeft: Math.max(0, Math.ceil((expiresAtMs - effectiveNow) / 86400000)),
    runLimit: runLimit > 0 ? runLimit : null,
  };
}

function assertLicense() {
  const result = checkLicense();
  if (result.required && !result.valid) {
    throw new Error(`[授权校验] ${STATUS_TEXT[result.status] || result.status}：${result.reason}`);
  }
  return result;
}

module.exports = {
  TOKEN_PREFIX,
  STATUS_TEXT,
  publicKeyPath,
  loadPublicKey,
  getMachineInfo,
  getMachineCode,
  signPayload,
  parseToken,
  verifySignature,
  getInstalledToken,
  activate,
  checkLicense,
  assertLicense,
};
