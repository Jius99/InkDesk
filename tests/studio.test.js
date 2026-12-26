'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { randomBytes, createHash } = require('node:crypto');
const mcp = require('../mcp-tools');
const { merge } = require('../merge');
const { createUpdater, compareVersions } = require('../updater');
const { createGitHubSync, mergeThreeWay } = require('../gh-sync');
const { compareTexts, buildMergedText } = require('../diff');

const studioTools = [
  'universes_list', 'universe_read', 'universe_create', 'universe_update', 'book_bind_universe', 'record_share_to_universe',
  'story_tree', 'volumes_list', 'volume_create', 'volume_update', 'scenes_list', 'scene_read', 'scene_create', 'scene_update', 'scenes_reorder',
  'foreshadows_list', 'foreshadow_read', 'foreshadow_create', 'foreshadow_update', 'foreshadow_add_clue',
  'character_graph_get', 'relations_list', 'relation_create', 'relation_update', 'role_layout_update',
  'canvases_list', 'canvas_read', 'canvas_create', 'canvas_update', 'canvas_node_upsert', 'canvas_node_delete', 'canvas_edge_upsert', 'canvas_edge_delete',
  'chapter_outline_read', 'chapter_outline_update', 'chapter_beat_upsert', 'chapter_beat_delete', 'chapter_beats_reorder', 'chapter_outline_to_scenes',
  'role_images_list', 'role_image_add', 'role_image_update',
  'compare_read', 'compare_save', 'compare_apply',
  'update_check', 'update_config_get', 'update_config_set', 'update_download',
  'github_sync_status', 'github_sync_config', 'github_sync_test', 'github_sync_run', 'github_sync_history',
];

