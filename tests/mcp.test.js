'use strict';

// 以真实子进程测试 stdio。所有数据放在新建的临时目录，桌面及模拟手机只连接回环地址。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { randomBytes, X509Certificate } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const host = '127.0.0.1';
const requiredTools = [
  'books_list book_open book_outline book_create book_update node_create node_update node_content_read content_write',
  'roles_list role_create role_read role_update world_list world_read world_create world_update',
  'timeline_list timeline_read timeline_create timeline_update ideas_list idea_read idea_create idea_update idea_convert',
  'record_read record_copy record_move record_remove trash_list record_restore records_reorder content_replace',
  'search stats_get compile_book snapshot_create snapshots_list snapshot_read snapshot_restore',
  'export_txt export_markdown backup_create exports_list backup_import import_text',
  'agent_introduce inkdesk_status sync_status sync_set_enabled pairing_start pairing_cancel pairing_confirm sync_unpair',
].join(' ').split(' ');

async function choosePort() {
  for (let i = 0; i < 12; i++) {
    const a = net.createServer(), b = net.createServer();
    try {
      await once(a.listen(0, host), 'listening');
      const { port } = a.address();
      if (port >= 65535 || Math.abs(port - 43761) <= 1) continue;
      await once(b.listen(port + 1, host), 'listening');
      return port;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    } finally {
      await Promise.all([a, b].map(s => s.listening ? new Promise(done => s.close(done)) : null));
    }
  }
  assert.fail('找不到可用的连续本机测试端口');
}

