'use strict';

// 写入只经过 ctx.commit。这里不读取文件、不缓存书库，也不接受客户端指定 id、rev 或时间戳。
const kinds = {
  chapter: ['章节', 'nodeId', 'node', 'book_outline', '分卷名'],
  role: ['角色', 'roleId', 'role', 'roles_list', '身份或阵营'],
  lore: ['设定', 'id', 'world', 'world_list', '设定分类'],
  event: ['时间线事件', 'id', 'timeline', 'timeline_list', '故事时间'],
  idea: ['灵感', 'ideaId', 'idea', 'ideas_list', '灵感标签'],
};
const types = ['book', ...Object.keys(kinds), 'world', 'volume', 'scene', 'foreshadow', 'relation', 'canvas'];
const sharedTypes = new Set(['role', 'lore', 'event', 'relation', 'foreshadow', 'canvas']);
const targets = ['chapter', 'role', 'lore', 'event', 'foreshadow'];
const string = (description, maxLength = 100) => ({ type: 'string', description, maxLength });
const bool = description => ({ type: 'boolean', description });
const choice = (description, values) => ({ type: 'string', description, enum: values });
const id = { ...string('记录 ID'), minLength: 1 };
const scope = { bookId: string('所属作品 ID。提供时核对归属，空串表示未归属的灵感') };
const expected = { expectedRev: { ...string('可选，传入上次读取的 rev。版本变更时停止写入'), minLength: 1 } };
const kind = choice('记录类型', types);
const order = { type: 'number', description: '排序值，越小越靠前。章节与时间线按此值排列' };
const markdown = string('完整正文，保留换行与 Markdown。详细资料可分小标题填写', 1000000);
const title = string('标题', 512);
const tag = string('标签', 256);
const offset = { type: 'integer', minimum: 0, description: '从 0 开始。取下一页时传回上次的 nextOffset' };
const page = { offset, limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页记录数，默认 30' } };
const textPage = { offset, limit: { type: 'integer', minimum: 2, maximum: 50000, description: '每页 UTF-16 单元数，默认 12000。分页不会拆开代理对' } };
const scopeId = r => (r.type === 'book' || r.type === 'world') ? r.id : r.bookId;
const count = text => text.replace(/\s/g, '').length; // 与写作台的字数显示一致。
const byOrder = (a, b) => a.order - b.order;
const recent = (a, b) => b.updated - a.updated;
const pinnedFirst = (a, b) => Number(b.pinned) - Number(a.pinned) || recent(a, b);

function bounds(args, text = false) {
  const start = args.offset ?? 0, limit = args.limit ?? (text ? 12000 : 30);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) ||
      limit < (text ? 2 : 1) || limit > (text ? 50000 : 100)) throw Error('分页参数超出范围');
  return [start, limit];
}
function list(rows, args, format = summary) {
  const [offset, limit] = bounds(args);
  return { total: rows.length, offset, limit, nextOffset: offset + limit < rows.length ? offset + limit : null,
    items: rows.slice(offset, offset + limit).map(format) };
}
function splitsPair(s, index) {
  return index > 0 && index < s.length && /[\uD800-\uDBFF]/.test(s[index - 1]) && /[\uDC00-\uDFFF]/.test(s[index]);
}
function clip(s, n) {
  return s.slice(0, splitsPair(s, n) ? n - 1 : n);
}
function part(s, args, key = 'markdown') {
  const [offset, limit] = bounds(args, true);
  if (splitsPair(s, offset)) throw Error('offset 位于字符中间，请使用上一页的 nextOffset');
  const end = offset + limit - Number(splitsPair(s, offset + limit));
  return { total: s.length, offset, limit, nextOffset: end < s.length ? end : null, [key]: s.slice(offset, end) };
}
function summary(r) {
  const { id, type, rev, created, updated, deleted, pinned, archived, order } = r;
  const title = clip(r.title, 512), tag = clip(r.tag, 256);
  const result = { id, type, rev, bookId: scopeId(r), title, tag, order, pinned, archived, deleted,
    created, updated, words: count(r.body), length: r.body.length, preview: clip(r.body, 100) };
  if (type === 'book' || type === 'role' || type === 'world') result.name = title;
  if (kinds[type]) result[kinds[type][1]] = id;
  if (type === 'book' && r.meta?.worldId) result.worldId = r.meta.worldId;
  if (r.meta && ['scene', 'foreshadow', 'relation', 'volume', 'world'].includes(type)) result.meta = r.meta;
  if (type === 'canvas') result.canvas = { nodes: Array.isArray(r.meta?.nodes) ? r.meta.nodes.length : 0, edges: Array.isArray(r.meta?.edges) ? r.meta.edges.length : 0 };
  if (title !== r.title || tag !== r.tag) result.metadataTruncated = true;
  return result;
}
function stats(rows) {
  const result = { books: 0, chapters: 0, volumes: 0, scenes: 0, words: 0, roles: 0, worldEntries: 0,
    events: 0, worlds: 0, foreshadows: 0, openForeshadows: 0, relations: 0, canvases: 0,
    ideas: 0, archivedIdeas: 0, lastUpdated: 0 };
  for (const r of rows) {
    result.lastUpdated = Math.max(result.lastUpdated, r.updated);
    switch (r.type) {
      case 'book': result.books++; break;
      case 'chapter': result.chapters++; result.words += count(r.body); break;
      case 'volume': result.volumes++; break;
      case 'scene': result.scenes++; result.words += count(r.body); break;
      case 'role': result.roles++; break;
      case 'lore': result.worldEntries++; break;
      case 'event': result.events++; break;
      case 'world': result.worlds++; break;
      case 'foreshadow':
        result.foreshadows++;
        if ((r.meta?.status || 'planted') === 'planted' || r.meta?.status === 'hinting') result.openForeshadows++;
        break;
      case 'relation': result.relations++; break;
      case 'canvas': result.canvases++; break;
      case 'idea': if (r.archived) result.archivedIdeas++; else result.ideas++; break;
    }
  }
  return result;
}
function book(ctx, bookId, allowDeleted = false) {
  const owner = ctx.records.find(r => r.id === bookId && r.type === 'book');
  if (!owner) throw Error('作品不存在或未指定作品');
  if (owner.deleted && !allowDeleted) throw Error('作品在回收站，请先恢复作品');
  return owner;
}
function container(ctx, id, allowDeleted = false) {
  const owner = ctx.records.find(r => r.id === id && (r.type === 'book' || r.type === 'world'));
  if (!owner) throw Error('作品或世界观不存在');
  if (owner.deleted && !allowDeleted) throw Error((owner.type === 'world' ? '世界观' : '作品') + '在回收站，请先恢复');
  return owner;
}
function checkOwner(ctx, type, bookId) {
  if (type === 'book' || type === 'world') {
    if (bookId !== '') throw Error('作品或世界观不能归入其他容器');
    return;
  }
  if ((type === 'idea' || type === 'canvas') && bookId === '') return;
  if (sharedTypes.has(type)) { container(ctx, bookId); return; }
  book(ctx, bookId);
}
function get(ctx, id, type, bookId, allowDeleted = false) {
  const r = ctx.records.find(x => x.id === id);
  if (!r || (type && r.type !== type)) throw Error('记录不存在或类型不符');
  if (bookId !== undefined && scopeId(r) !== bookId) throw Error('记录不属于指定作品');
  if (r.deleted && !allowDeleted) throw Error('记录在回收站，请先恢复');
  if (r.type !== 'book' && r.type !== 'world' && !(r.deleted && allowDeleted)) checkOwner(ctx, r.type, r.bookId);
  return r;
}
function visible(ctx, bookId, includeShared = false) {
  if (bookId !== undefined) {
    if (bookId === '') return ctx.records.filter(r => !r.deleted && (r.type === 'idea' || r.type === 'canvas') && !r.bookId);
    const owner = container(ctx, bookId);
    const ids = new Set([owner.id]);
    if (includeShared && owner.type === 'book' && owner.meta?.worldId) {
      const w = ctx.records.find(r => r.id === owner.meta.worldId && r.type === 'world' && !r.deleted);
      if (w) ids.add(w.id);
    }
    return ctx.records.filter(r => !r.deleted && (ids.has(scopeId(r)) && (scopeId(r) === owner.id || sharedTypes.has(r.type))));
  }
  const owners = new Set(ctx.records.filter(r => (r.type === 'book' || r.type === 'world') && !r.deleted).map(r => r.id));
  return ctx.records.filter(r => !r.deleted && (r.type === 'book' || r.type === 'world' ||
    (r.bookId ? owners.has(r.bookId) : (r.type === 'idea' || r.type === 'canvas'))));
}
function checkRev(r, rev) {
  if (rev !== undefined && r.rev !== rev) throw Error('版本冲突，请重新读取记录后再修改');
}
function create(ctx, type, fields) {
  const r = ctx.create(type, fields);
  ctx.commit([r]);
  return summary(r);
}
function edit(ctx, r, args, patch) {
  checkRev(r, args.expectedRev);
  const keys = Object.keys(patch);
  if (!keys.length) throw Error('请指定要修改的字段');
  if (keys.every(k => patch[k] === r[k])) return { ...summary(r), unchanged: true };
  const next = ctx.edit(r, patch);
  ctx.commit([next]);
  return summary(next);
}
function fields(args, map) {
  const result = {};
  for (const [input, key] of Object.entries(map)) {
    if (!Object.hasOwn(args, input)) continue;
    const value = args[input];
    if (input === 'name' && !value.trim()) throw Error('名称不能为空');
    result[key] = input === 'name' || key === 'tag' ? value.trim() : value;
  }
  return result;
}
function chapterTitle(ctx, bookId) {
  const n = ctx.records.filter(r => !r.deleted && r.bookId === bookId && r.type === 'chapter').length;
  return '第' + (n + 1) + '章';
}
function details(r, args) {
  return { ...summary(r), ...part(r.body, args) };
}