function createHarness(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, 'inkdesk-studio-'));
  t.after(() => {
    if (path.dirname(home) === tmp && /^inkdesk-studio-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  let records = [], seq = 1, time = 1000, updCfg = {}, ghCfg = {};
  const id = () => 'st_' + seq++;
  const updater = createUpdater({
    currentVersion: mcp.version, home,
    getConfig: () => updCfg,
    saveConfig: u => { updCfg = u; },
  });
  const githubSync = createGitHubSync({
    currentVersion: mcp.version,
    getConfig: () => ghCfg,
    saveConfig: g => { ghCfg = g; },
    getRecords: () => records,
    applyRecords: next => { records = next; return { records }; },
  });
  const ctx = {
    home, id, update: updater, githubSync,
    get records() { return records; },
    state: () => ({ on: false, addresses: [], paired: false, until: 0, code: '', lastSync: 0, error: '', stamp: 's1', mcp: { name: 'test', lastSeen: 0, tools: mcp.tools().length }, githubSync: githubSync.summary() }),
    create(type, patch) {
      const row = {
        id: id(), type, bookId: '', rev: id(), base: '', created: ++time, updated: time, order: time,
        deleted: false, archived: false, pinned: false, tag: '', title: '', body: '', ...patch,
      };
      if (row.meta === undefined || row.meta === null) delete row.meta;
      return row;
    },
    edit(r, patch) {
      const next = { ...r, ...patch, updated: ++time, base: r.rev, rev: id() };
      if (Object.hasOwn(patch, 'meta') && (patch.meta === null || patch.meta === undefined)) delete next.meta;
      return next;
    },
    commit(changes) {
      const merged = merge(records, changes);
      assert.deepEqual(merged.conflicts, []);
      records = merged.records;
    },
  };
  const call = (name, args = {}) => mcp.call(name, args, ctx);
  return { call, ctx, home };
}

test('全部 109 个 MCP 工具注册完整，54 个工坊/比对/更新/云同步工具严格遵守只读隔离与并发控制', t => {
  const all = mcp.tools(false);
  const ro = mcp.tools(true);
  assert.equal(all.length, 109);
  assert.equal(ro.length, 42);
  for (const name of studioTools) {
    const spec = all.find(x => x.name === name);
    assert.ok(spec, '缺少工坊工具 ' + name);
    if (!spec.annotations.readOnlyHint) {
      assert.throws(() => mcp.check(name, {}, true), /只读/);
    }
  }
  const { call, ctx } = createHarness(t);

  // 1. 跨书共享世界观
  const u = call('universe_create', { name: '九州纪元', tag: '东方奇幻', markdown: '# 灵气规则\n灵潮每甲子一次。' });
  assert.equal(call('universes_list').total, 1);
  call('universe_update', { worldId: u.worldId, tag: '东方仙侠', expectedRev: u.rev });
  const b1 = call('book_create', { name: '旧城夜雨' });
  const b2 = call('book_create', { name: '长夜续篇' });
  call('book_bind_universe', { bookId: b1.id, worldId: u.worldId });
  call('book_bind_universe', { bookId: b2.id, worldId: u.worldId });
  const lore1 = call('world_create', { bookId: b1.id, title: '青铜挂钟', tag: '法器', markdown: '慢五分钟。' });
  call('record_share_to_universe', { id: lore1.id, targetId: u.worldId, expectedRev: lore1.rev });
  assert.equal(call('world_list', { bookId: b2.id, includeShared: true }).total, 1);
  assert.equal(call('universe_read', { worldId: u.worldId }).boundBooks.length, 2);

  // 2. 卷章场景树 + 拼书导出
  const v1 = call('volume_create', { bookId: b1.id, title: '第一卷·起风', tag: '连载中', markdown: '主角入局', order: 1 });
  assert.equal(call('volumes_list', { bookId: b1.id }).total, 1);
  const ch1 = call('node_create', { bookId: b1.id, title: '第一章 雨夜', tag: '第一卷·起风', order: 1, markdown: '' });
  const sc1 = call('scene_create', { bookId: b1.id, chapterId: ch1.id, title: '修车铺', pov: '林北', location: '旧城', status: 'draft', markdown: '雨点砸在铁皮棚上。' });
  const sc2 = call('scene_create', { bookId: b1.id, chapterId: ch1.id, title: '来客', pov: '林北', location: '旧城', status: 'revised', markdown: '门外站着陌生人。' });
  assert.equal(call('scenes_list', { bookId: b1.id, chapterId: ch1.id }).total, 2);
  assert.equal(call('scene_read', { bookId: b1.id, sceneId: sc1.sceneId }).markdown, '雨点砸在铁皮棚上。');
  call('scene_update', { bookId: b1.id, sceneId: sc1.sceneId, status: 'final', expectedRev: sc1.rev });
  call('scenes_reorder', { bookId: b1.id, chapterId: ch1.id, ids: [sc2.id, sc1.id] });
  const v1Renamed = call('volume_update', { bookId: b1.id, volumeId: v1.volumeId, title: '第一卷·旧城雨夜', expectedRev: v1.rev });
  assert.equal(v1Renamed.syncedChapters, 1);
  const tree = call('story_tree', { bookId: b1.id });
  assert.equal(tree.totalVolumes, 1);
  assert.equal(tree.totalChapters, 1);
  assert.equal(tree.totalScenes, 2);
  assert.equal(tree.volumes[0].title, '第一卷·旧城雨夜');
  assert.deepEqual(tree.volumes[0].chapters[0].scenes.map(s => s.id), [sc2.id, sc1.id]);
  const compiled = call('compile_book', { bookId: b1.id });
  assert.match(compiled.text, /门外站着陌生人。\n\n雨点砸在铁皮棚上。/);
  const mdExport = call('export_markdown', { bookId: b1.id });
  assert.match(fs.readFileSync(mdExport.path, 'utf8'), /#### 来客\n\n门外站着陌生人。/);

  // 3. 伏笔追踪
  const fs1 = call('foreshadow_create', {
    bookId: b1.id, title: '慢五分钟的钟', importance: 'major', status: 'planted',
    plantedChapterId: sc1.id, plantedNote: '开场修车铺挂钟异常', markdown: '关联时间回溯能力',
  });
  const fsClue = call('foreshadow_add_clue', { foreshadowId: fs1.foreshadowId, chapterId: sc2.id, note: '来客怀表同样慢五分钟', status: 'hinting', expectedRev: fs1.rev });
  assert.equal(fsClue.meta.status, 'hinting');
  assert.equal(fsClue.meta.clues.length, 1);
  const fsRes = call('foreshadow_update', { foreshadowId: fs1.foreshadowId, status: 'resolved', resolvedChapterId: ch1.id, resolvedNote: '揭晓时空折叠', expectedRev: fsClue.rev });
  assert.equal(call('foreshadow_read', { foreshadowId: fs1.foreshadowId }).meta.status, 'resolved');
  assert.equal(call('foreshadows_list', { bookId: b1.id }).counts.resolved, 1);
  assert.equal(fsRes.meta.resolvedChapterId, ch1.id);

  // 4. 人物关系图（含共享世界观人物）
  const r1 = call('role_create', { bookId: b1.id, name: '林北', tag: '巡夜人' });
  const r2 = call('role_create', { bookId: u.worldId, name: '守钟人', tag: '秘社' });
  const rel = call('relation_create', { bookId: b1.id, fromRoleId: r1.id, toRoleId: r2.id, label: '亦师亦敌', tag: '宿命', direction: 'both', style: 'dashed', color: '#a64837', strength: 5, stage: '第一卷' });
  call('relation_update', { relationId: rel.relationId, label: '宿敌兼引路人', expectedRev: rel.rev });
  call('role_layout_update', { updates: [{ roleId: r1.id, x: 120, y: 200, faction: '巡夜人', color: '#21644e' }, { roleId: r2.id, x: 420, y: 200, faction: '秘社' }] });
  const graph = call('character_graph_get', { bookId: b1.id });
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].label, '宿敌兼引路人');
  assert.equal(call('relations_list', { bookId: b1.id, roleId: r1.id }).total, 1);

  // 4.5 角色卡图片（头像与图集，拒绝 SVG 脚本）
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.throws(() => call('role_image_add', { roleId: r1.id, dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }), /仅支持/);
  const img1 = call('role_image_add', { roleId: r1.id, dataUrl: tinyPng, caption: '正装立绘' });
  assert.equal(img1.count, 1);
  assert.equal(img1.hasAvatar, true);
  const img2 = call('role_image_add', { roleId: r1.id, dataUrl: tinyPng, caption: '夜战造型', expectedRev: img1.rev });
  const imgUpd = call('role_image_update', { roleId: r1.id, imageId: img2.addedImageId, caption: '战损版', setAsAvatar: true, expectedRev: img2.rev });
  assert.equal(imgUpd.images.find(x => x.id === img2.addedImageId).caption, '战损版');
  assert.equal(call('role_images_list', { roleId: r1.id, includeData: true }).avatar, tinyPng);
  const imgDel = call('role_image_update', { roleId: r1.id, imageId: img1.addedImageId, remove: true, expectedRev: imgUpd.rev });
  assert.equal(imgDel.count, 1);

  // 5. 无限故事画布 (JSON Canvas 1.0)
  const cv = call('canvas_create', { bookId: b1.id, title: '主线情节白板', tag: '大纲' });
  const n1 = call('canvas_node_upsert', { canvasId: cv.canvasId, node: { type: 'text', x: 0, y: 0, width: 240, height: 120, title: '开篇钩子', text: '旧城停电', color: '4' }, expectedRev: cv.rev });
  const n2 = call('canvas_node_upsert', { canvasId: cv.canvasId, node: { type: 'ref', refId: fs1.id, x: 320, y: 0, color: '2' }, expectedRev: n1.rev });
  const e1 = call('canvas_edge_upsert', { canvasId: cv.canvasId, edge: { fromNode: n1.node.id, toNode: n2.node.id, label: '埋下伏笔' }, expectedRev: n2.rev });
  assert.equal(call('canvases_list', { bookId: b1.id }).total, 1);
  const cvRead = call('canvas_read', { canvasId: cv.canvasId });
  assert.equal(cvRead.nodes.length, 2);
  assert.equal(cvRead.edges.length, 1);
  assert.equal(call('search', { query: '旧城停电' }).total, 1);
  const eDel = call('canvas_edge_delete', { canvasId: cv.canvasId, edgeId: e1.edge.id, expectedRev: e1.rev });
  const nDel = call('canvas_node_delete', { canvasId: cv.canvasId, nodeId: n2.node.id, expectedRev: eDel.rev });
  call('canvas_update', { canvasId: cv.canvasId, title: '主线情节白板·定稿', expectedRev: nDel.rev });
  assert.equal(call('canvas_read', { canvasId: cv.canvasId }).nodes.length, 1);

  // 5.5 章节细纲（梗概、节拍增删改排、一键转场景幂等）
  const out0 = call('chapter_outline_update', {
    bookId: b1.id, nodeId: ch1.id,
    summary: '主角在旧城雨夜发现时间异常的挂钟',
    goal: '查清修车铺为何出现倒转的钟声',
    hook: '来客亮出一模一样的青铜怀表',
    targetWords: 3000, status: 'draft',
    outlineMarkdown: '## 氛围\n潮湿、霓虹与铁锈味。',
  });
  assert.equal(out0.targetWords, 3000);
  const bt1 = call('chapter_beat_upsert', {
    bookId: b1.id, nodeId: ch1.id, expectedRev: out0.rev,
    beat: { title: '起·听见异响', summary: '铁皮棚外传来缓慢钟声', pov: '林北', location: '修车铺', roleIds: [r1.id], foreshadowIds: [fs1.id] },
  });
  const bt2 = call('chapter_beat_upsert', {
    bookId: b1.id, nodeId: ch1.id, expectedRev: bt1.rev,
    beat: { title: '承·神秘访客', summary: '雨衣人推门亮出怀表', pov: '林北', done: true },
  });
  const btReordered = call('chapter_beats_reorder', {
    bookId: b1.id, nodeId: ch1.id, expectedRev: bt2.rev, beatIds: [bt2.beat.id, bt1.beat.id],
  });
  assert.deepEqual(btReordered.beats.map(x => x.id), [bt2.beat.id, bt1.beat.id]);
  const toScenes = call('chapter_outline_to_scenes', { bookId: b1.id, nodeId: ch1.id, expectedRev: btReordered.rev });
  assert.equal(toScenes.createdCount, 2);
  // 幂等验证：再次调用不重复生成场景
  assert.equal(call('chapter_outline_to_scenes', { bookId: b1.id, nodeId: ch1.id }).createdCount, 0);
  assert.equal(call('search', { query: '铁皮棚外传来缓慢钟声', type: 'chapter' }).total, 1);
  assert.equal(call('search', { query: '铁皮棚外传来缓慢钟声' }).total, 2);
  const btDel = call('chapter_beat_delete', { bookId: b1.id, nodeId: ch1.id, beatId: bt2.beat.id, expectedRev: toScenes.rev });
  assert.equal(btDel.beatCount, 1);
  assert.equal(call('chapter_outline_read', { bookId: b1.id, nodeId: ch1.id }).beats[0].id, bt1.beat.id);

  // 6. 备份导入 ID 重映射验证
  const bk = call('backup_create', { fileName: 'studio-full.json' });
  const imp = call('backup_import', { fileName: bk.fileName, source: 'exports' });
  assert.equal(imp.count, ctx.records.length / 2);
  const importedBooks = imp.books;
  assert.equal(importedBooks.length, 2);
  const importedTree = call('story_tree', { bookId: importedBooks[0].id });
  assert.equal(importedTree.totalScenes, 4);
  assert.equal(importedTree.volumes[0].chapters[0].outline.beatCount, 1);
});

test('GitHub 自动更新检查、SHA-256 校验下载与防篡改拦截（本地模拟 GitHub Releases）', async t => {
  assert.equal(compareVersions('v1.3.0', '1.2.9'), 1);
  assert.equal(compareVersions('1.3.0', 'v1.3.0'), 0);
  assert.equal(compareVersions('1.2.1', '1.3.0'), -1);

  const payload = Buffer.from('mock-windows-portable-zip-bytes');
  const goodSha = createHash('sha256').update(payload).digest('hex');
  const badSha = '0'.repeat(64);
  let tamper = false;

  const mockGh = http.createServer((req, res) => {
    const base = 'http://127.0.0.1:' + mockGh.address().port;
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v9.9.9',
        name: '拾墨 v9.9.9',
        published_at: '2026-12-26T00:00:00Z',
        html_url: 'https://github.com/Jius99/InkDesk/releases/tag/v9.9.9',
        body: '测试新版更新说明\n\n### SHA-256\n\n    ' + (tamper ? badSha : goodSha) + '  InkDesk-v9.9.9-Windows-x64.zip\n',
        assets: [
          { name: 'InkDesk-v9.9.9-Windows-x64.zip', size: payload.length, browser_download_url: base + '/dl/win.zip' },
          { name: 'InkDesk-v9.9.9-Android.apk', size: 12, browser_download_url: base + '/dl/app.apk' },
        ],
      }));
      return;
    }
    if (req.url === '/dl/win.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(payload);
      return;
    }
    res.writeHead(404); res.end();
  });
  await once(mockGh.listen(0, '127.0.0.1'), 'listening');
  const prevUrl = process.env.INKDESK_UPDATE_URL;
  process.env.INKDESK_UPDATE_URL = 'http://127.0.0.1:' + mockGh.address().port + '/releases/latest';
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.INKDESK_UPDATE_URL; else process.env.INKDESK_UPDATE_URL = prevUrl;
    await new Promise(done => mockGh.close(done));
  });

  const { call } = createHarness(t);
  assert.equal(call('update_config_get').autoCheck, true);
  assert.throws(() => call('update_config_set', { repo: 'bad repo' }), /owner\/repo/);
  const checked = await call('update_check', { force: true });
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.latestVersion, '9.9.9');
  assert.equal(checked.assets[0].sha256, goodSha);

  const dl = await call('update_download', { target: 'windows' });
  assert.equal(dl.verified, true);
  assert.equal(dl.sha256, goodSha);
  assert.ok(fs.existsSync(dl.path));

  // 忽略版本后 hasUpdate 为 false，updateAvailable 仍为 true
  const ignored = call('update_config_set', { ignoredTag: 'v9.9.9' });
  assert.equal(ignored.hasUpdate, false);
  assert.equal(ignored.updateAvailable, true);

  // SHA-256 篡改校验拦截
  tamper = true;
  await call('update_check', { force: true });
  await assert.rejects(() => call('update_download', { target: 'windows' }), /SHA-256/);
});

