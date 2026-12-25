'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { randomBytes } = require('node:crypto');
const mcp = require('../mcp-tools');
const { merge } = require('../merge');

const studioTools = [
  'universes_list', 'universe_read', 'universe_create', 'universe_update', 'book_bind_universe', 'record_share_to_universe',
  'story_tree', 'volumes_list', 'volume_create', 'volume_update', 'scenes_list', 'scene_read', 'scene_create', 'scene_update', 'scenes_reorder',
  'foreshadows_list', 'foreshadow_read', 'foreshadow_create', 'foreshadow_update', 'foreshadow_add_clue',
  'character_graph_get', 'relations_list', 'relation_create', 'relation_update', 'role_layout_update',
  'canvases_list', 'canvas_read', 'canvas_create', 'canvas_update', 'canvas_node_upsert', 'canvas_node_delete', 'canvas_edge_upsert', 'canvas_edge_delete',
];

function createHarness(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, 'inkdesk-studio-'));
  t.after(() => {
    if (path.dirname(home) === tmp && /^inkdesk-studio-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  let records = [], seq = 1, time = 1000;
  const id = () => 'st_' + seq++;
  const ctx = {
    home, id,
    get records() { return records; },
    state: () => ({ on: false, addresses: [], paired: false, until: 0, code: '', lastSync: 0, error: '', stamp: 's1', mcp: { name: 'test', lastSeen: 0, tools: mcp.tools().length } }),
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

test('全部 88 个 MCP 工具注册完整，33 个工坊工具严格遵守只读隔离与并发控制', t => {
  const all = mcp.tools(false);
  const ro = mcp.tools(true);
  assert.equal(all.length, 88);
  assert.equal(ro.length, 34);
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

  // 6. 备份导入 ID 重映射验证
  const bk = call('backup_create', { fileName: 'studio-full.json' });
  const imp = call('backup_import', { fileName: bk.fileName, source: 'exports' });
  assert.equal(imp.count, ctx.records.length / 2);
  const importedBooks = imp.books;
  assert.equal(importedBooks.length, 2);
  const importedTree = call('story_tree', { bookId: importedBooks[0].id });
  assert.equal(importedTree.totalScenes, 2);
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

  // 4. 人物关系图
  for (const roleName of ['林北', '陈默']) {
    await page.locator('.side [data-a="nav"][data-id="role"]').click();
    await page.locator('header [data-a="new"][data-id="role"]').click();
    await page.locator('#title').fill(roleName);
    await page.locator('#detail').fill('巡夜人');
    await page.locator('[data-a="done"]').click();
  }
  await page.locator('.side [data-a="nav"][data-id="relgraph"]').click();
  await page.locator('.rel-node', { hasText: '林北' }).waitFor();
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

  // 验证手机端（360px）全部 5 个新视图零横向溢出
  await page.setViewportSize({ width: 360, height: 780 });
  for (const target of ['chapter', 'foreshadow', 'relgraph', 'canvas', 'lore']) {
    await page.evaluate(p => document.querySelector('.side [data-a="nav"][data-id="' + p + '"]')?.click(), target);
    await delay(120);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, target + ' 手机端存在横向溢出 ' + overflow + 'px');
  }
  assert.deepEqual(errs, [], '页面存在运行时错误');
});
