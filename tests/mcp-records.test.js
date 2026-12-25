'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const register = require('../mcp-records');
const { merge } = require('../merge');

const tools = new Map();
register((name, description, props, required, handler, mode) => {
  assert.ok(!tools.has(name), name);
  tools.set(name, { description, props, required, handler, mode });
});

// 每次调用拿到不可变的书库视图，并使用生产版 merge 检查版本及写入结果。
function fixture() {
  let records = [], seq = 1, time = 1000;
  const id = () => 'id' + seq++;
  const commits = [];
  function call(name, args = {}) {
    const tool = tools.get(name);
    assert.ok(tool, name);
    for (const k of tool.required) assert.ok(Object.hasOwn(args, k), name + ' 缺少 ' + k);
    const before = commits.length;
    const result = tool.handler(Object.freeze(args), {
      records: Object.freeze(records), id,
      create(type, patch) {
        return { id: id(), type, bookId: '', rev: id(), base: '', created: ++time, updated: time, order: time,
          deleted: false, archived: false, pinned: false, tag: '', title: '', body: '', ...patch };
      },
      edit(r, patch) { return { ...r, ...patch, updated: ++time, base: r.rev, rev: id() }; },
      commit(changes) {
        assert.notEqual(tool.mode, 'read');
        assert.equal(commits.length, before, '一次调用只能提交一次');
        assert.equal(new Set(changes.map(r => r.id)).size, changes.length);
        const merged = merge(records, changes);
        assert.deepEqual(merged.conflicts, []);
        records = merged.records.map(Object.freeze);
        commits.push(changes);
      },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result, '工具返回值必须可序列化');
    return result;
  }
  const create = (name = '海边的列车') => call('book_create', { name }).id;
  return { call, create, commits };
}

test('工具名、必填项和操作模式完整，只有移入回收站属于破坏性操作', () => {
  assert.equal(tools.size, 37);
  for (const [name, tool] of tools) {
    assert.ok(tool.description.length > 3);
    assert.equal(typeof tool.handler, 'function');
    for (const key of tool.required) assert.ok(Object.hasOwn(tool.props, key), name + ' ' + key);
    const write = /_(create|update|write|move|copy|replace|convert|reorder|restore)$/.test(name);
    assert.equal(tool.mode, name === 'record_remove' ? 'destructive' : write ? 'write' : 'read');
  }
});

test('作品、章节、分卷拼书、字数、搜索及 Unicode 分页', () => {
  const { call } = fixture();
  const b = call('book_create', { name: ' 夏夜 ', description: '海上旅途' });
  assert.equal(b.bookId, b.id);
  const bookId = b.id;
  assert.equal(call('record_read', { id: b.id }).markdown, '海上旅途');
  call('book_update', { bookId, name: '夜航', expectedRev: b.rev });
  const a = call('node_create', { bookId, title: '归航', order: 3, tag: '下卷', markdown: '灯塔' });
  call('node_create', { bookId, title: '漂流', order: 2, tag: '上卷', markdown: '甲 板' });
  const c = call('node_create', { bookId, title: '起航', order: 1, tag: '上卷' });
  const body = '船🚢离港。\nOpen Sea';
  const written = call('content_write', { bookId, nodeId: c.id, markdown: body, expectedRev: c.rev });
  assert.equal(written.nodeId, c.id);
  const outline = call('book_outline', { bookId, limit: 2 });
  assert.equal(outline.nextOffset, 2);
  assert.deepEqual(outline.items.map(r => r.title), ['起航', '漂流']);
  assert.equal(call('book_outline', { bookId, offset: outline.nextOffset }).items[0].id, a.id);
  assert.equal(call('book_outline', { bookId, tag: '上卷' }).total, 2);
  const opened = call('book_open', { bookId });
  assert.equal(opened.name, '夜航');
  assert.equal(opened.total, 3);
  assert.equal(opened.words, body.replace(/\s/g, '').length + 4);
  const hit = call('search', { query: 'open sea' }).items[0];
  assert.equal(hit.id, c.id);
  assert.equal(hit.field, 'markdown');
  assert.equal(call('search', { bookId, query: '下卷' }).items[0].field, 'tag');
  assert.equal(call('books_list').items[0].chapters, 3);
  for (const [tool, key, expected] of [
    ['node_content_read', 'markdown', body],
    ['compile_book', 'text', ['夜航', '上卷', '起航', body, '漂流', '甲 板', '下卷', '归航', '灯塔'].join('\n\n')],
  ]) {
    let offset = 0, text = '';
    do {
      const page = call(tool, { bookId, ...(key === 'markdown' ? { nodeId: c.id } : {}), offset, limit: 2 });
      assert.ok(page[key].isWellFormed(), '分页不能拆开代理对');
      assert.ok(page[key].length <= 2);
      text += page[key];
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(text, expected);
  }
  assert.throws(() => call('node_content_read', { bookId, nodeId: c.id, offset: 2 }), /字符中间/);
  assert.throws(() => call('books_list', { limit: 101 }), /分页/);
  assert.throws(() => call('search', { query: '   ' }), /关键词/);
});

test('角色、设定和事件按所属作品校验，详细资料用 markdown 往返', () => {
  const { call, create, commits } = fixture();
  const bookId = create(), other = create('铁道');
  for (const [stem, key, label, list] of [
    ['role', 'roleId', 'name', 'roles_list'], ['world', 'id', 'title', 'world_list'],
    ['timeline', 'id', 'title', 'timeline_list'],
  ]) {
    const r = call(stem + '_create', { bookId, [label]: '夜航者', markdown: '# 经历\n乘船', tag: '港口' });
    const where = { bookId, [key]: r.id };
    const changed = call(stem + '_update', { ...where, [label]: '灯塔', expectedRev: r.rev });
    const read = call(stem + '_read', where);
    assert.equal(read.markdown, '# 经历\n乘船');
    assert.equal(read.rev, changed.rev);
    assert.equal(call(list, { bookId, tag: '港口' }).items[0].title, '灯塔');
    const before = commits.length;
    assert.throws(() => call(stem + '_update', { ...where, bookId: other, tag: '错书' }), /不属于/);
    assert.throws(() => call('node_update', { bookId, nodeId: r.id, title: '错类' }), /类型/);
    assert.throws(() => call(stem + '_update', { ...where, tag: '覆盖', expectedRev: r.rev }), /版本冲突/);
    assert.throws(() => call(stem + '_update', where), /字段/);
    assert.equal(commits.length, before);
  }
  const stats = call('stats_get', { bookId });
  assert.equal(stats.roles + stats.worldEntries + stats.events, 3);
  assert.equal(stats.words, 0);
  assert.equal(call('search', { query: '乘船', type: 'lore' }).total, 1);
});

test('未归属灵感、置顶、归档、跨书移动及转换保持原文', () => {
  const { call, create, commits } = fixture();
  const bookId = create(), dest = create('新书');
  const idea = call('idea_create', { markdown: '桥头的钟', tag: '伏笔', pinned: true });
  const ideaId = idea.id;
  call('idea_create', { markdown: '别处的钟', bookId });
  assert.equal(call('ideas_list').items[0].id, ideaId);
  assert.equal(call('ideas_list', { bookId: '' }).total, 1);
  assert.equal(call('ideas_list', { bookId, pinned: true }).total, 0);
  assert.throws(() => call('idea_convert', { ideaId, type: 'chapter' }), /作品/);
  call('record_move', { id: ideaId, bookId: '', targetBookId: bookId });
  call('idea_update', { ideaId, archived: true });
  assert.equal(call('stats_get', { bookId }).archivedIdeas, 1);
  assert.equal(call('ideas_list', { bookId, archived: false }).total, 1);
  assert.throws(() => call('idea_update', { ideaId, bookId: dest, markdown: '错书' }), /不属于/);
  const chapter = call('idea_convert', { ideaId, type: 'chapter' });
  assert.equal(chapter.title, '第1章');
  assert.equal(chapter.tag, '');
  assert.equal(call('node_content_read', { nodeId: chapter.id, bookId }).markdown, '桥头的钟');
  const role = call('idea_convert', { ideaId, type: 'role', bookId: dest, title: '守钟人' });
  assert.equal(role.bookId, dest);
  assert.equal(call('idea_read', { ideaId }).markdown, '桥头的钟');
  const before = commits.length;
  assert.throws(() => call('record_move', { id: chapter.id, targetBookId: '' }), /作品/);
  assert.throws(() => call('record_move', { id: role.id, targetBookId: chapter.id }), /作品/);
  assert.throws(() => call('record_move', { id: bookId, targetBookId: dest }), /不能归入/);
  assert.equal(commits.length, before);
  const copy = call('record_copy', { id: chapter.id, targetBookId: dest });
  assert.notEqual(copy.id, chapter.id);
  assert.equal(copy.bookId, dest);
  assert.equal(call('record_move', { id: ideaId, targetBookId: '' }).bookId, '');
});

test('局部改写按字面匹配，旧版本、歧义和无效改写均不提交', () => {
  const { call, commits } = fixture();
  const idea = call('idea_create', { markdown: 'a.* a.*' });
  const params = { id: idea.id, expectedRev: idea.rev, oldText: 'a.*', newText: '$&$1' };
  assert.throws(() => call('content_replace', params), /多处/);
  assert.throws(() => call('content_replace', { ...params, oldText: '出发' }), /没有找到/);
  assert.throws(() => call('content_replace', { ...params, oldText: '' }), /不能为空/);
  assert.equal(commits.length, 1);
  const result = call('content_replace', { ...params, all: true });
  assert.equal(result.matches, 2);
  assert.equal(call('record_read', { id: idea.id }).markdown, '$&$1 $&$1');
  assert.throws(() => call('content_replace', { ...params, all: true }), /版本冲突/);
  assert.equal(call('idea_update', { ideaId: idea.id, tag: '' }).unchanged, true);
  assert.equal(commits.length, 2);
});

test('原子排序拒绝漏项、混入、重复和过期版本', () => {
  const { call, create, commits } = fixture();
  const bookId = create(), other = create('别处');
  const a = call('node_create', { bookId });
  const b = call('node_create', { bookId });
  const x = call('node_create', { bookId: other });
  const args = { bookId, type: 'chapter', ids: [b.id, a.id] };
  const before = commits.length;
  for (const ids of [[b.id], [b.id, b.id], [b.id, x.id]]) {
    assert.throws(() => call('records_reorder', { ...args, ids }), /全部同类/);
  }
  assert.throws(() => call('records_reorder', { ...args, expectedRevs: [b.rev] }), /等长/);
  assert.throws(() => call('records_reorder', { ...args, expectedRevs: [b.rev, x.rev] }), /版本冲突/);
  assert.equal(commits.length, before);
  const ok = call('records_reorder', { ...args, expectedRevs: [b.rev, a.rev] });
  assert.equal(ok.changed, 2);
  assert.equal(commits.at(-1).length, 2);
  assert.deepEqual(call('book_outline', { bookId }).items.map(r => r.id), args.ids);
  assert.equal(call('records_reorder', args).changed, 0);
  assert.equal(commits.length, before + 1);
});

test('作品进回收站后下属内容不可访问，恢复不影响单独删除的内容，整书复制重建关联', () => {
  const { call, create, commits } = fixture();
  const bookId = create();
  const a = call('node_create', { bookId, markdown: '雨季' });
  const b = call('node_create', { bookId, markdown: '雨季结束' });
  const where = { bookId, nodeId: a.id };
  const removed = call('record_remove', { id: b.id, expectedRev: b.rev });
  assert.throws(() => call('record_read', { id: b.id }), /回收站/);
  assert.equal(call('record_read', { id: b.id, includeDeleted: true }).markdown, '雨季结束');
  call('record_remove', { id: bookId });
  assert.equal(call('books_list').total, 0);
  assert.equal(call('stats_get').words, 0);
  assert.equal(call('search', { query: '雨季' }).total, 0);
  assert.equal(call('trash_list', { bookId }).total, 2);
  assert.throws(() => call('node_content_read', where), /回收站/);
  assert.throws(() => call('content_write', { ...where, markdown: '不能写' }), /回收站/);
  assert.throws(() => call('record_restore', { id: b.id }), /先恢复作品/);
  assert.throws(() => call('idea_create', { bookId, markdown: '不能新建' }), /回收站/);
  call('record_restore', { id: bookId });
  assert.equal(call('book_outline', { bookId }).total, 1);
  const copy = call('record_copy', { id: bookId });
  assert.equal(copy.copiedCount, 1);
  assert.equal(commits.at(-1).length, 2);
  const child = call('book_outline', { bookId: copy.id }).items[0];
  assert.notEqual(child.id, a.id);
  assert.equal(child.bookId, copy.id);
  assert.throws(() => call('record_restore', { id: b.id, expectedRev: b.rev }), /版本冲突/);
  call('record_restore', { id: b.id, expectedRev: removed.rev });
  assert.equal(call('trash_list').total, 0);
  assert.equal(call('search', { query: '雨季', bookId }).total, 2);
});