test('GitHub API 触发 403 限流时自动回退至 github.com 网页/Atom/expanded_assets 通道并校验 SHA-256', async t => {
  const payload = Buffer.from('mock-web-fallback-zip-bytes');
  const goodSha = createHash('sha256').update(payload).digest('hex');
  const apkSha = 'a'.repeat(64);
  let apiHits = 0;

  const mockServer = http.createServer((req, res) => {
    if (req.url === '/api/releases/latest') {
      apiHits++;
      res.writeHead(403, {
        'Content-Type': 'application/json',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 1800),
      });
      res.end(JSON.stringify({ message: 'API rate limit exceeded for 1.2.3.4' }));
      return;
    }
    if (req.url === '/Jius99/InkDesk/releases/latest') {
      res.writeHead(302, { Location: '/Jius99/InkDesk/releases/tag/v9.9.8' });
      res.end();
      return;
    }
    if (req.url === '/Jius99/InkDesk/releases.atom') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v9.9.8</id>
    <updated>2026-12-26T01:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Jius99/InkDesk/releases/tag/v9.9.8"/>
    <title>拾墨 v9.9.8</title>
    <content type="html">&lt;p&gt;网页回退测试更新日志&lt;/p&gt;&lt;pre&gt;&lt;code&gt;${goodSha}  InkDesk-v9.9.8-Windows-x64.zip&lt;/code&gt;&lt;/pre&gt;</content>
  </entry>
</feed>`);
      return;
    }
    if (req.url === '/Jius99/InkDesk/releases/expanded_assets/v9.9.8') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<ul>
  <li><a href="/Jius99/InkDesk/releases/download/v9.9.8/InkDesk-v9.9.8-Android.apk">APK</a><span>sha256:${apkSha}</span></li>
  <li><a href="/Jius99/InkDesk/releases/download/v9.9.8/InkDesk-v9.9.8-Windows-x64.zip">ZIP</a><span>sha256:${goodSha}</span></li>
</ul>`);
      return;
    }
    if (req.url === '/Jius99/InkDesk/releases/download/v9.9.8/InkDesk-v9.9.8-Windows-x64.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(payload);
      return;
    }
    res.writeHead(404); res.end();
  });

  await once(mockServer.listen(0, '127.0.0.1'), 'listening');
  const base = 'http://127.0.0.1:' + mockServer.address().port;
  const prevUrl = process.env.INKDESK_UPDATE_URL;
  const prevWeb = process.env.INKDESK_UPDATE_WEB_BASE;
  process.env.INKDESK_UPDATE_URL = base + '/api/releases/latest';
  process.env.INKDESK_UPDATE_WEB_BASE = base;
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.INKDESK_UPDATE_URL; else process.env.INKDESK_UPDATE_URL = prevUrl;
    if (prevWeb === undefined) delete process.env.INKDESK_UPDATE_WEB_BASE; else process.env.INKDESK_UPDATE_WEB_BASE = prevWeb;
    await new Promise(done => mockServer.close(done));
  });

  const { call } = createHarness(t);
  const res1 = await call('update_check', { force: true });
  assert.equal(apiHits, 1);
  assert.equal(res1.error, '');
  assert.equal(res1.hasUpdate, true);
  assert.equal(res1.tagName, 'v9.9.8');
  assert.equal(res1.latestVersion, '9.9.8');
  assert.equal(res1.releaseName, '拾墨 v9.9.8');
  assert.match(res1.notes, /网页回退测试更新日志/);
  assert.equal(res1.assets.length, 2);
  assert.equal(res1.assets.find(a => a.target === 'windows').sha256, goodSha);
  assert.equal(res1.assets.find(a => a.target === 'android').sha256, apkSha);

  // 冷却期内再次强制检查应直接走网页通道，不再反复触发 403 API
  const res2 = await call('update_check', { force: true });
  assert.equal(apiHits, 1);
  assert.equal(res2.error, '');
  assert.equal(res2.tagName, 'v9.9.8');

  const dl = await call('update_download', { target: 'windows' });
  assert.equal(dl.verified, true);
  assert.equal(dl.sha256, goodSha);
  assert.ok(fs.existsSync(dl.path));
});

