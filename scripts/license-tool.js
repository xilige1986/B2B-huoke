#!/usr/bin/env node
/**
 * 授权运营工具（仅授权方使用，私钥不会随代码分发）
 *
 * 用法：
 *   node scripts/license-tool.js init
 *   node scripts/license-tool.js create --customer "Acme" --days 365 --machine B2B-XXXX-XXXX-XXXX-XXXX
 *   node scripts/license-tool.js create --customer "Acme" --days 365 --run-limit 500 --install
 *   node scripts/license-tool.js install "<B2BLIC1...>"
 *   node scripts/license-tool.js status
 *   node scripts/license-tool.js usage --days 30
 *   node scripts/license-tool.js report --days 30 --output usage.csv
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });
const license = require('../server/license');
const usage = require('../server/usage-store');

function privateKeyPath() {
  return process.env.LICENSE_PRIVATE_KEY_PATH
    ? path.resolve(process.env.LICENSE_PRIVATE_KEY_PATH)
    : path.join(ROOT, 'data', 'license-private.key');
}

function loadPrivateKey() {
  const file = privateKeyPath();
  try {
    const pem = fs.readFileSync(file, 'utf8').trim();
    if (pem.includes('PRIVATE KEY')) return pem;
  } catch { /* ignore */ }
  return null;
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (!flags._pos) {
      flags._pos = [];
    }
    if (!a.startsWith('--') && flags._pos) flags._pos.push(a);
  }
  return flags;
}

function cmdInit(flags) {
  const privPath = privateKeyPath();
  const pubPath = license.publicKeyPath();
  if (fs.existsSync(privPath) && !flags.force) {
    console.log('私钥已存在：' + privPath + '（如要轮换请加 --force，会导致已签发 License 全部失效）');
  } else {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    fs.mkdirSync(path.dirname(privPath), { recursive: true });
    fs.writeFileSync(privPath, privateKey, { encoding: 'utf8', mode: 0o600 });
    fs.mkdirSync(path.dirname(pubPath), { recursive: true });
    fs.writeFileSync(pubPath, publicKey, 'utf8');
    console.log('已生成 Ed25519 密钥对');
  }
  console.log('私钥（仅运营方保存，切勿提交仓库）: ' + privPath);
  console.log('公钥（随软件分发）: ' + pubPath);
  console.log('当前机器码: ' + license.getMachineCode());
}

