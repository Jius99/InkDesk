'use strict';

const { createHash } = require('node:crypto');

// 同步版本和设备时钟不参与正文、归属或状态的比较。
const fields = ['type', 'bookId', 'title', 'body', 'tag', 'deleted', 'pinned', 'archived', 'order'];
const suffix = '（冲突副本）';

function stable(value) {
  if (value === undefined) return '';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
}

function conflictCopy(change) {
  // 同一个离线版本在响应丢失后可能重发。即使副本已被编辑或移入回收站，
  // 它的 ID 也能标识这次冲突，避免重试覆盖副本或再次生成。
  const digest = createHash('sha256').update(change.id + ':' + change.rev).digest('hex');
  const id = 'c_' + digest.slice(0, 30);
  const rev = 'r_' + digest.slice(30, 60);
  return {
    ...change, id, rev, base: rev, deleted: false, archived: false,
    title: change.title.endsWith(suffix) ? change.title : change.title + suffix,
  };
}

function merge(records, changes) {
  const byId = new Map(records.map(row => [row.id, { ...row, base: row.rev }]));
  const conflicts = [];
  for (const change of changes) {
    const current = byId.get(change.id);
    if (change.rev === change.base || current?.rev === change.rev) continue;
    if (!current || current.rev === change.base) {
      byId.set(change.id, { ...change, base: change.rev });
      continue;
    }

    // 两边都删除时尊重删除意图，即使回收站里的文本略有不同。
    if (current.deleted && change.deleted) continue;
    if (fields.every(key => current[key] === change[key]) && stable(current.meta) === stable(change.meta)) continue;

    const copy = conflictCopy(change);
    if (!byId.has(copy.id)) {
      byId.set(copy.id, copy);
      conflicts.push(copy.id);
    }
  }
  return { records: [...byId.values()], conflicts };
}

module.exports = { merge };