test('GitHub 私有仓库云同步：私有校验、空仓库初始化、双端三方冲突合并、>1MB Blob 回退与 409 重试', async t => {
  const SECRET_TOKEN = 'github_pat_mock_token_123456789999';
  let fileContentB64 = '';
  let fileSha = '';
  let forceBlobFallback = false;
  let force409Once = false;
  const commits = [];

  const mockGh = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + SECRET_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    // 公开仓库应被拒绝
    if (req.method === 'GET' && u.pathname === '/repos/example/public-repo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ full_name: 'example/public-repo', private: false, default_branch: 'main', permissions: { push: true } }));
      return;
    }
    // 私有仓库
    if (req.method === 'GET' && u.pathname === '/repos/example/private-notes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ full_name: 'example/private-notes', private: true, default_branch: 'main', permissions: { push: true }, html_url: 'https://github.com/example/private-notes' }));
      return;
    }
    // 读取远端文件（支持空仓库 404 及 >1MB encoding: none -> Blob 回退）
    if (req.method === 'GET' && u.pathname === '/repos/example/private-notes/contents/inkdesk/library.json') {
      if (!fileSha) { res.writeHead(404); res.end(JSON.stringify({ message: 'Not Found' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (forceBlobFallback) {
        res.end(JSON.stringify({ type: 'file', sha: fileSha, size: Buffer.from(fileContentB64, 'base64').length, encoding: 'none', content: '' }));
      } else {
        res.end(JSON.stringify({ type: 'file', sha: fileSha, size: Buffer.from(fileContentB64, 'base64').length, encoding: 'base64', content: fileContentB64 }));
      }
      return;
    }
    // Git Blobs API 大文件读取
    if (req.method === 'GET' && u.pathname === '/repos/example/private-notes/git/blobs/' + fileSha) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: fileSha, encoding: 'base64', content: fileContentB64, size: Buffer.from(fileContentB64, 'base64').length }));
      return;
    }
    // 写入远端文件（支持 409 并发冲突模拟）
    if (req.method === 'PUT' && u.pathname === '/repos/example/private-notes/contents/inkdesk/library.json') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (force409Once) {
        force409Once = false;
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'sha does not match' }));
        return;
      }
      if (fileSha && body.sha !== fileSha) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'stale sha' }));
        return;
      }
      fileContentB64 = body.content;
      fileSha = createHash('sha1').update(fileContentB64).digest('hex');
      const cSha = createHash('sha1').update(fileSha + ':' + commits.length).digest('hex');
      commits.unshift({ sha: cSha, commit: { message: body.message, committer: { date: '2026-12-26T02:00:00Z' }, author: { name: 'InkDesk' } } });
      res.writeHead(commits.length === 1 ? 201 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: { sha: fileSha }, commit: { sha: cSha } }));
      return;
    }
    // 提交历史
    if (req.method === 'GET' && u.pathname === '/repos/example/private-notes/commits') {
      if (!commits.length) { res.writeHead(409); res.end(JSON.stringify({ message: 'Git Repository is empty.' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(commits));
      return;
    }
    res.writeHead(404); res.end();
  });

  await once(mockGh.listen(0, '127.0.0.1'), 'listening');
  const prevApi = process.env.INKDESK_GH_SYNC_API;
  process.env.INKDESK_GH_SYNC_API = 'http://127.0.0.1:' + mockGh.address().port;
  t.after(async () => {
    if (prevApi === undefined) delete process.env.INKDESK_GH_SYNC_API; else process.env.INKDESK_GH_SYNC_API = prevApi;
    await new Promise(done => mockGh.close(done));
  });

  const devA = createHarness(t);
  const devB = createHarness(t);

  // 1. 公开仓库必须被安全护栏拒绝
  const pubCfg = devA.call('github_sync_config', { repo: 'example/public-repo', token: SECRET_TOKEN });
  assert.equal(pubCfg.hasToken, true);
  assert.ok(!JSON.stringify(pubCfg).includes(SECRET_TOKEN), 'Token 明文绝不能出现在返回体中');
  await assert.rejects(() => devA.call('github_sync_test'), /禁止向公开仓库/);
  await assert.rejects(() => devA.call('github_sync_run', { mode: 'sync' }), /禁止向公开仓库/);

  // 2. 配置私有仓库并检测空仓库状态 + dryRun
  devA.call('github_sync_config', { repo: 'example/private-notes', branch: 'main', filePath: 'inkdesk/library.json', token: SECRET_TOKEN });
  const testRes = await devA.call('github_sync_test');
  assert.equal(testRes.ok, true);
  assert.equal(testRes.private, true);
  assert.equal(testRes.remoteExists, false);
  const emptyHist = await devA.call('github_sync_history');
  assert.equal(emptyHist.commits.length, 0);

  // 3. 设备 A 创建作品与章节并同步至空仓库
  const book = devA.call('book_create', { name: '云同步测试作品' });
  const ch1 = devA.call('node_create', { bookId: book.id, title: '第一章', markdown: '初始正文' });
  const dry = await devA.call('github_sync_run', { mode: 'sync', dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.toPush, 2);
  assert.equal(fileSha, '', 'dryRun 不能写入远端');

  const firstSync = await devA.call('github_sync_run', { mode: 'sync', message: '首次云同步' });
  assert.equal(firstSync.ok, true);
  assert.equal(firstSync.remoteCreated, true);
  assert.equal(firstSync.pushed, 2);

  // 4. 设备 B 配置同一私有仓库并拉取合并
  devB.call('github_sync_config', { repo: 'example/private-notes', token: SECRET_TOKEN });
  const pullB = await devB.call('github_sync_run', { mode: 'sync' });
  assert.equal(pullB.pulled, 2);
  assert.equal(pullB.pushed, 0);
  assert.equal(devB.call('books_list').total, 1);

  // 5. 并发离线编辑：A 改第一章+建第二章并推送；B 不同步地改第一章+建角色
  const ch1A = devA.call('node_content_read', { bookId: book.id, nodeId: ch1.id });
  devA.call('content_write', { bookId: book.id, nodeId: ch1.id, markdown: '设备 A 修改后的第一章', expectedRev: ch1A.rev });
  devA.call('node_create', { bookId: book.id, title: '第二章', markdown: '来自设备 A' });
  await devA.call('github_sync_run', { mode: 'sync' });

  const ch1B = devB.call('node_content_read', { bookId: book.id, nodeId: ch1.id });
  devB.call('content_write', { bookId: book.id, nodeId: ch1.id, markdown: '设备 B 离线改写的第一章', expectedRev: ch1B.rev });
  devB.call('role_create', { bookId: book.id, name: '阿青', tag: '配角', markdown: '来自设备 B' });

  // 同时开启 >1MB Blob 回退与首次 PUT 409 重试，验证双端无损三方合并
  forceBlobFallback = true;
  force409Once = true;
  const syncB = await devB.call('github_sync_run', { mode: 'sync' });
  assert.equal(syncB.ok, true);
  assert.equal(syncB.conflicts, 1, '并发修改同一章应保留 1 份冲突副本');
  const bOutline = devB.call('book_outline', { bookId: book.id });
  assert.equal(bOutline.items.length, 3, '应包含第一章、第二章及冲突副本');
  assert.ok(bOutline.items.some(c => c.title.includes('冲突副本')));
  assert.equal(devB.call('roles_list', { bookId: book.id }).total, 1);

  // 6. 验证提交历史与 clearToken
  const hist = await devB.call('github_sync_history', { limit: 10 });
  assert.ok(hist.commits.length >= 3);
  const cleared = devB.call('github_sync_config', { clearToken: true });
  assert.equal(cleared.hasToken, false);
  assert.equal(cleared.configured, false);
});