module.exports = function registerRecords(add) {
  const read = (name, desc, props, required, fn) => add(name, desc, props, required, fn, 'read');
  const write = (name, desc, props, required, fn) => add(name, desc, props, required, fn, 'write');
  read('books_list', '列出书架作品、章节数、正文字数和简介预览，排除回收站。', page, [], (args, ctx) => {
    const all = visible(ctx);
    const books = all.filter(r => r.type === 'book').sort((a, b) => a.created - b.created);
    const grouped = new Map(books.map(b => [b.id, [b]]));
    for (const r of all) if (r.type !== 'book' && r.bookId) grouped.get(r.bookId).push(r);
    return list(books, args, b => ({ ...summary(b), ...stats(grouped.get(b.id)) }));
  });
  read('book_open', '打开作品，返回书名、简介预览、统计和分页结构。章节的 tag 表示分卷。完整简介用 record_read。', {
    ...scope, ...page,
  }, ['bookId'], (args, ctx) => {
    const b = book(ctx, args.bookId);
    const all = visible(ctx, b.id);
    const children = all.filter(r => r.type !== 'book').sort((a, b) =>
      types.indexOf(a.type) - types.indexOf(b.type) || byOrder(a, b));
    return { ...summary(b), ...stats(all), ...list(children, args) };
  });
  const bookFields = { name: { ...string('作品名称', 120), minLength: 1 }, description: string('作品简介', 1000000) };
  const bookMap = { name: 'title', description: 'body' };
  write('book_create', '新建作品，返回 bookId 和 rev。', bookFields, ['name'],
    (args, ctx) => create(ctx, 'book', fields(args, bookMap)));
  write('book_update', '更新作品名称或简介，未提供的字段保持原样。', {
    ...scope, ...bookFields, ...expected,
  }, ['bookId'], (args, ctx) => edit(ctx, book(ctx, args.bookId), args, fields(args, bookMap)));

  for (const [type, [label, key, stem, listName, tagLabel]] of Object.entries(kinds)) {
    const idea = type === 'idea', chapter = type === 'chapter', role = type === 'role';
    const ownerKeys = idea ? [] : ['bookId'];
    const required = [...ownerKeys, key];
    const lookup = { ...scope, [key]: { ...id, description: label + ' ID' } };
    const locate = (ctx, a) => {
      if (!idea && !a.bookId) throw Error('必须指定所属作品');
      return get(ctx, a[key], type, a.bookId);
    };
    const flags = idea ? { pinned: bool('置顶'), archived: bool('归档') } : {};
    const props = { ...(role ? { name: string('角色姓名', 512) } : { title }),
      tag: { ...tag, description: tagLabel }, markdown, order, ...flags };
    const map = { [role ? 'name' : 'title']: 'title', tag: 'tag', markdown: 'body', order: 'order',
      ...(idea ? { pinned: 'pinned', archived: 'archived' } : {}) };
    const extra = idea ? '省略 bookId 查全部，空串查未归属；默认含已归档。' :
      chapter ? '按写作顺序排列，同一分卷使用相同 tag。' : '详细资料保存在 markdown 正文中。可传 includeShared 含绑定共享世界观条目。';
    const listProps = { ...scope, tag: props.tag, ...flags, ...page, ...(sharedTypes.has(type) ? { includeShared: bool('同时包含作品绑定共享世界观的条目') } : {}) };
    read(listName, '分页列出' + label + '，可按' + tagLabel + '精确筛选。' + extra,
      listProps, ownerKeys, (a, ctx) => {
        if (!idea && !a.bookId) throw Error('必须指定所属作品');
        const rows = visible(ctx, a.bookId, a.includeShared === true).filter(r => r.type === type &&
          (a.tag === undefined || r.tag === a.tag) && (a.archived === undefined || a.archived === r.archived) &&
          (a.pinned === undefined || a.pinned === r.pinned));
        return list(rows.sort(chapter || type === 'event' ? byOrder : pinnedFirst), a);
      });
    read(chapter ? 'node_content_read' : stem + '_read', '读取' + label + '详情与 markdown 正文。继续读取时传 nextOffset 作为 offset。',
      { ...lookup, ...textPage }, required, (a, ctx) => details(locate(ctx, a), a));
    write(stem + '_create', '新建' + label + '。tag 表示' + tagLabel + '。' +
      (idea ? '可不归入作品，标题和正文至少填写一项。' : chapter ? '省略标题时自动编号。' : '详细资料写入 markdown。'),
      { ...scope, ...props }, [...ownerKeys, ...(role ? ['name'] : idea || chapter ? [] : ['title'])], (a, ctx) => {
        const bookId = a.bookId ?? '';
        checkOwner(ctx, type, bookId);
        const row = { ...fields(a, map), bookId };
        if (chapter && row.title === undefined) row.title = chapterTitle(ctx, bookId);
        if (!row.title?.trim() && !row.body?.trim()) throw Error('标题和正文不能同时为空');
        return create(ctx, type, row);
      });
    write(stem + '_update', '修改' + label + '，只更新传入字段。markdown 将替换全部正文。跨作品移动用 record_move。',
      { ...lookup, ...props, ...expected }, required, (a, ctx) => edit(ctx, locate(ctx, a), a, fields(a, map)));
  }

  write('content_write', '完整替换指定章节的 Markdown 正文。建议先读版本并传 expectedRev。', {
    ...scope, nodeId: id, markdown, ...expected,
  }, ['bookId', 'nodeId', 'markdown'], (a, ctx) => {
    book(ctx, a.bookId);
    return edit(ctx, get(ctx, a.nodeId, 'chapter', a.bookId), a, { body: a.markdown });
  });
  write('idea_convert', '将灵感复制为章节、角色、设定或时间线事件。保留原灵感。目标 bookId 默认沿用原作品，未归属时必填。', {
    ideaId: id, type: choice('目标类型', targets), bookId: string('目标作品 ID'), title, tag, order, ...expected,
  }, ['ideaId', 'type'], (a, ctx) => {
    const source = get(ctx, a.ideaId, 'idea');
    checkRev(source, a.expectedRev);
    if (!targets.includes(a.type)) throw Error('不支持的转换类型');
    const bookId = a.bookId ?? source.bookId;
    book(ctx, bookId);
    const fallback = a.type === 'chapter' ? chapterTitle(ctx, bookId) : clip(source.body.trim().split('\n', 1)[0], 60);
    return create(ctx, a.type, { title: source.title || fallback, body: source.body, bookId,
      ...(a.type === 'foreshadow' ? { meta: { status: 'planted', importance: 'normal', clues: [] } } : {}),
      ...fields(a, { title: 'title', tag: 'tag', order: 'order' }) });
  });

  const ref = { id, ...scope };
  const targetBookId = string('目标作品 ID，只有灵感可传空串表示取消归属');
  read('record_read', '按通用 id 读取记录或作品简介。读取回收站内记录需显式传 includeDeleted。', {
    ...ref, ...textPage, includeDeleted: bool('允许预览已移入回收站的记录'),
  }, ['id'], (a, ctx) => details(get(ctx, a.id, null, a.bookId, a.includeDeleted === true), a));
  write('record_move', '移动记录到另一部作品，或调整排序。bookId 可核对原归属，targetBookId 指定新归属。', {
    ...ref, targetBookId, order, ...expected,
  }, ['id', 'targetBookId'], (a, ctx) => {
    const r = get(ctx, a.id, null, a.bookId);
    if (r.type === 'book') throw Error('作品不能归入另一部作品');
    checkOwner(ctx, r.type, a.targetBookId);
    return edit(ctx, r, a, { bookId: a.targetBookId, ...fields(a, { order: 'order' }) });
  });
  write('record_copy', '复制记录，可指定标题和归属。复制整部作品会同时复制未删除的内容，保留原书。', {
    ...ref, targetBookId, title, ...expected,
  }, ['id'], (a, ctx) => {
    const source = get(ctx, a.id, null, a.bookId);
    checkRev(source, a.expectedRev);
    const copy = (r, bookId, title, meta = r.meta) => ctx.create(r.type, { bookId, title, body: r.body, tag: r.tag,
      pinned: r.pinned, archived: r.archived, order: r.order, ...(meta !== undefined ? { meta } : {}) });
    if (source.type !== 'book') {
      const bookId = a.targetBookId ?? source.bookId;
      checkOwner(ctx, source.type, bookId);
      const next = copy(source, bookId, a.title ?? source.title);
      ctx.commit([next]);
      return summary(next);
    }
    if (a.targetBookId !== undefined) throw Error('复制作品不能指定目标作品');
    const name = a.title?.trim() ?? (clip(source.title, 116) + '（副本）');
    if (!name || name.length > 120) throw Error('作品名称须为 1 到 120 个字符');
    const next = copy(source, '', name);
    const orig = visible(ctx, source.id).filter(r => r.type !== 'book');
    const created = orig.map(r => copy(r, next.id, r.title));
    const remap = new Map([[source.id, next.id]]);
    orig.forEach((r, i) => remap.set(r.id, created[i].id));
    const mapId = v => remap.get(v) || v;
    const rows = created.map(r => {
      if (!r.meta) return r;
      const m = JSON.parse(JSON.stringify(r.meta));
      for (const k of ['volumeId', 'chapterId', 'fromRoleId', 'toRoleId', 'plantedChapterId', 'targetChapterId', 'resolvedChapterId']) {
        if (m[k]) m[k] = mapId(m[k]);
      }
      if (Array.isArray(m.roleIds)) m.roleIds = m.roleIds.map(mapId);
      if (Array.isArray(m.clues)) m.clues.forEach(c => { if (c.chapterId) c.chapterId = mapId(c.chapterId); });
      if (Array.isArray(m.nodes)) m.nodes.forEach(n => { if (n.refId) n.refId = mapId(n.refId); });
      if (Array.isArray(m.beats)) m.beats.forEach(b => {
        if (b.sceneId) b.sceneId = mapId(b.sceneId);
        if (Array.isArray(b.roleIds)) b.roleIds = b.roleIds.map(mapId);
        if (Array.isArray(b.foreshadowIds)) b.foreshadowIds = b.foreshadowIds.map(mapId);
      });
      return { ...r, meta: m };
    });
    ctx.commit([next, ...rows]);
    return { ...summary(next), copiedCount: rows.length };
  });
  write('content_replace', '按字面文本局部改写正文，不使用正则表达式。默认仅允许唯一匹配，重复时须指定 all。', {
    ...ref, oldText: { ...string('待替换的原文', 1000000), minLength: 1 },
    newText: string('替换文本，可为空', 1000000), all: bool('替换所有不重叠匹配'), ...expected,
  }, ['id', 'oldText', 'newText'], (a, ctx) => {
    const r = get(ctx, a.id, null, a.bookId);
    checkRev(r, a.expectedRev);
    if (!a.oldText) throw Error('待替换原文不能为空');
    const first = r.body.indexOf(a.oldText);
    if (first < 0) throw Error('没有找到待替换原文');
    if (!a.all && r.body.indexOf(a.oldText, first + 1) >= 0) throw Error('原文有多处匹配，请增加上下文或指定 all');
    let matches = 0;
    const body = r.body.replaceAll(a.oldText, () => {
      matches++;
      if (matches > 100000 || r.body.length + matches * (a.newText.length - a.oldText.length) > 48 * 1024 * 1024)
        throw Error('替换结果过大，请缩小范围');
      return a.newText;
    });
    return { ...edit(ctx, r, a, { body }), matches };
  });
  const array = { type: 'array', items: id, minItems: 1, maxItems: 100000 };
  write('records_reorder', '按 ids 的先后顺序一次重排作品中全部未删除的章节或时间线事件。不能遗漏或重复。', {
    ...scope, type: choice('待重排类型', ['chapter', 'event']),
    ids: { ...array, description: '该作品中此类记录的完整 ID 数组' },
    expectedRevs: { ...array, description: '可选，与 ids 等长同序的 rev 数组' },
  }, ['bookId', 'type', 'ids'], (a, ctx) => {
    book(ctx, a.bookId);
    if (!['chapter', 'event'].includes(a.type)) throw Error('仅可重排章节或时间线');
    const pool = new Map(ctx.records.filter(r => !r.deleted && r.type === a.type && r.bookId === a.bookId).map(r => [r.id, r]));
    if (!a.ids.length || pool.size !== a.ids.length || new Set(a.ids).size !== pool.size || !a.ids.every(key => pool.has(key)))
      throw Error('必须包含所属作品全部同类记录，且不得重复');
    if (a.expectedRevs !== undefined) {
      if (a.expectedRevs.length !== a.ids.length) throw Error('版本数组必须与 ids 等长');
      a.ids.forEach((key, i) => checkRev(pool.get(key), a.expectedRevs[i]));
    }
    const changes = [];
    a.ids.forEach((key, i) => {
      const r = pool.get(key);
      if (r.order !== i + 1) changes.push(ctx.edit(r, { order: i + 1 }));
    });
    if (changes.length) ctx.commit(changes);
    return { bookId: a.bookId, type: a.type, total: pool.size, changed: changes.length };
  });
  add('record_remove', '移入回收站，可恢复。移入整部作品时其下内容暂时隐藏，不会永久删除。',
    { ...ref, ...expected }, ['id'], (a, ctx) => edit(ctx, get(ctx, a.id, null, a.bookId), a, { deleted: true }),
    'destructive');
  read('trash_list', '列出已移入回收站的记录，按最近操作排序。因整本作品移入而隐藏的内容不会重复列出。', {
    ...scope, type: kind, ...page,
  }, [], (a, ctx) => {
    if (a.bookId) book(ctx, a.bookId, true);
    return list(ctx.records.filter(r => r.deleted && (a.bookId === undefined || scopeId(r) === a.bookId) &&
      (!a.type || r.type === a.type)).sort(recent), a);
  });
  write('record_restore', '从回收站恢复。若所属作品已删除，请先恢复作品。单独删除过的内容须单独恢复。', {
    ...ref, ...expected,
  }, ['id'], (a, ctx) => {
    const r = get(ctx, a.id, null, a.bookId, true);
    if (!r.deleted) throw Error('记录不在回收站中');
    if (r.type !== 'book') checkOwner(ctx, r.type, r.bookId);
    return edit(ctx, r, a, { deleted: false });
  });
  read('search', '按关键词搜索标题、标签和全文，不区分大小写。省略 bookId 时搜索全书库，排除回收站。', {
    query: { ...string('关键词', 512), minLength: 1 }, ...scope, type: kind, ...page,
  }, ['query'], (a, ctx) => {
    const q = a.query.trim().toLowerCase();
    if (!q) throw Error('请输入搜索关键词');
    const hits = [];
    for (const r of visible(ctx, a.bookId, true)) {
      if (a.type && r.type !== a.type) continue;
      let matched = false;
      for (const key of ['title', 'tag', 'body']) {
        const index = r[key].toLowerCase().indexOf(q);
        if (index < 0) continue;
        hits.push({ r, key, text: r[key], index });
        matched = true;
        break;
      }
      if (!matched && r.meta) {
        const extra = [];
        if (r.type === 'canvas' && Array.isArray(r.meta.nodes)) {
          for (const n of r.meta.nodes) extra.push(n.title || '', n.text || '', n.label || '');
        }
        if (r.type === 'foreshadow') {
          extra.push(r.meta.plantedNote || '', r.meta.resolvedNote || '');
          if (Array.isArray(r.meta.clues)) for (const c of r.meta.clues) extra.push(c.note || '');
        }
        if (r.type === 'scene') extra.push(r.meta.pov || '', r.meta.location || '', r.meta.goal || '', r.meta.conflict || '');
        if (r.type === 'chapter') {
          extra.push(r.meta.summary || '', r.meta.goal || '', r.meta.hook || '', r.meta.outlineMarkdown || '');
          if (Array.isArray(r.meta.beats)) for (const b of r.meta.beats) extra.push(b.title || '', b.summary || '', b.pov || '', b.location || '');
        }
        const blob = extra.filter(Boolean).join(' ');
        const index = blob.toLowerCase().indexOf(q);
        if (index >= 0) hits.push({ r, key: 'meta', text: blob, index });
      }
    }
    hits.sort((a, b) => recent(a.r, b.r));
    return list(hits, a, ({ r, key, text, index }) => {
      let start = Math.max(0, index - 50);
      if (splitsPair(text, start)) start--;
      return { ...summary(r), field: key === 'body' ? 'markdown' : key, excerpt: clip(text.slice(start), 240) };
    });
  });
  read('stats_get', '统计可见作品、章节、正文字数、未归档和已归档灵感、角色、设定及事件。字数与写作台一致，忽略空白。', scope, [],
    (a, ctx) => stats(visible(ctx, a.bookId)));
  read('compile_book', '按写作台导出顺序拼出书名、分卷、章名与正文（含章节下属场景）。逐页读取 text，并原样拼接，直到 nextOffset 为空。', {
    ...scope, ...textPage,
  }, ['bookId'], (a, ctx) => {
    const b = book(ctx, a.bookId);
    const chapters = ctx.records.filter(r => r.type === 'chapter' && r.bookId === b.id && !r.deleted).sort(byOrder);
    if (!chapters.length) throw Error('作品还没有可导出的章节');
    const scenes = ctx.records.filter(r => r.type === 'scene' && r.bookId === b.id && !r.deleted).sort(byOrder);
    const byChapter = new Map();
    for (const s of scenes) {
      const cid = s.meta?.chapterId || '';
      if (!byChapter.has(cid)) byChapter.set(cid, []);
      byChapter.get(cid).push(s);
    }
    const parts = [b.title];
    let tag = '';
    for (const r of chapters) {
      if (r.tag && r.tag !== tag) parts.push(r.tag);
      tag = r.tag;
      parts.push(r.title);
      const children = byChapter.get(r.id) || [];
      if (r.body || !children.length) parts.push(r.body);
      for (const s of children) if (s.body) parts.push(s.body);
    }
    return { bookId: b.id, chapters: chapters.length, scenes: scenes.length, ...part(parts.join('\n\n'), a, 'text') };
  });
};
