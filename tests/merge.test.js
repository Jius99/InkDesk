'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { merge } = require('../merge');

const record = (overrides = {}) => ({
  id: 'line1', type: 'idea', bookId: 'book1', title: '雨夜', body: '修理铺还亮着灯。',
  tag: '场景', created: 1, updated: 20, deleted: false, pinned: false, archived: false,
  order: 0, rev: 'server', base: 'server', ...overrides,
});
const edit = (overrides = {}) => record({ rev: 'phone', base: 'old', body: '灯忽然灭了。', ...overrides });

test('新增和正常更新按版本合并，保留未改动记录和列表顺序，输入只读', () => {
  const original = Object.freeze(record());
  const other = Object.freeze(record({ id: 'other' }));
  const update = Object.freeze(edit({ base: original.rev, updated: 10 }));
  const fresh = Object.freeze(edit({ id: 'new', base: '', rev: 'fresh', bookId: '' }));
  const result = merge(Object.freeze([original, other]), Object.freeze([update, fresh]));
  assert.deepEqual(result, {
    records: [{ ...update, base: 'phone' }, other, { ...fresh, base: 'fresh' }], conflicts: [],
  });
  assert.deepEqual(merge(result.records, [update, fresh]), result);
});

test('当前版本、过期的干净记录及仅时间戳不同的并发更新不产生副本', () => {
  const host = record();
  const sameVersion = record({ base: 'old' });
  const stale = edit({ base: 'phone' });
  const equivalent = record({ base: 'old', rev: 'new', created: 77, updated: 99 });
  assert.deepEqual(merge([host], [sameVersion, stale, equivalent]), { records: [host], conflicts: [] });
});

test('并发改正文保留两份，重复提交、编辑副本、删除副本后重试均不重复创建', () => {
  const host = record();
  const mobile = edit({ archived: true });
  const first = merge([host], [mobile, mobile]);
  assert.equal(first.records.length, 2);
  const [kept, copy] = first.records;
  assert.deepEqual(kept, host);
  assert.deepEqual(first.conflicts, [copy.id]);
  assert.match(copy.id, /^[a-zA-Z0-9_-]+$/);
  assert.notEqual(copy.id, host.id);
  assert.notEqual(copy.rev, mobile.rev);
  assert.deepEqual(copy, {
    ...mobile, title: '雨夜（冲突副本）', id: copy.id, rev: copy.rev, base: copy.rev, archived: false,
  });
  assert.deepEqual(merge([host], [mobile]), first);
  for (const version of [copy, { ...copy, body: '已整理', rev: 'v2', base: 'v2' },
    { ...copy, deleted: true, rev: 'v3', base: 'v3' }]) {
    const stored = [kept, version];
    assert.deepEqual(merge(stored, [mobile]), { records: stored, conflicts: [] });
  }
});

test('双方都删除保持在回收站，单端正常删除及恢复仍可按版本完成', () => {
  const host = record();
  const remove = record({ deleted: true, rev: 'removed' });
  const trash = { ...remove, base: 'removed' };
  assert.deepEqual(merge([host], [remove]), { records: [trash], conflicts: [] });
  assert.deepEqual(merge([trash], [edit({ deleted: true })]), { records: [trash], conflicts: [] });
  const restore = record({ base: 'removed', rev: 'restored' });
  assert.deepEqual(merge([trash], [restore]), { records: [{ ...restore, base: 'restored' }], conflicts: [] });
});

test('修改遇到删除时保留主机状态，并且手机内容可从活副本查看', () => {
  for (const deleted of [true, false]) {
    const host = record({ deleted });
    const change = edit({ deleted: !deleted, archived: true });
    const { records, conflicts } = merge([host], [change]);
    assert.deepEqual(records[0], host);
    assert.deepEqual(conflicts, [records[1].id]);
    assert.equal(records[1].body, change.body);
    assert.equal(records[1].deleted, false);
    assert.equal(records[1].archived, false);
  }
});

test('保留不同条目的并发变更，归属、标题、标签、归档、置顶与排序也参与比较', () => {
  const changes = [{ bookId: 'book2' }, { title: '清晨' }, { tag: '线索' },
    { archived: true }, { pinned: true }, { order: 1 }];
  const types = ['chapter', 'book', 'role', 'idea', 'lore', 'event'];
  const host = types.map((type, i) => record({ type, id: 'id' + i, bookId: type === 'book' ? '' : 'book1' }));
  const incoming = host.map((item, i) => ({ ...item, ...changes[i], rev: 'mine', base: 'old' }));
  const { records, conflicts } = merge(host, incoming);
  assert.deepEqual(records.slice(0, host.length), host);
  assert.equal(new Set(conflicts).size, host.length);
  assert.deepEqual(records.slice(host.length).map(row => row.type), types);
  assert.equal(records[host.length].bookId, 'book2');
  assert.equal(records[host.length + 1].bookId, '');
  assert.ok(records.every(row => row.rev === row.base));
});

test('离线新建碰到已有的同名 ID 也保留两份，后缀只加一次', () => {
  const mobile = edit({ base: '', title: '雨夜（冲突副本）' });
  const { records, conflicts } = merge([record()], [mobile]);
  assert.equal(conflicts.length, 1);
  assert.equal(records[1].title, mobile.title);
});