test('正文双版比对引擎 diff.js 与 compare_save/compare_read/compare_apply MCP 全流程', t => {
  const left = [
    '雨夜的旧城格外安静。',
    '林北推开修车铺的木门，听见风铃轻响。',
    '柜台上的老怀表指针忽然停住了。',
  ].join('\n\n');
  const right = [
    '雨夜的旧城格外安静。',
    '林北推开修车铺的铁门，听见一阵急促的风铃声。',
    '门外闪过一道模糊的影子。',
  ].join('\n\n');

  const diff = compareTexts(left, right);
  assert.equal(diff.separator, '\n\n');
  assert.equal(diff.stats.equal, 1);
  assert.ok(diff.stats.changed >= 1);
  assert.ok(diff.stats.totalDiffs >= 2);
  const changedRow = diff.rows.find(r => r.type === 'changed' && r.left.includes('修车铺'));
  assert.ok(changedRow, '应将两版改写段对齐为 changed 行');
  assert.ok(changedRow.segments.some(s => s.op === 'del' && s.text.includes('木')));
  assert.ok(changedRow.segments.some(s => s.op === 'ins' && s.text.includes('铁')));
  assert.ok(changedRow.segments.some(s => s.op === 'del' && s.text.includes('轻响')));
  assert.ok(changedRow.segments.some(s => s.op === 'ins' && s.text.includes('一阵急促')));

  // 按逐段采纳规则合成：保留共同段 + 第一处改写取右版 Gemini + 其余取左版 GPT
  const merged = buildMergedText(diff.rows, { [changedRow.index]: 'right' }, 'left', diff.separator);
  assert.ok(merged.includes('雨夜的旧城格外安静。'));
  assert.ok(merged.includes('铁门'));
  assert.ok(merged.includes('老怀表') || merged.includes('影子'));
  assert.ok(!merged.includes('\n\n\n'), '合并结果不应出现多余连续空行');

  // MCP 工具完整链路测试
  const { call } = createHarness(t);
  const b = call('book_create', { name: '比对测试书' });
  const ch = call('node_create', { bookId: b.id, title: '第一章 雨夜', markdown: '原始草稿' });

  // 只读模式校验：允许 compare_read，禁止 compare_save / compare_apply
  assert.doesNotThrow(() => mcp.check('compare_read', { id: ch.id }, true));
  assert.throws(() => mcp.check('compare_save', { id: ch.id, leftText: left }, true), /只读/);
  assert.throws(() => mcp.check('compare_apply', { id: ch.id, choice: 'left' }, true), /只读/);

  // 分步写入左侧 GPT 与右侧 Gemini，互不覆盖
  const s1 = call('compare_save', { id: ch.id, leftText: left });
  assert.equal(s1.leftLabel, 'GPT 版');
  assert.equal(s1.rightLabel, 'Gemini 版');
  const s2 = call('compare_save', { id: ch.id, rightText: right, expectedRev: s1.rev });
  assert.ok(s2.stats.totalDiffs >= 2);
  assert.throws(() => call('compare_save', { id: ch.id, leftText: 'stale', expectedRev: s1.rev }), /版本冲突/);

  // compare_read 支持完整读取、onlyDiffs 与临时对比
  const rFull = call('compare_read', { id: ch.id });
  assert.equal(rFull.hasCompare, true);
  assert.equal(rFull.leftText, left);
  assert.equal(rFull.rightText, right);
  const rDiffs = call('compare_read', { id: ch.id, onlyDiffs: true, includeText: false });
  assert.equal(rDiffs.leftText, undefined);
  assert.ok(rDiffs.rows.every(row => row.type !== 'equal' && row.type !== 'blank'));
  const rAdhoc = call('compare_read', { id: ch.id, leftText: '甲乙丙', rightText: '甲乙丙' });
  assert.equal(rAdhoc.stats.totalDiffs, 0);

  // compare_apply 支持逐段 merge、单侧写入与清空
  const targetRow = rFull.rows.find(row => row.type === 'changed' && row.left.includes('木门'));
  const applied = call('compare_apply', {
    id: ch.id,
    choice: 'merge',
    picks: [{ index: targetRow.index, choice: 'right' }],
    fallback: 'left',
    keepCompare: true,
    expectedRev: s2.rev,
  });
  assert.equal(applied.keptCompare, true);
  const afterBody = call('node_content_read', { bookId: b.id, nodeId: ch.id });
  assert.ok(afterBody.markdown.includes('铁门'));
  assert.equal(call('compare_read', { id: ch.id }).hasCompare, true);

  const appliedRight = call('compare_apply', { id: ch.id, choice: 'right', keepCompare: false, expectedRev: applied.rev });
  assert.equal(appliedRight.keptCompare, false);
  assert.equal(call('node_content_read', { bookId: b.id, nodeId: ch.id }).markdown, right);
  assert.equal(call('compare_read', { id: ch.id }).hasCompare, false);
});