function request(port, route, body, headers = {}, ca) {
  return new Promise((resolve, reject) => {
    const req = (ca ? https : http).request({
      host, port, path: route, method: body === undefined ? 'GET' : 'POST', agent: false, headers,
      ...(ca ? { ca, servername: 'InkDesk' } : {}),
    }, res => {
      const data = [];
      res.on('data', chunk => data.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200, route);
          resolve(JSON.parse(Buffer.concat(data).toString('utf8')));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(Error('超时 ' + route)));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function isolated(t) {
  const port = await choosePort();
  const temp = path.resolve(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'inkdesk-mcp-'));
  const secret = randomBytes(24).toString('hex');
  const children = [];
  const local = (name, value = {}) => request(port, '/api/' + name, value, { 'x-inkdesk-client': '1' });
  const launch = (script, flags = []) => {
    const env = { ...process.env, INKDESK_HOME: home, INKDESK_PORT: String(port), INKDESK_LOOPBACK_TEST: '1' };
    if (script === 'server.js') env.INKDESK_SHUTDOWN = secret;
    else delete env.INKDESK_SHUTDOWN;
    const processRef = spawn(process.execPath, [path.resolve(__dirname, '..', script), ...flags], {
      cwd: home, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const item = { processRef, closed: once(processRef, 'close'), errors: '' };
    processRef.stderr.on('data', data => { item.errors += data; });
    children.push(item);
    return item;
  };
  t.after(async () => {
    for (const { processRef } of children) {
      if (processRef.exitCode === null && processRef.signalCode === null) processRef.kill();
    }
    await Promise.allSettled(children.map(item => item.closed));
    if (path.dirname(home) === temp && /^inkdesk-mcp-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  let desktop;
  async function start() {
    desktop = launch('server.js');
    desktop.processRef.stdout.resume();
    for (let i = 0; i < 120 && desktop.processRef.exitCode === null; i++) {
      try {
        assert.deepEqual(await request(port, '/api/ping'), { service: 'inkdesk-v1' });
        return;
      } catch (e) {
        if (e.code !== 'ECONNREFUSED') throw e;
        await delay(50);
      }
    }
    assert.fail('测试桌面服务启动失败 ' + desktop.errors);
  }
  async function stop() {
    await request(port, '/api/shutdown', {}, { 'x-shutdown-token': secret });
    assert.equal((await desktop.closed)[0], 0, desktop.errors);
  }
  return { port, home, local, start, stop, launch };
}

async function client(run, protocolVersion, covered, readOnly = false) {
  const proc = run.launch('mcp.js', readOnly ? ['--read-only'] : []);
  const child = proc.processRef;
  const pending = new Map(), malformed = [];
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let serial = 0;
  lines.on('line', line => {
    try {
      const msg = JSON.parse(line);
      assert.equal(msg.jsonrpc, '2.0');
      if (!Object.hasOwn(msg, 'id') && msg.method?.startsWith('notifications/')) return;
      const p = pending.get(msg.id);
      assert.ok(p, '意外的 JSON-RPC 响应 ID ' + msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timeout);
      if (msg.error) p.reject(Error(p.method + ' ' + JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } catch (error) { malformed.push(error.message); }
  });
  function failAll(message) {
    for (const p of pending.values()) {
      clearTimeout(p.timeout);
      p.reject(Error(p.method + ' ' + message));
    }
    pending.clear();
  }
  child.stdin.on('error', err => failAll(err.message));
  child.on('close', () => failAll('MCP 进程已退出 ' + proc.errors));
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(Error(method + ' 超时 ' + (params.name || '') + ' ' + proc.errors + ' ' + malformed.join(' ')));
    }, 24000);
    pending.set(id, { resolve, reject, timeout, method });
    send({ id, method, params });
  });
  const init = await rpc('initialize', {
    protocolVersion, clientInfo: { name: 'inkdesk-test', version: '1' }, capabilities: {},
  });
  assert.equal(init.protocolVersion, protocolVersion);
  assert.ok(init.capabilities.tools);
  send({ method: 'notifications/initialized' });
  assert.deepEqual(await rpc('ping'), {});
  async function catalog() {
    const tools = new Map();
    let cursor;
    do {
      const result = await rpc('tools/list', cursor ? { cursor } : {});
      for (const tool of result.tools) {
        assert.ok(!tools.has(tool.name), '重复的工具名 ' + tool.name);
        assert.equal(tool.inputSchema.type, 'object', tool.name);
        tools.set(tool.name, tool);
      }
      cursor = result.nextCursor;
    } while (cursor);
    if (!readOnly) for (const name of requiredTools) assert.ok(tools.has(name), '缺少工具 ' + name);
    return tools;
  }
  const raw = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  async function call(name, args) {
    const result = await raw(name, args);
    assert.ok(!result.isError, name + ' ' + result.content[0].text);
    assert.equal(result.content[0].type, 'text', name);
    const data = JSON.parse(result.content[0].text);
    if (protocolVersion >= '2025-06-18') assert.deepEqual(result.structuredContent, data);
    else assert.ok(!Object.hasOwn(result, 'structuredContent'));
    covered.add(name);
    return data;
  }
  async function denied(name, args, pattern = /\S/) {
    const result = await raw(name, args);
    assert.equal(result.isError, true, name + ' 应拒绝此次调用');
    assert.match(result.content[0].text, pattern, name);
  }
  async function close() {
    child.stdin.end();
    assert.equal((await proc.closed)[0], 0, proc.errors);
    assert.deepEqual(malformed, [], 'stdout 只能输出 JSON-RPC 数据');
  }
  return { catalog, call, denied, close };
}

async function exerciseRecords(run, main, peer) {
  const { call, denied } = main;
  assert.equal((await call('books_list')).total, 0);
  await denied('book_create', {});
  await denied('book_create', { name: 42 });
  await denied('book_create', { name: '不能伪造', deleted: true });
  await denied('books_list', { limit: 0 });
  await denied('books_list', { offset: 1.5 });
  await denied('search', { type: 'anything', query: '测试' });
  await denied('idea_create', { markdown: '错误类型', pinned: 'yes' });
  assert.equal((await run.local('load')).records.length, 0);
  const first = await call('book_create', { name: '旧书名' });
  const bookId = first.id;
  const other = (await call('book_create', { name: '北站' })).id;
  await call('book_update', { bookId, name: '夜航', description: '水上旅程', expectedRev: first.rev });
  const initial = await call('node_create', { bookId, title: '草稿', markdown: '旧稿' });
  const ref = { bookId, nodeId: initial.id };
  const node = await call('node_update', { ...ref, title: '出发', tag: '上卷', expectedRev: initial.rev });
  await denied('content_write', { ...ref, bookId: other, markdown: '跨书写入' }, /不属于/);

  // 同版本的两个 Agent 同时提交，只能有一个成功；过期写入不能覆盖正文或产生冲突副本。
  const drafts = ['船🚢驶入河道。\n第一稿', '船🚢驶入河道。\n第二稿'];
  const race = await Promise.allSettled([main, peer].map((c, i) => c.call('content_write', {
    ...ref, expectedRev: node.rev, markdown: drafts[i],
  })));
  const win = race.findIndex(result => result.status === 'fulfilled');
  assert.ok(win >= 0, '两个版本均提交失败');
  assert.equal(race[1 - win].status, 'rejected', '两个旧版本不能同时写入');
  assert.match(race[1 - win].reason.message, /版本冲突/);
  const current = await call('node_content_read', ref);
  assert.equal(current.markdown, drafts[win]);
  assert.equal((await call('book_outline', { bookId })).total, 1);

  // 真正的桌面保存也必须使旧的 MCP rev 失效。
  const row = (await run.local('load')).records.find(r => r.id === initial.id);
  await run.local('save', { changes: [{ ...row, rev: 'desktop1', base: row.rev, body: '桌面改稿。', updated: row.updated + 1 }] });
  await denied('node_update', { ...ref, title: '过期', expectedRev: current.rev }, /版本冲突/);
  const revised = await call('content_replace', { id: initial.id, oldText: '桌面', newText: '远方', expectedRev: 'desktop1' });
  assert.equal((await call('record_read', { id: initial.id })).markdown, '远方改稿。');
  for (const [stem, key, field, list] of [
    ['role', 'roleId', 'name', 'roles_list'], ['world', 'id', 'title', 'world_list'],
    ['timeline', 'id', 'title', 'timeline_list'],
  ]) {
    const r = await call(stem + '_create', { bookId, [field]: '钟声', markdown: '港口', tag: '第一天' });
    const lookup = { bookId, [key]: r.id };
    await call(stem + '_update', { ...lookup, expectedRev: r.rev, markdown: '# 港口\n钟响三次' });
    assert.equal((await call(stem + '_read', lookup)).markdown, '# 港口\n钟响三次');
    assert.equal((await call(list, { bookId })).items[0].id, r.id);
  }
  const idea = await call('idea_create', { markdown: '潮水退去。', tag: '伏笔' });
  const ideaId = idea.id;
  await call('record_move', { id: ideaId, targetBookId: bookId });
  await call('idea_update', { ideaId, pinned: true });
  assert.equal((await call('ideas_list', { bookId, pinned: true })).items[0].id, ideaId);
  assert.equal((await call('idea_read', { ideaId })).markdown, '潮水退去。');
  const next = await call('idea_convert', { ideaId, type: 'chapter', title: '退潮', tag: '下卷' });
  const order = { bookId, type: 'chapter', ids: [initial.id, next.id], expectedRevs: [revised.rev, next.rev] };
  await denied('records_reorder', { ...order, ids: [initial.id, 2] });
  await call('records_reorder', order);
  const copied = await call('record_copy', { id: ideaId, targetBookId: other });
  const removed = await call('record_remove', { id: copied.id, expectedRev: copied.rev });
  assert.equal((await call('trash_list')).items[0].id, copied.id);
  await call('record_restore', { id: copied.id, expectedRev: removed.rev });
  assert.equal((await call('search', { bookId, query: '钟响' })).total, 3);
  assert.equal((await call('stats_get', { bookId })).chapters, 2);
  assert.equal((await call('book_open', { bookId })).name, '夜航');
  return { bookId, nodeId: initial.id };
}

async function exerciseFiles(run, main, ref) {
  const { call, denied } = main;
  const { bookId, nodeId: recordId } = ref;
  const { snapshotId } = await call('snapshot_create', { bookId, label: '改稿前' });
  assert.equal((await call('snapshots_list', { bookId })).snapshots[0].snapshotId, snapshotId);
  assert.equal((await call('snapshot_read', { snapshotId, recordId })).record.body, '远方改稿。');
  await call('content_write', { ...ref, markdown: '改稿后。' });
  const copy = await call('snapshot_restore', { snapshotId });
  assert.notEqual(copy.books[0].id, bookId);
  assert.equal((await call('book_outline', { bookId: copy.books[0].id })).items[0].preview, '远方改稿。');
  const { text } = await call('compile_book', { bookId });
  assert.equal(text, '夜航\n\n上卷\n\n出发\n\n改稿后。\n\n下卷\n\n退潮\n\n潮水退去。');
  const readExport = file => {
    assert.equal(path.basename(file.fileName), file.fileName);
    return fs.readFileSync(path.join(run.home, 'exports', file.fileName), 'utf8');
  };
  await denied('export_txt', { bookId, fileName: '../目录外' });
  assert.equal(readExport(await call('export_txt', { bookId })), text);
  assert.equal(readExport(await call('export_markdown', { recordId })), '# 出发\n\n改稿后。');
  const backup = await call('backup_create', { fileName: '隔离备份' });
  assert.deepEqual(JSON.parse(readExport(backup)).records, (await run.local('load')).records);
  const { files } = await call('exports_list', { source: 'exports' });
  assert.ok(files.some(f => f.fileName === backup.fileName));
  const restored = await call('backup_import', { fileName: backup.fileName, source: 'exports' });
  assert.equal(restored.count, backup.count);
  assert.equal((await run.local('load')).records.length, backup.count * 2);
  const raw = '# 尾声\n\n下次再见。\n"\\n"\n🌊';
  const imported = await call('import_text', { bookId, text: raw });
  assert.equal((await call('node_content_read', { bookId, nodeId: imported.id })).markdown, raw);
}

async function exerciseSync(run, main) {
  const { call, denied } = main;
  assert.equal((await call('sync_status')).on, false);
  await call('sync_set_enabled', { enabled: true });
  assert.equal((await call('sync_status')).on, true);
  await call('pairing_start');
  await call('pairing_cancel');
  assert.equal((await run.local('state')).until, 0);
  await call('pairing_start');
  const pfx = fs.readFileSync(path.join(run.home, 'local.pfx'));
  const cert = new X509Certificate(tls.createSecureContext({ pfx }).context.getCertificate());
  const phone = await request(run.port + 1, '/pair', {}, {}, cert.toString());
  const { code } = await run.local('state');
  assert.match(code, /^[\dA-F]{8}$/);
  const status = await call('sync_status');
  assert.ok(!Object.hasOwn(status, 'code'), '查询同步状态不能代替配对码确认');
  assert.ok(!JSON.stringify(status).includes(phone.token));
  await denied('pairing_confirm', { code: code === '00000000' ? '11111111' : '00000000' });
  await call('pairing_confirm', { code });
  assert.equal((await call('sync_status')).paired, true);
  await call('sync_unpair');
  assert.equal((await call('sync_status')).paired, false);
  await call('sync_set_enabled', { enabled: false });
  assert.equal((await run.local('state')).on, false);
}

test('拾墨 MCP 双客户端 stdio、真实桌面书库、快照与文件、配对、断线重连', { timeout: 90000 }, async t => {
  const run = await isolated(t);
  const covered = new Set();
  const main = await client(run, '2025-11-25', covered);
  const peer = await client(run, '2024-11-05', covered);
  const catalog = await main.catalog();
  assert.equal((await peer.catalog()).size, catalog.size);
  await main.denied('books_list', {}, /拾墨|桌面|连接|未启动/);
  await run.start();
  const profile = await main.call('agent_introduce', { name: '集成测试' });
  assert.equal(profile.name, '集成测试');
  assert.equal((await main.call('inkdesk_status')).records, 0);
  const ref = await exerciseRecords(run, main, peer);
  const reader = await client(run, '2025-06-18', covered, true);
  const readOnly = await reader.catalog();
  assert.deepEqual([...readOnly.keys()].sort(),
    [...catalog.values()].filter(t => t.annotations.readOnlyHint).map(t => t.name).sort());
  assert.equal((await reader.call('node_content_read', ref)).markdown, '远方改稿。');
  const stamp = (await run.local('state')).stamp;
  await reader.denied('book_create', { name: '禁止创建' }, /只读/);
  await reader.denied('content_write', { ...ref, markdown: '禁止写入' }, /只读/);
  await reader.denied('record_remove', { id: ref.nodeId }, /只读/);
  await reader.denied('snapshot_create', {}, /只读/);
  await reader.denied('sync_set_enabled', { enabled: true }, /只读/);
  assert.equal((await run.local('state')).stamp, stamp);
  assert.equal((await reader.call('snapshots_list')).total, 0);
  await reader.close();
  await exerciseFiles(run, main, ref);
  if (process.platform === 'win32') await exerciseSync(run, main);
  else {
    await main.call('sync_status');
    t.diagnostic('非 Windows 环境跳过需要 Windows PowerShell 生成证书的配对流程');
  }
  const saved = (await run.local('load')).records;
  await run.stop();
  await main.denied('book_open', { bookId: ref.bookId }, /拾墨|桌面|连接|未启动/);
  assert.equal((await main.catalog()).size, catalog.size);
  await run.start();
  assert.deepEqual((await run.local('load')).records, saved);
  assert.equal((await main.call('node_content_read', ref)).markdown, '改稿后。');
  assert.equal((await peer.call('node_content_read', ref)).markdown, '改稿后。');
  await run.stop();
  await Promise.all([main.close(), peer.close()]);
  const missing = requiredTools.filter(name => !covered.has(name));
  if (process.platform === 'win32') assert.deepEqual(missing, []);
  else assert.ok(missing.every(name => /^(pairing_|sync_)/.test(name)));
  t.diagnostic('已调用并验证 ' + covered.size + ' 个 MCP 工具');
});