function cmdCreate(flags) {
  const priv = loadPrivateKey();
  if (!priv) {
    console.error('未找到私钥，请先运行: node scripts/license-tool.js init');
    process.exitCode = 1;
    return;
  }
  const days = Math.max(1, Math.min(3650, Number(flags.days) || 365));
  const now = new Date();
  const expires = new Date(now.getTime() + days * 86400000);
  const machine = flags.any ? '*' : String(flags.machine || license.getMachineCode()).trim().toUpperCase();
  if (machine !== '*' && !/^B2B-[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(machine)) {
    console.error('机器码格式应为 B2B-XXXX-XXXX-XXXX-XXXX，或使用 --any 不绑定机器');
    process.exitCode = 1;
    return;
  }
  const runLimit = Math.max(0, Math.min(1000000, Math.floor(Number(flags['run-limit']) || 0)));
  const id = String(flags.id || 'LIC-' + crypto.randomBytes(4).toString('hex').toUpperCase());
  const payload = {
    v: 1,
    id,
    customer: String(flags.customer || '未命名客户').slice(0, 80),
    email: String(flags.email || '').slice(0, 120),
    machine,
    issuedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    plan: String(flags.plan || (runLimit > 0 ? 'quota' : 'annual')).slice(0, 30),
    runLimit,
    note: String(flags.note || '').slice(0, 200),
  };
  const token = license.signPayload(payload, priv);
  if (flags.output) {
    fs.writeFileSync(path.resolve(flags.output), token + '\n', 'utf8');
    console.log('License 已写入: ' + path.resolve(flags.output));
  } else {
    console.log('\n=== License Token（发给客户）===\n' + token + '\n');
  }
  console.log(`ID: ${id} | 客户: ${payload.customer} | 机器: ${machine} | 到期: ${payload.expiresAt.slice(0, 10)} | 轮数上限: ${runLimit || '不限'}`);
  if (flags.install) {
    const res = license.activate(token);
    console.log('本地激活: ' + (res.ok ? '成功' : '失败 - ' + res.reason));
  }
}

function cmdInstall(flags) {
  const raw = flags._pos && flags._pos[0] ? flags._pos[0]
    : (flags.file ? fs.readFileSync(path.resolve(flags.file), 'utf8') : '');
  if (!raw) {
    console.error('用法: node scripts/license-tool.js install "<B2BLIC1...>"  或  install --file license.txt');
    process.exitCode = 1;
    return;
  }
  const res = license.activate(raw);
  if (!res.ok) {
    console.error('激活失败: ' + res.reason);
    process.exitCode = 1;
    return;
  }
  const check = license.checkLicense();
  console.log(`激活成功: ${res.license.id} | 客户: ${res.license.customer}`);
  console.log(`当前状态: ${license.STATUS_TEXT[check.status] || check.status}` + (check.reason && !check.valid ? ' - ' + check.reason : ''));
}

function cmdStatus() {
  const info = license.getMachineInfo();
  const check = license.checkLicense();
  console.log('=== 授权状态 ===');
  console.log('机器码: ' + info.code);
  console.log('硬件: ' + [info.platform, info.arch, info.cpu].filter(Boolean).join(' / ') + ` (网卡 ${info.macCount} 个)`);
  console.log('状态: ' + (license.STATUS_TEXT[check.status] || check.status) + (check.valid ? '' : ' - ' + check.reason));
  if (check.license) {
    console.log('ID: ' + check.license.id);
    console.log('客户: ' + check.license.customer + (check.license.email ? ' <' + check.license.email + '>' : ''));
    console.log('绑定机器: ' + check.license.machine);
    console.log('签发: ' + check.license.issuedAt.slice(0, 10) + ' | 到期: ' + check.license.expiresAt.slice(0, 10) + ` | 剩余 ${check.daysLeft} 天`);
    console.log('运行额度: ' + (check.runLimit ? `${check.runsUsed}/${check.runLimit}` : `${check.runsUsed}（不限）`));
  }
  const s = usage.getUsageSummary();
  console.log('=== 累计用量 ===');
  console.log(`挖掘 ${s.total.byType.run} 次 | SERP ${s.total.byType.serp} 次 | AI ${s.total.byType.ai} 次 | 关键词生成 ${s.total.byType.keyword} 次 | CSV 导出 ${s.total.byType.export} 次`);
  console.log(`Token ${s.total.totalTokens} (入 ${s.total.promptTokens} / 出 ${s.total.completionTokens}) | 缓存节省 ${s.total.cacheSaved} 次 | 估算成本 $${s.total.estimatedCostUsd}`);
}

function cmdUsage(flags) {
  const days = Number(flags.days) || 30;
  const s = usage.getUsageSummary({ days });
  console.log(`=== 近 ${days} 天用量 ===`);
  console.log(JSON.stringify({ last30Days: s.last30Days, today: s.today, daily: s.daily.slice(0, 14) }, null, 2));
}

function cmdReport(flags) {
  const csv = usage.buildUsageReportCsv({ days: Number(flags.days) || 30 });
  if (flags.output) {
    const out = path.resolve(flags.output);
    fs.writeFileSync(out, csv, 'utf8');
    console.log('用量报告已写入: ' + out);
  } else {
    process.stdout.write(csv);
  }
}

const argv = process.argv.slice(2);
const cmd = argv[0] || 'status';
const flags = parseFlags(argv.slice(1));
switch (cmd) {
  case 'init': cmdInit(flags); break;
  case 'create': cmdCreate(flags); break;
  case 'install': cmdInstall(flags); break;
  case 'status': cmdStatus(); break;
  case 'usage': cmdUsage(flags); break;
  case 'report': cmdReport(flags); break;
  default:
    console.log('未知命令: ' + cmd);
    console.log('可用命令: init | create | install | status | usage | report');
    process.exitCode = 1;
}