test('merge.js 支持 meta 字段的深层比较与冲突副本保留', () => {
  const baseRec = {
    id: 'fs1', type: 'foreshadow', bookId: 'b1', title: '挂钟', body: '', tag: '主线',
    created: 1, updated: 2, order: 1, deleted: false, pinned: false, archived: false,
    rev: 'v1', base: 'v1', meta: { status: 'planted', importance: 'major' },
  };
  // 键序不同但值相同不产生冲突
  const sameDifferentOrder = { ...baseRec, rev: 'v2', base: 'old', meta: { importance: 'major', status: 'planted' } };
  assert.deepEqual(merge([baseRec], [sameDifferentOrder]).conflicts, []);
  // 并发修改 meta.status 产生冲突副本
  const changed = { ...baseRec, rev: 'v3', base: 'old', meta: { status: 'resolved', importance: 'major' } };
  const res = merge([baseRec], [changed]);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.records[1].meta.status, 'resolved');
});

test('桌面端与手机端工坊 E2E 交互（共享世界观、卷章场景树、伏笔、关系图、无限画布、零横向溢出）', { timeout: 90000 }, async t => {
  const { chromium } = require(require.resolve('playwright', { paths: [
    __dirname, path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node'),
  ] }));
  const socket = net.createServer();
  await once(socket.listen(0, '127.0.0.1'), 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const temp = path.resolve(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'inkdesk-st-ui-'));
  const token = randomBytes(24).toString('hex');
  const server = spawn(process.execPath, [path.resolve(__dirname, '..', 'server.js')], {
    cwd: home, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, INKDESK_HOME: home, INKDESK_PORT: String(port), INKDESK_SHUTDOWN: token, INKDESK_LOOPBACK_TEST: '1' },
  });
  const closed = once(server, 'close');
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      if (server.exitCode === null) {
        try { await fetch(origin + '/api/shutdown', { method: 'POST', headers: { 'x-shutdown-token': token }, signal: AbortSignal.timeout(1200) }); } catch {}
        await Promise.race([closed, delay(1500)]);
      }
      if (server.exitCode === null) server.kill();
      await closed;
      if (path.dirname(home) === temp && /^inkdesk-st-ui-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(origin + '/api/ping'); if (r.ok) break; } catch {}
    await delay(50);
  }
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const errs = [];
  const page = await ctx.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', e => errs.push(e.message));
  await page.goto(origin);
  await page.locator('#quick').waitFor();

  // 新建作品
  await page.locator('.side [data-a="books"]').click();
  await page.locator('#modal [data-a="newbook"]').click();
  await page.locator('#name').fill('长夜书');
  await page.locator('#modal [data-a="savebook"]').click();

  // 1. 卷章场景树：新建分卷、章节、场景
  await page.locator('.side [data-a="nav"][data-id="chapter"]').click();
  await page.locator('[data-a="st_new_vol"]').click();
  await page.locator('#volTitle').fill('第一卷');
  await page.locator('[data-a="st_save_vol"]').click();
  await page.locator('.tree-vol', { hasText: '第一卷' }).waitFor();
  await page.locator('[data-a="st_vol_add_ch"]').click();
  await page.locator('#title').fill('第一章 初遇');
  await page.locator('#body').fill('雨声渐大。');
  await page.locator('[data-a="done"]').click();
  await page.locator('[data-a="st_new_scene"]').click();
  await page.locator('#scTitle').fill('修车铺夜谈');
  await page.locator('#scPov').fill('林北');
  await page.locator('[data-a="st_save_scene"]').click();
  await page.locator('#body').fill('门口风铃响了。');
  await page.locator('[data-a="done"]').click();
  await page.locator('.tree-scene', { hasText: '修车铺夜谈' }).waitFor();

  // 1.5 章节细纲：宽屏双栏长细纲 + 自动保存 + 快捷插入 + 正文自动展开对照 + 场景可见所属章细纲
  await page.locator('[data-a="st_ch_outline"]').click();
  await page.locator('#modal.outline-modal').waitFor();
  await page.locator('#moOutSummary').fill('雨夜旧城开场');
  await page.locator('#moOutTarget').fill('3000');
  await page.locator('.out-chip', { hasText: '+ 起' }).click();
  await page.locator('#moOutMd').fill('### 【起】雨夜惊变\n- 修车铺门外传来急促脚步\n> 伏笔：怀表倒转');
  // 不点任何手动保存按钮，直接添加节拍并打开正文对照写作，验证自动保存不丢字
  await page.locator('[data-a="st_beat_add"]').click();
  await page.locator('#btTitle').fill('起·风铃响动');
  await page.locator('#btSummary').fill('修车铺门口出现来客');
  await page.locator('[data-a="st_beat_save"]').click();
  await page.locator('.beat-item', { hasText: '起·风铃响动' }).waitFor();
  await page.locator('.beat-chk').click();
  await page.locator('.beat-item.done').waitFor();
  // 点「打开正文对照写作」后，细纲栏应自动展开并直接渲染长细纲与节拍
  await page.locator('#modal [data-a="st_out_write"]').click();
  await page.locator('#edOutline .out-md-view', { hasText: '修车铺门外传来急促脚步' }).waitFor();
  await page.locator('#edOutline', { hasText: '起·风铃响动' }).waitFor();
  // 切换侧栏到「长细纲」直接编辑并切回「对照」验证实时自动保存
  await page.locator('#edOutline .ed-out-seg [data-a="st_ed_out_tab"][data-id="long"]').click();
  await page.locator('#edOutMd').fill('### 【起】雨夜惊变\n- 修车铺门外传来急促脚步\n- 门铃连响三声');
  await page.locator('#edOutline .ed-out-seg [data-a="st_ed_out_tab"][data-id="read"]').click();
  await page.locator('#edOutline .out-md-view', { hasText: '门铃连响三声' }).waitFor();
  await page.locator('[data-a="done"]').click();
  await page.locator('.ch-outline-strip', { hasText: '1/1 节拍' }).waitFor();
  // 打开该章节下的「场景」正文时，同样自动展示所属章节细纲
  await page.locator('.tree-scene .scene-main', { hasText: '修车铺夜谈' }).click();
  await page.locator('#edOutline .out-md-view', { hasText: '门铃连响三声' }).waitFor();
  await page.locator('[data-a="done"]').click();

  // 1.6 正文双版比对（左 GPT / 右 Gemini）：差异高亮、只看差异、逐段采纳并写入正文
  await page.locator('.tree-ch [data-a="edit"]', { hasText: '第一章 初遇' }).click();
  await page.locator('.ed-cmp-btn').click();
  await page.locator('#modal.cmp-modal').waitFor();
  await page.locator('#cmpLeftText').fill('雨夜的旧城格外安静。\n\n林北推开木门，听见风铃轻响。');
  await page.locator('#cmpRightText').fill('雨夜的旧城格外安静。\n\n林北推开铁门，听见一阵急促的风铃声。\n\n门外闪过一道人影。');
  await page.locator('.cmp-edit-bar [data-a="st_cmp_tab"][data-id="diff"]').click();
  await page.locator('.cmp-head-l', { hasText: 'GPT 版' }).waitFor();
  await page.locator('.cmp-head-r', { hasText: 'Gemini 版' }).waitFor();
  await page.locator('.cmp-cell-l .diff-del', { hasText: '木' }).waitFor();
  await page.locator('.cmp-cell-r .diff-ins', { hasText: '铁' }).waitFor();
  // 开启「只看差异」后相同段落隐藏
  await page.locator('[data-a="st_cmp_only"]').click();
  assert.equal(await page.locator('.cmp-row-equal').count(), 0, '只看差异模式应隐藏完全相同段落');
  // 差异导航与逐段采纳右版 Gemini
  await page.locator('[data-a="st_cmp_nav"][data-id="next"]').click();
  await page.locator('.cmp-diff-block.is-focus').waitFor();
  await page.locator('.cmp-diff-block').first().locator('[data-a="st_cmp_pick"]', { hasText: '用右版' }).click();
  await page.locator('[data-a="st_cmp_tab"][data-id="merged"]').click();
  await page.locator('.cmp-merged-box', { hasText: '铁门' }).waitFor();
  await page.locator('[data-a="st_cmp_apply"][data-id="merge"]').click();
  const mergedBody = await page.locator('#body').inputValue();
  assert.ok(mergedBody.includes('雨夜的旧城格外安静。') && mergedBody.includes('铁门'), '合并结果应实时写入编辑器正文');
  await page.locator('.ed-cmp-btn .out-dot').waitFor();
  await page.locator('[data-a="done"]').click();

  // 2. 跨书共享世界观
  await page.locator('.side [data-a="nav"][data-id="lore"]').click();
  await page.locator('[data-a="st_univs"]').click();
  await page.locator('#univName').fill('旧城宇宙');
  await page.locator('[data-a="st_create_univ"]').click();
  await page.locator('#modal [data-a="close"]').click();
  await page.locator('.univ-bar', { hasText: '旧城宇宙' }).waitFor();

  // 3. 伏笔追踪
  await page.locator('.side [data-a="nav"][data-id="foreshadow"]').click();
  await page.locator('[data-a="st_fs_new"]').click();
  await page.locator('#fsTitle').fill('生锈怀表');
  await page.locator('[data-a="st_fs_save"]').click();
  await page.locator('.fs-card', { hasText: '生锈怀表' }).waitFor();
  await page.locator('[data-a="st_fs_clue"]').click();
  await page.locator('#clueNote').fill('指针倒转三格');
  await page.locator('[data-a="st_fs_clue_save"]').click();
  await page.locator('.clue-row', { hasText: '指针倒转三格' }).waitFor();

  // 4. 人物卡图片 + Markdown 渲染与预览模式 + 人物关系图
  const tinyPngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  for (const roleName of ['林北', '陈默']) {
    await page.locator('.side [data-a="nav"][data-id="role"]').click();
    await page.locator('header [data-a="new"][data-id="role"]').click();
    await page.locator('#title').fill(roleName);
    await page.locator('#detail').fill('巡夜人');
    if (roleName === '林北') {
      await page.locator('#body').fill('## 外观特征\n- **能力**：修复钟表\n- [x] 已激活\n\n| 项目 | 数值 |\n| --- | --- |\n| 敏捷 | S |\n\n<script>window.__xss=1</script>');
      // 切换编辑器到「分栏」实时预览 Markdown 并校验表格、标题、待办与防 XSS
      await page.locator('.md-seg [data-a="mdmode"][data-id="split"]').click();
      await page.locator('#mdPreview h2', { hasText: '外观特征' }).waitFor();
      await page.locator('#mdPreview strong', { hasText: '能力' }).waitFor();
      await page.locator('#mdPreview table.md-table td', { hasText: '敏捷' }).waitFor();
      await page.locator('#mdPreview .md-tasks li.done').waitFor();
      assert.equal(await page.evaluate(() => window.__xss || 0), 0, 'Markdown 渲染不得执行内嵌脚本');
      // 切回编辑模式以便后续测试
      await page.locator('.md-seg [data-a="mdmode"][data-id="edit"]').click();
      const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.locator('[data-a="st_role_img_pick"]').click()]);
      await picker.setFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: tinyPngBuf });
      await page.locator('.role-gal-item').waitFor();
    }
    await page.locator('[data-a="done"]').click();
  }
  await page.locator('.role-thumb').waitFor();
  // 人物卡片列表应直接渲染 Markdown 标题与加粗，不显示原始 ## 符号
  await page.locator('.entry .md-view.md-card h3', { hasText: '外观特征' }).waitFor();
  await page.locator('.entry .md-view.md-card strong', { hasText: '能力' }).waitFor();
  await page.locator('.side [data-a="nav"][data-id="relgraph"]').click();
  await page.locator('.rel-node', { hasText: '林北' }).waitFor();
  await page.locator('.rel-node .rel-avatar img').waitFor();
  await page.locator('[data-a="st_rel_new"]').click();
  await page.locator('#relLabel').fill('搭档');
  await page.locator('[data-a="st_rel_save"]').click();
  await page.locator('.edge-label', { hasText: '搭档' }).waitFor();

  // 5. 无限故事画布
  await page.locator('.side [data-a="nav"][data-id="canvas"]').click();
  await page.locator('[data-a="st_cv_new"]').click();
  await page.locator('#cvName').fill('第一卷白板');
  await page.locator('[data-a="st_cv_save_meta"]').click();
  await page.locator('[data-a="st_cv_add_text"]').click();
  await page.locator('#cvNodeTitle').fill('起风');
  await page.locator('#cvNodeText').fill('旧城停电引发事件');
  await page.locator('[data-a="st_cv_node_save"]').click();
  await page.locator('.cv-node', { hasText: '起风' }).waitFor();
  await page.locator('[data-a="st_cv_add_ref"]').click();
  await page.locator('[data-a="st_cv_node_save"]').click();
  assert.equal(await page.locator('.cv-node').count(), 2);

  // 6. 同步页验证 GitHub 私有仓库云同步卡片渲染
  await page.locator('.side [data-a="nav"][data-id="sync"]').click();
  await page.locator('.ghs-card', { hasText: 'GitHub 私有仓库云同步' }).waitFor();

  // 验证手机端（360px）全部新视图、编辑器置顶细纲与更新页零横向溢出
  await page.setViewportSize({ width: 360, height: 780 });
  for (const target of ['chapter', 'foreshadow', 'relgraph', 'canvas', 'lore', 'sync']) {
    await page.evaluate(p => document.querySelector('.side [data-a="nav"][data-id="' + p + '"]')?.click(), target);
    await delay(120);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, target + ' 手机端存在横向溢出 ' + overflow + 'px');
  }
  // 手机端卷章场景树几何检查：分卷标签不竖排、场景操作栏不越出卡片边框
  await page.evaluate(() => document.querySelector('.side [data-a="nav"][data-id="chapter"]')?.click());
  await delay(100);
  const treeGeo = await page.evaluate(() => {
    const ch = document.querySelector('.tree-ch');
    const tag = ch?.querySelector('.meta .tag');
    const sc = ch?.querySelector('.tree-scene');
    const ops = sc?.querySelector('.scene-ops');
    return {
      tagH: tag ? tag.getBoundingClientRect().height : 0,
      chRight: ch ? ch.getBoundingClientRect().right : 0,
      opsRight: ops ? ops.getBoundingClientRect().right : 0,
    };
  });
  assert.ok(treeGeo.tagH > 0 && treeGeo.tagH <= 32, '手机端分卷标签不应竖排折行，高度=' + treeGeo.tagH);
  assert.ok(treeGeo.opsRight <= treeGeo.chRight + 1, '手机端场景按钮不应越出章节卡片右边框');

  // 手机端打开带细纲的章节正文：细纲置顶、正文左右留白 >= 16px、顶栏双行不挤爆不重叠、零横向溢出
  await page.locator('.tree-ch [data-a="edit"]', { hasText: '第一章 初遇' }).click();
  await page.locator('#edOutline .out-md-view', { hasText: '门铃连响三声' }).waitFor();
  const mobGeo = await page.evaluate(() => {
    const o = document.querySelector('#edOutline').getBoundingClientRect();
    const b = document.querySelector('#body').getBoundingClientRect();
    const t = document.querySelector('#title').getBoundingClientRect();
    const hint = document.querySelector('#hint').getBoundingClientRect();
    const mdBtns = [...document.querySelectorAll('.md-seg button')].filter(el => el.offsetParent !== null).map(el => el.getBoundingClientRect());
    const mainRow = document.querySelector('.editbar-main').getBoundingClientRect();
    const toolRow = document.querySelector('.editbar-tools').getBoundingClientRect();
    return {
      oTop: o.top, bTop: b.top,
      bLeft: b.left, bRight: b.right, tLeft: t.left,
      hintH: hint.height,
      maxMdBtnH: Math.max(...mdBtns.map(r => r.height)),
      twoRows: toolRow.top >= mainRow.bottom - 1,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.ok(mobGeo.oTop < mobGeo.bTop, '手机端细纲应置顶在正文上方');
  assert.ok(mobGeo.bLeft >= 16 && mobGeo.bRight <= 344, `手机端正文应有舒适左右边距 (left=${mobGeo.bLeft}, right=${mobGeo.bRight})`);
  assert.ok(mobGeo.tLeft >= 16, '手机端标题应有左侧留白');
  assert.ok(mobGeo.twoRows, '手机端编辑顶栏应分为两行避免挤压');
  assert.ok(mobGeo.hintH <= 26, '手机端保存状态不应多行竖排，高度=' + mobGeo.hintH);
  assert.ok(mobGeo.maxMdBtnH <= 38, '手机端编辑/预览按钮不应竖排折行，高度=' + mobGeo.maxMdBtnH);
  assert.ok(mobGeo.overflow <= 1, '手机端分栏编辑器存在横向溢出 ' + mobGeo.overflow + 'px');
  // 手机端打开双版比对弹窗：左右并排与上下整合模式均须零横向溢出
  await page.locator('.ed-cmp-btn').click();
  await page.locator('#modal.cmp-modal').waitFor();
  await page.locator('.cmp-cell-l .diff-del').first().waitFor();
  await page.locator('.cmp-cell-r .diff-ins').first().waitFor();
  const mobCmpSplitOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobCmpSplitOverflow <= 1, '手机端双版并排比对存在横向溢出 ' + mobCmpSplitOverflow + 'px');
  await page.locator('[data-a="st_cmp_layout"]').click();
  await page.locator('.cmp-unified').waitFor();
  const mobCmpUniOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobCmpUniOverflow <= 1, '手机端双版上下整合模式存在横向溢出 ' + mobCmpUniOverflow + 'px');
  await page.locator('#modal [data-a="close"]').first().click();

  // 手机端切换 Markdown 预览模式亦须零横向溢出
  await page.locator('.md-seg [data-a="mdmode"][data-id="preview"]').click();
  await page.locator('#mdPreview').waitFor();
  const mobPrevOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobPrevOverflow <= 1, '手机端 Markdown 预览存在横向溢出 ' + mobPrevOverflow + 'px');
  await page.locator('.md-seg [data-a="mdmode"][data-id="edit"]').click();
  await page.locator('[data-a="done"]').click();
  assert.deepEqual(errs, [], '页面存在运行时错误');
});
