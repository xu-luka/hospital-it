'use strict';
/**
 * bmc.js 协议/端口匹配自测
 * 守两件事：
 *   1) 端口缺省跟着协议走（http→80 / https→443），不是无条件 443
 *   2) 协议与端口不匹配时，friendlyBmcError 给出可读提示，而不是甩 Node 原始堆栈
 * 用真起服务的方式验证，不打真机。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const { collectBmc } = require('../src/inspection/lib/bmc.js');

// 自测用的临时自签证书：优先读环境变量，其次脚本同目录，否则现场生成到临时目录。
// 不硬编码路径，避免换机器跑不起来。
function loadTls() {
  const dir = __dirname;
  const envKey = process.env.BMC_SELFTEST_KEY, envCert = process.env.BMC_SELFTEST_CERT;
  if (envKey && envCert) return { key: fs.readFileSync(envKey), cert: fs.readFileSync(envCert) };
  const localKey = dir + '/_selftest-key.pem', localCert = dir + '/_selftest-cert.pem';
  if (fs.existsSync(localKey) && fs.existsSync(localCert)) {
    return { key: fs.readFileSync(localKey), cert: fs.readFileSync(localCert) };
  }
  const os = require('os'), path = require('path');
  const { execFileSync } = require('child_process');
  const tmp = os.tmpdir();
  const k = path.join(tmp, 'bmc-selftest-key.pem'), c = path.join(tmp, 'bmc-selftest-cert.pem');
  if (!fs.existsSync(k) || !fs.existsSync(c)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', k, '-out', c, '-days', '2', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
  }
  return { key: fs.readFileSync(k), cert: fs.readFileSync(c) };
}
const { key: KEY, cert: CERT } = loadTls();

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

const AUTH = { username: 'u', password: 'p' };

function listen(srv, port) {
  return new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, '127.0.0.1', () => res(srv.address().port));
  });
}

(async () => {
  // 明文 HTTP 服务（模拟 IMM2 只开了 80）
  const plain = http.createServer((req, res) => { res.writeHead(404); res.end('nope'); });
  const plainPort = await listen(plain, 0);

  // TLS 服务（模拟只开了 443）
  const tls = https.createServer(
    { key: KEY, cert: CERT },
    (req, res) => { res.writeHead(404); res.end('nope'); }
  );
  const tlsPort = await listen(tls, 0);

  console.log('\n[1] 协议与端口不匹配 → 必须给出可读提示');
  let r = await collectBmc({ host: '127.0.0.1', protocol: 'https', port: plainPort, auth: AUTH }, 3000);
  check('https 打明文口 → 提示协议不匹配',
    !r.ok && /协议与端口不匹配/.test(r.error), r.error);

  r = await collectBmc({ host: '127.0.0.1', protocol: 'http', port: tlsPort, auth: AUTH }, 3000);
  check('http 打 TLS 口 → 提示协议不匹配',
    !r.ok && /(协议与端口不匹配|连接被对端掐断)/.test(r.error), r.error);

  check('两种不匹配都不再甩 Node 原始堆栈',
    !/HPE_INVALID_CONSTANT|wrong version number|EPROTO|Expected HTTP\/|socket hang up/.test(String(r.error)),
    r.error);

  console.log('\n[2] 端口缺省跟着协议走');
  // 端口留空 + http → 应兜底 80；留空 + https → 应兜底 443。
  // 用 ECONNREFUSED 的报错文案反推实际打的端口（文案里带端口号）。
  r = await collectBmc({ host: '127.0.0.1', protocol: 'http', auth: AUTH }, 3000);
  check('http + 空端口 → 兜底 80（不是 443）',
    !r.ok && /http 80/.test(r.error), r.error);

  r = await collectBmc({ host: '127.0.0.1', protocol: 'https', auth: AUTH }, 3000);
  check('https + 空端口 → 兜底 443',
    !r.ok && /https 443/.test(r.error), r.error);

  console.log('\n[3] 显式端口原样保留（不被兜底覆盖）');
  r = await collectBmc({ host: '127.0.0.1', protocol: 'http', port: plainPort, auth: AUTH }, 3000);
  check('显式端口生效（走到 404 而非连不上）',
    !r.ok && /404|未暴露 Systems/.test(r.error), r.error);

  console.log('\n[4] 端口没开 → 提示带协议与端口');
  r = await collectBmc({ host: '127.0.0.1', protocol: 'https', port: 1, auth: AUTH }, 3000);
  check('连接被拒 → 提示含协议/端口与 Redfish 版本条件',
    !r.ok && /连接被拒绝/.test(r.error) && /3\.70/.test(r.error), r.error);

  plain.close(); tls.close();

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('自测异常:', e); process.exit(1); });
