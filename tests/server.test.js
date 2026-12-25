'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { randomBytes, createHash, X509Certificate } = require('node:crypto');

const loopback = '127.0.0.1';
const server = path.resolve(__dirname, '..', 'server.js');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// HTTP 使用 port，手机 HTTPS 使用 port + 1。测试的所有监听均绑定到回环地址。
async function getPorts() {
  for (let i = 0; i < 12; i++) {
    const a = net.createServer(), b = net.createServer();
    try {
      await once(a.listen(0, loopback), 'listening');
      const { port } = a.address();
      if (port === 65535) continue;
      await once(b.listen(port + 1, loopback), 'listening');
      return port;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      await Promise.all([a, b].map(s => s.listening ? new Promise(resolve => s.close(resolve)) : null));
    }
  }
  throw Error('没有找到两个连续可用的测试端口');
}

function request(options, body, expected = 200) {
  return new Promise((resolve, reject) => {
    const api = options.ca ? https : http;
    const method = body === undefined ? 'GET' : 'POST';
    const req = api.request({ host: loopback, method, agent: false, ...options }, res => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, expected, method + ' ' + options.path + ' 状态码');
          const bytes = Buffer.concat(chunks);
          resolve(options.path === '/icon.png' ? bytes : JSON.parse(bytes.toString()));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(Error('请求超时 ' + options.path)));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('Windows 本地写作服务、手机配对、离线冲突、重启与解除配对', {
  skip: process.platform !== 'win32' && '证书需要 Windows PowerShell',
  timeout: 60000,
}, async t => {
  const port = await getPorts();
  const temp = path.resolve(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'inkdesk-test-'));
  const shutdown = randomBytes(24).toString('hex');
  const pfxPath = path.join(home, 'local.pfx');
  const local = (url, data = {}, status) => request({
    port, path: '/api/' + url, headers: { 'x-inkdesk-client': '1' },
  }, data, status);
  const lan = (action, code, status) => local('lan', { action, code }, status);
  let child, closed;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill();
    await closed;
    if (path.dirname(home) === temp && /^inkdesk-test-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  async function start() {
    child = spawn(process.execPath, [server], {
      cwd: home, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, INKDESK_HOME: home, INKDESK_PORT: String(port),
        INKDESK_LOOPBACK_TEST: '1', INKDESK_SHUTDOWN: shutdown },
    });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    closed = once(child, 'close');
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      try {
        assert.deepEqual(await request({ port, path: '/api/ping' }), { service: 'inkdesk-v1' });
        return;
      } catch (e) { if (e.code !== 'ECONNREFUSED') throw e; }
      await delay(50);
    }
    assert.fail('本地服务未启动 ' + errors);
  }
  async function stop() {
    await request({ port, path: '/api/shutdown', headers: { 'x-shutdown-token': shutdown } }, {});
    assert.equal((await closed)[0], 0);
  }

  await start();
  assert.ok((await request({ port, path: '/icon.png' })).length > 0);
  await request({ port, path: '/api/load' }, {}, 403);
  const initial = await local('load');
  assert.deepEqual(initial.records, []);
  assert.equal(initial.state.on, false);
  assert.equal(fs.existsSync(pfxPath), false);

  const enabled = await lan('on');
  assert.equal(enabled.on, true, enabled.error);
  assert.equal(enabled.paired, false);
  // 只信任本次测试临时目录中生成的证书，重启后仍应是同一张。
  const pfx = fs.readFileSync(pfxPath);
  const cert = new X509Certificate(tls.createSecureContext({ pfx }).context.getCertificate());
  const remote = (url, token, data, status) => request({
    ca: cert.toString(), servername: 'InkDesk', port: port + 1, path: '/' + url,
    headers: token ? { 'x-ink-token': token } : {},
  }, data, status);
  await remote('pair', '', {}, 409);
  await remote('sync', '', { changes: [] }, 403);
  const pairing = await lan('pair');
  assert.ok(pairing.until > Date.now());
  const { token } = await remote('pair', '', {});
  const sync = (changes, stamp, status) => remote('sync', token, { changes, stamp }, status);
  const code = hash(hash(cert.raw) + ':' + token).slice(0, 8).toUpperCase();
  assert.equal((await local('state')).code, code);
  await lan('accept', 'INVALID', 400);
  await sync([], '', 403);
  assert.equal((await lan('accept', code)).paired, true);
  assert.deepEqual(await remote('sync',token,{probe:true,changes:[]}),{approved:true});
  assert.equal((await local('state')).lastSync,0);

  const idea = { id: 'test', type: 'idea', title: '雨夜', body: '一束光', tag: '线索', bookId: '',
    created: 10, updated: 10, order: 0, deleted: false, archived: false, pinned: false, rev: 'v1', base: '' };
  const created = await sync([idea], initial.stamp);
  assert.deepEqual(created.records, [{ ...idea, base: 'v1' }]);
  assert.deepEqual((await local('load')).records, created.records);
  assert.equal((await sync([], created.stamp)).records, null);
  const desktop = { ...created.records[0], rev: 'pc', body: '电脑改稿', updated: 20 };
  const phone = { ...created.records[0], rev: 'mobile', body: '手机改稿', updated: 30 };
  const saved = await local('save', { changes: [desktop] });
  assert.deepEqual((await sync([], created.stamp)).records, saved.records);
  const conflict = await sync([phone], created.stamp);
  assert.deepEqual(conflict.conflicts, [conflict.records[1].id]);
  assert.deepEqual(conflict.records.map(row => row.body), [desktop.body, phone.body]);
  assert.ok(conflict.records[1].title.endsWith('（冲突副本）'));
  assert.ok(fs.readdirSync(path.join(home, 'data')).some(name => name.startsWith('backup-')));
  await stop();

  await start();
  const reopened = await local('load');
  assert.deepEqual(reopened.records, conflict.records);
  assert.equal(reopened.state.paired, true);
  assert.equal(reopened.state.on, true);
  const retry = await sync([phone], created.stamp);
  assert.deepEqual(retry.conflicts, []);
  assert.deepEqual(retry.records, conflict.records);
  assert.equal((await lan('forget')).paired, false);
  await sync([], '', 403);
  assert.equal((await lan('off')).on, false);
  await stop();
});
