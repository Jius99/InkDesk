'use strict';

// 扩展创作工坊 MCP 工具：跨书共享世界观、卷章场景树、伏笔追踪、人物关系图、无限故事画布、章节细纲、角色配图与双版正文比对。
// 所有写入均经过 ctx.commit，支持 expectedRev 乐观并发与 --read-only 只读隔离。

const { compareTexts, buildMergedText } = require('./diff');

const sharedTypes = new Set(['role', 'lore', 'event', 'relation', 'foreshadow', 'canvas']);
const sceneStatuses = ['outline', 'draft', 'revised', 'final'];
const foreshadowStatuses = ['planted', 'hinting', 'resolved', 'abandoned'];
const foreshadowLevels = ['major', 'normal', 'minor'];
const directions = ['forward', 'both', 'none'];
const edgeStyles = ['solid', 'dashed'];
const sides = ['top', 'right', 'bottom', 'left'];
const ends = ['none', 'arrow'];
const canvasNodeTypes = ['text', 'ref', 'group'];
const refTypes = ['book', 'world', 'volume', 'chapter', 'scene', 'role', 'lore', 'event', 'foreshadow', 'idea'];

const str = (description, maxLength = 100) => ({ type: 'string', description, maxLength });
const bool = description => ({ type: 'boolean', description });
const choice = (description, values) => ({ type: 'string', description, enum: values });
const id = (description = '记录 ID') => ({ type: 'string', description, minLength: 1, maxLength: 100 });
const expected = { expectedRev: { type: 'string', description: '可选，传入上次读取的 rev；版本变更时拒绝覆盖', minLength: 1, maxLength: 100 } };
const num = description => ({ type: 'number', description });
const markdown = str('Markdown 正文或详细说明', 1000000);
const page = {
  offset: { type: 'integer', minimum: 0, description: '分页起始位置，从 0 开始' },
  limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页数量，默认 30，上限 100' },
};
const textPage = {
  offset: { type: 'integer', minimum: 0, description: '正文 UTF-16 偏移，从 0 开始' },
  limit: { type: 'integer', minimum: 2, maximum: 50000, description: '每页 UTF-16 单元数，默认 12000' },
};

const count = text => String(text || '').replace(/\s/g, '').length;
const byOrder = (a, b) => a.order - b.order || a.created - b.created;
const recent = (a, b) => b.updated - a.updated;
const splitsPair = (s, i) => i > 0 && i < s.length && /[\uD800-\uDBFF]/.test(s[i - 1]) && /[\uDC00-\uDFFF]/.test(s[i]);
const clip = (s, n) => s.slice(0, splitsPair(s, n) ? n - 1 : n);

function bounds(args, text = false) {
  const start = args.offset ?? 0, limit = args.limit ?? (text ? 12000 : 30);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) ||
      limit < (text ? 2 : 1) || limit > (text ? 50000 : 100)) throw Error('分页参数超出范围');
  return [start, limit];
}
function paginate(rows, args, format) {
  const [offset, limit] = bounds(args);
  return {
    total: rows.length, offset, limit,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    items: rows.slice(offset, offset + limit).map(format),
  };
}
function textSlice(s, args) {
  const [offset, limit] = bounds(args, true);
  if (splitsPair(s, offset)) throw Error('offset 位于字符中间，请使用上次返回的 nextOffset');
  const end = offset + limit - Number(splitsPair(s, offset + limit));
  return { total: s.length, offset, limit, nextOffset: end < s.length ? end : null, markdown: s.slice(offset, end) };
}
function checkRev(r, rev) {
  if (rev !== undefined && r.rev !== rev) throw Error('版本冲突，请重新读取后再修改');
}
function getBook(ctx, bookId) {
  const b = ctx.records.find(r => r.id === bookId && r.type === 'book' && !r.deleted);
  if (!b) throw Error('作品不存在或已在回收站');
  return b;
}
function getWorld(ctx, worldId) {
  const w = ctx.records.find(r => r.id === worldId && r.type === 'world' && !r.deleted);
  if (!w) throw Error('共享世界观不存在或已在回收站');
  return w;
}
function getContainer(ctx, ownerId) {
  const o = ctx.records.find(r => r.id === ownerId && (r.type === 'book' || r.type === 'world') && !r.deleted);
  if (!o) throw Error('作品或共享世界观不存在或已在回收站');
  return o;
}
function scopeIds(ctx, ownerId, includeShared = true) {
  const o = getContainer(ctx, ownerId);
  const set = new Set([o.id]);
  let worldId = o.type === 'world' ? o.id : '';
  if (includeShared && o.type === 'book' && o.meta?.worldId) {
    const w = ctx.records.find(r => r.id === o.meta.worldId && r.type === 'world' && !r.deleted);
    if (w) { set.add(w.id); worldId = w.id; }
  }
  return { owner: o, ids: set, worldId };
}
function getByType(ctx, recordId, type) {
  const r = ctx.records.find(x => x.id === recordId && x.type === type && !x.deleted);
  if (!r) throw Error('记录不存在、类型不符或已在回收站');
  return r;
}
function sameObj(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function summarizeBase(r) {
  return {
    id: r.id, type: r.type, rev: r.rev, bookId: r.type === 'world' || r.type === 'book' ? r.id : r.bookId,
    title: clip(r.title, 512), tag: clip(r.tag, 256), order: r.order,
    created: r.created, updated: r.updated, words: count(r.body), preview: clip(r.body, 100),
  };
}

function normalizeCanvasNode(input, existingId) {
  const type = input.type || 'text';
  if (!canvasNodeTypes.includes(type)) throw Error('不支持的画布节点类型');
  const node = {
    id: input.id || existingId,
    type,
    x: Number.isFinite(input.x) ? Math.round(input.x) : 0,
    y: Number.isFinite(input.y) ? Math.round(input.y) : 0,
    width: Number.isFinite(input.width) ? Math.max(80, Math.min(2400, Math.round(input.width))) : (type === 'group' ? 420 : 240),
    height: Number.isFinite(input.height) ? Math.max(56, Math.min(2400, Math.round(input.height))) : (type === 'group' ? 280 : 130),
  };
  if (input.color) node.color = String(input.color).slice(0, 32);
  if (type === 'group') {
    node.label = String(input.label ?? input.title ?? '分组').slice(0, 200);
  } else if (type === 'ref') {
    if (!input.refId) throw Error('引用节点必须指定 refId');
    node.refId = String(input.refId).slice(0, 100);
    node.refType = input.refType ? String(input.refType).slice(0, 32) : '';
    node.title = String(input.title || '').slice(0, 256);
    node.text = String(input.text || '').slice(0, 2000);
  } else {
    node.title = String(input.title || '').slice(0, 256);
    node.text = String(input.text || '').slice(0, 20000);
  }
  return node;
}

function normalizeCanvasEdge(input, existingId, nodeIds) {
  if (!nodeIds.has(input.fromNode) || !nodeIds.has(input.toNode)) throw Error('连线两端节点必须存在于画布中');
  if (input.fromNode === input.toNode) throw Error('连线不能指向同一个节点');
  const edge = {
    id: input.id || existingId,
    fromNode: input.fromNode,
    toNode: input.toNode,
    fromSide: sides.includes(input.fromSide) ? input.fromSide : 'right',
    toSide: sides.includes(input.toSide) ? input.toSide : 'left',
    fromEnd: ends.includes(input.fromEnd) ? input.fromEnd : 'none',
    toEnd: ends.includes(input.toEnd) ? input.toEnd : 'arrow',
  };
  if (input.color) edge.color = String(input.color).slice(0, 32);
  if (input.label) edge.label = String(input.label).slice(0, 120);
  return edge;
}

function canvasMeta(r) {
  const m = r.meta && typeof r.meta === 'object' ? r.meta : {};
  return {
    version: '1.0',
    nodes: Array.isArray(m.nodes) ? m.nodes : [],
    edges: Array.isArray(m.edges) ? m.edges : [],
  };
}

module.exports = function registerStudio(add) {
  const read = (name, desc, props, required, fn) => add(name, desc, props, required, fn, 'read');
  const write = (name, desc, props, required, fn) => add(name, desc, props, required, fn, 'write');

  // ==================== 1. 跨书共享世界观 (6 tools) ====================
  read('universes_list', '列出所有跨书共享世界观、绑定作品与共享资料统计。', page, [], (a, ctx) => {
    const worlds = ctx.records.filter(r => r.type === 'world' && !r.deleted).sort((x, y) => x.created - y.created);
    const books = ctx.records.filter(r => r.type === 'book' && !r.deleted);
    return paginate(worlds, a, w => {
      const boundBooks = books.filter(b => b.meta?.worldId === w.id).map(b => ({ id: b.id, title: b.title }));
      const owned = ctx.records.filter(r => !r.deleted && r.bookId === w.id);
      return {
        ...summarizeBase(w), name: w.title, worldId: w.id,
        boundBooks, sharedCounts: {
          lore: owned.filter(r => r.type === 'lore').length,
          roles: owned.filter(r => r.type === 'role').length,
          events: owned.filter(r => r.type === 'event').length,
          relations: owned.filter(r => r.type === 'relation').length,
          foreshadows: owned.filter(r => r.type === 'foreshadow').length,
          canvases: owned.filter(r => r.type === 'canvas').length,
        },
      };
    });
  });

  read('universe_read', '读取指定共享世界观总纲、绑定作品以及其下属共享设定/角色/时间线/关系/伏笔/画布。', {
    worldId: id('共享世界观 ID'), ...textPage,
  }, ['worldId'], (a, ctx) => {
    const w = getWorld(ctx, a.worldId);
    const boundBooks = ctx.records.filter(r => r.type === 'book' && !r.deleted && r.meta?.worldId === w.id)
      .map(b => ({ id: b.id, title: b.title }));
    const entries = ctx.records.filter(r => !r.deleted && r.bookId === w.id).sort(recent).map(summarizeBase);
    return { ...summarizeBase(w), name: w.title, worldId: w.id, boundBooks, entries, ...textSlice(w.body, a) };
  });

  write('universe_create', '新建跨书共享世界观，供多部作品绑定并共享设定、角色、时间线、关系图、伏笔与画布。', {
    name: { ...str('世界观名称', 120), minLength: 1 },
    tag: str('题材或世界观标签', 120),
    markdown,
  }, ['name'], (a, ctx) => {
    const title = a.name.trim();
    if (!title) throw Error('世界观名称不能为空');
    const row = ctx.create('world', { title, tag: (a.tag || '').trim(), body: a.markdown || '', bookId: '' });
    ctx.commit([row]);
    return { ...summarizeBase(row), name: row.title, worldId: row.id };
  });

  write('universe_update', '修改共享世界观名称、标签或总纲，支持 expectedRev。', {
    worldId: id('共享世界观 ID'),
    name: { ...str('世界观名称', 120), minLength: 1 },
    tag: str('题材或世界观标签', 120),
    markdown,
    ...expected,
  }, ['worldId'], (a, ctx) => {
    const w = getWorld(ctx, a.worldId);
    checkRev(w, a.expectedRev);
    const patch = {};
    if (a.name !== undefined) {
      if (!a.name.trim()) throw Error('世界观名称不能为空');
      patch.title = a.name.trim();
    }
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.markdown !== undefined) patch.body = a.markdown;
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(w, patch);
    ctx.commit([next]);
    return { ...summarizeBase(next), name: next.title, worldId: next.id };
  });

  write('book_bind_universe', '将作品绑定到共享世界观，传空字符串 worldId 可解除绑定。', {
    bookId: id('作品 ID'),
    worldId: str('目标共享世界观 ID，空串表示解除绑定', 100),
    ...expected,
  }, ['bookId', 'worldId'], (a, ctx) => {
    const b = getBook(ctx, a.bookId);
    checkRev(b, a.expectedRev);
    const worldId = a.worldId.trim();
    if (worldId) getWorld(ctx, worldId);
    const prevMeta = b.meta && typeof b.meta === 'object' ? { ...b.meta } : {};
    if (worldId) prevMeta.worldId = worldId; else delete prevMeta.worldId;
    const nextMeta = Object.keys(prevMeta).length ? prevMeta : null;
    const next = ctx.edit(b, { meta: nextMeta });
    ctx.commit([next]);
    return { id: next.id, bookId: next.id, rev: next.rev, name: next.title, worldId };
  });

  write('record_share_to_universe', '将设定、角色、时间线、关系、伏笔或画布提升共享到指定世界观，或迁回某部作品。', {
    id: id('待移动记录 ID'),
    targetId: id('目标共享世界观 ID 或作品 ID'),
    ...expected,
  }, ['id', 'targetId'], (a, ctx) => {
    const r = ctx.records.find(x => x.id === a.id && !x.deleted);
    if (!r) throw Error('记录不存在或已在回收站');
    if (!sharedTypes.has(r.type)) throw Error('仅设定、角色、时间线、关系、伏笔和画布支持跨书共享');
    checkRev(r, a.expectedRev);
    const target = getContainer(ctx, a.targetId);
    const next = ctx.edit(r, { bookId: target.id });
    ctx.commit([next]);
    return { ...summarizeBase(next), targetType: target.type, targetTitle: target.title };
  });

  // ==================== 2. 卷章场景树 (9 tools) ====================
  read('story_tree', '获取作品完整的「卷 → 章 → 场景」三级树形大纲、字数汇总及场景元数据。', {
    bookId: id('作品 ID'),
  }, ['bookId'], (a, ctx) => {
    const b = getBook(ctx, a.bookId);
    const volumes = ctx.records.filter(r => r.type === 'volume' && !r.deleted && r.bookId === b.id).sort(byOrder);
    const chapters = ctx.records.filter(r => r.type === 'chapter' && !r.deleted && r.bookId === b.id).sort(byOrder);
    const scenes = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === b.id).sort(byOrder);
    const scenesByChapter = new Map();
    for (const s of scenes) {
      const cid = s.meta?.chapterId || '';
      if (!scenesByChapter.has(cid)) scenesByChapter.set(cid, []);
      scenesByChapter.get(cid).push(s);
    }
    const formatScene = s => ({
      id: s.id, rev: s.rev, title: s.title, tag: s.tag, order: s.order,
      words: count(s.body), preview: clip(s.body, 80), meta: s.meta || {},
    });
    const formatChapter = ch => {
      const list = (scenesByChapter.get(ch.id) || []).map(formatScene);
      const ownWords = count(ch.body);
      const sceneWords = list.reduce((n, x) => n + x.words, 0);
      const beats = Array.isArray(ch.meta?.beats) ? ch.meta.beats : [];
      return {
        id: ch.id, rev: ch.rev, title: ch.title, tag: ch.tag, order: ch.order,
        ownWords, words: ownWords + sceneWords, sceneCount: list.length,
        preview: clip(ch.body, 80), meta: ch.meta || {},
        outline: {
          summary: ch.meta?.summary || '',
          goal: ch.meta?.goal || '',
          hook: ch.meta?.hook || '',
          status: ch.meta?.status || 'draft',
          targetWords: Number(ch.meta?.targetWords) || 0,
          beatCount: beats.length,
          doneBeats: beats.filter(x => x.done).length,
          beats,
        },
        scenes: list,
      };
    };

    const byName = new Map();
    const volTree = volumes.map(v => {
      const node = {
        volumeId: v.id, rev: v.rev, title: v.title, tag: v.tag, order: v.order,
        synopsis: v.body, explicit: true, words: 0, chapters: [],
      };
      byName.set(v.title, node);
      return node;
    });
    const ungrouped = [];
    for (const ch of chapters) {
      const formatted = formatChapter(ch);
      const explicitById = ch.meta?.volumeId ? volTree.find(v => v.volumeId === ch.meta.volumeId) : null;
      if (explicitById) {
        explicitById.chapters.push(formatted);
        explicitById.words += formatted.words;
      } else if (ch.tag) {
        let bucket = byName.get(ch.tag);
        if (!bucket) {
          bucket = { volumeId: null, rev: null, title: ch.tag, tag: '', order: ch.order, synopsis: '', explicit: false, words: 0, chapters: [] };
          byName.set(ch.tag, bucket);
          volTree.push(bucket);
        }
        bucket.chapters.push(formatted);
        bucket.words += formatted.words;
      } else {
        ungrouped.push(formatted);
      }
    }
    const totalWords = volTree.reduce((n, v) => n + v.words, 0) + ungrouped.reduce((n, c) => n + c.words, 0);
    return {
      bookId: b.id, bookTitle: b.title, worldId: b.meta?.worldId || '',
      totalVolumes: volTree.length, totalChapters: chapters.length, totalScenes: scenes.length, totalWords,
      volumes: volTree, ungroupedChapters: ungrouped,
    };
  });

  read('volumes_list', '列出作品的显式分卷与按章节汇总的分卷清单。', {
    bookId: id('作品 ID'), ...page,
  }, ['bookId'], (a, ctx) => {
    const b = getBook(ctx, a.bookId);
    const rows = ctx.records.filter(r => r.type === 'volume' && !r.deleted && r.bookId === b.id).sort(byOrder);
    return paginate(rows, a, v => ({ ...summarizeBase(v), volumeId: v.id }));
  });

  write('volume_create', '在作品中新建显式分卷，可填写本卷大纲与排序。', {
    bookId: id('作品 ID'),
    title: { ...str('分卷名称', 120), minLength: 1 },
    tag: str('分卷状态或副标题', 120),
    markdown,
    order: num('分卷排序值，越小越靠前'),
  }, ['bookId', 'title'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const title = a.title.trim();
    if (!title) throw Error('分卷名称不能为空');
    const row = ctx.create('volume', {
      bookId: a.bookId, title, tag: (a.tag || '').trim(), body: a.markdown || '',
      ...(a.order !== undefined ? { order: a.order } : {}),
    });
    ctx.commit([row]);
    return { ...summarizeBase(row), volumeId: row.id };
  });

  write('volume_update', '修改分卷标题、状态、大纲或排序；修改标题时自动同步归属该卷的章节分卷名。', {
    bookId: id('作品 ID'),
    volumeId: id('分卷 ID'),
    title: { ...str('分卷名称', 120), minLength: 1 },
    tag: str('分卷状态或副标题', 120),
    markdown,
    order: num('分卷排序值'),
    ...expected,
  }, ['bookId', 'volumeId'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const v = getByType(ctx, a.volumeId, 'volume');
    if (v.bookId !== a.bookId) throw Error('分卷不属于指定作品');
    checkRev(v, a.expectedRev);
    const patch = {};
    if (a.title !== undefined) {
      if (!a.title.trim()) throw Error('分卷名称不能为空');
      patch.title = a.title.trim();
    }
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.markdown !== undefined) patch.body = a.markdown;
    if (a.order !== undefined) patch.order = a.order;
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(v, patch);
    const changes = [next];
    if (patch.title && patch.title !== v.title) {
      for (const ch of ctx.records) {
        if (ch.type === 'chapter' && !ch.deleted && ch.bookId === a.bookId &&
            (ch.tag === v.title || ch.meta?.volumeId === v.id)) {
          changes.push(ctx.edit(ch, { tag: patch.title }));
        }
      }
    }
    ctx.commit(changes);
    return { ...summarizeBase(next), volumeId: next.id, syncedChapters: changes.length - 1 };
  });

  const sceneMetaProps = {
    chapterId: id('所属章节 ID'),
    pov: str('视角人物（POV）', 100),
    location: str('场景地点', 120),
    time: str('故事时间点', 120),
    goal: str('场景目标', 500),
    conflict: str('核心冲突与转折', 500),
    status: choice('写作状态', sceneStatuses),
    roleIds: { type: 'array', items: id('出场角色 ID'), maxItems: 50, description: '本场景出场角色 ID 列表' },
  };

  read('scenes_list', '分页列出作品或指定章节下的场景列表，可按 chapterId、status、pov 筛选。', {
    bookId: id('作品 ID'),
    chapterId: str('可选，仅列出该章节下的场景', 100),
    status: choice('可选，按场景状态筛选', sceneStatuses),
    pov: str('可选，按 POV 人物精确筛选', 100),
    ...page,
  }, ['bookId'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const rows = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === a.bookId &&
      (!a.chapterId || r.meta?.chapterId === a.chapterId) &&
      (!a.status || (r.meta?.status || 'draft') === a.status) &&
      (!a.pov || (r.meta?.pov || '') === a.pov)).sort(byOrder);
    return paginate(rows, a, s => ({ ...summarizeBase(s), sceneId: s.id, meta: s.meta || {} }));
  });

  read('scene_read', '读取指定场景的元数据与分页 Markdown 正文。', {
    bookId: id('作品 ID'),
    sceneId: id('场景 ID'),
    ...textPage,
  }, ['bookId', 'sceneId'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const s = getByType(ctx, a.sceneId, 'scene');
    if (s.bookId !== a.bookId) throw Error('场景不属于指定作品');
    return { ...summarizeBase(s), sceneId: s.id, meta: s.meta || {}, ...textSlice(s.body, a) };
  });

  write('scene_create', '在指定章节下新建场景节点，支持 POV、地点、时间、目标、冲突、状态与正文。', {
    bookId: id('作品 ID'),
    title: { ...str('场景名称', 256), minLength: 1 },
    markdown,
    tag: str('场景标签', 120),
    order: num('场景在章节内的排序值'),
    ...sceneMetaProps,
  }, ['bookId', 'chapterId', 'title'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const ch = getByType(ctx, a.chapterId, 'chapter');
    if (ch.bookId !== a.bookId) throw Error('目标章节不属于指定作品');
    const title = a.title.trim();
    if (!title) throw Error('场景名称不能为空');
    const siblings = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === a.bookId && r.meta?.chapterId === ch.id);
    const meta = {
      chapterId: ch.id,
      status: a.status || 'draft',
      ...(a.pov ? { pov: a.pov.trim() } : {}),
      ...(a.location ? { location: a.location.trim() } : {}),
      ...(a.time ? { time: a.time.trim() } : {}),
      ...(a.goal ? { goal: a.goal.trim() } : {}),
      ...(a.conflict ? { conflict: a.conflict.trim() } : {}),
      ...(a.roleIds ? { roleIds: [...new Set(a.roleIds)] } : {}),
    };
    const row = ctx.create('scene', {
      bookId: a.bookId, title, tag: (a.tag || meta.pov || '').trim(), body: a.markdown || '',
      order: a.order !== undefined ? a.order : siblings.length + 1, meta,
    });
    ctx.commit([row]);
    return { ...summarizeBase(row), sceneId: row.id, meta: row.meta };
  });

  write('scene_update', '修改场景的标题、正文、所属章节、POV、地点、冲突、状态或排序，支持 expectedRev。', {
    bookId: id('作品 ID'),
    sceneId: id('场景 ID'),
    title: { ...str('场景名称', 256), minLength: 1 },
    markdown,
    tag: str('场景标签', 120),
    order: num('场景排序值'),
    ...sceneMetaProps,
    ...expected,
  }, ['bookId', 'sceneId'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const s = getByType(ctx, a.sceneId, 'scene');
    if (s.bookId !== a.bookId) throw Error('场景不属于指定作品');
    checkRev(s, a.expectedRev);
    const patch = {};
    if (a.title !== undefined) {
      if (!a.title.trim()) throw Error('场景名称不能为空');
      patch.title = a.title.trim();
    }
    if (a.markdown !== undefined) patch.body = a.markdown;
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.order !== undefined) patch.order = a.order;
    const nextMeta = { ...(s.meta || {}) };
    let metaChanged = false;
    if (a.chapterId !== undefined) {
      const ch = getByType(ctx, a.chapterId, 'chapter');
      if (ch.bookId !== a.bookId) throw Error('目标章节不属于指定作品');
      nextMeta.chapterId = ch.id; metaChanged = true;
    }
    for (const k of ['pov', 'location', 'time', 'goal', 'conflict', 'status']) {
      if (a[k] !== undefined) { nextMeta[k] = typeof a[k] === 'string' ? a[k].trim() : a[k]; metaChanged = true; }
    }
    if (a.roleIds !== undefined) { nextMeta.roleIds = [...new Set(a.roleIds)]; metaChanged = true; }
    if (metaChanged) patch.meta = nextMeta;
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(s, patch);
    ctx.commit([next]);
    return { ...summarizeBase(next), sceneId: next.id, meta: next.meta };
  });

  write('scenes_reorder', '原子重排指定章节内全部未删除场景的先后顺序。', {
    bookId: id('作品 ID'),
    chapterId: id('章节 ID'),
    ids: { type: 'array', items: id('场景 ID'), minItems: 1, maxItems: 5000, description: '完整场景 ID 顺序数组' },
    expectedRevs: { type: 'array', items: id('场景 rev'), minItems: 1, maxItems: 5000, description: '可选，与 ids 等长同序的 rev 数组' },
  }, ['bookId', 'chapterId', 'ids'], (a, ctx) => {
    getBook(ctx, a.bookId);
    const ch = getByType(ctx, a.chapterId, 'chapter');
    if (ch.bookId !== a.bookId) throw Error('章节不属于指定作品');
    const pool = new Map(ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === a.bookId && r.meta?.chapterId === ch.id).map(r => [r.id, r]));
    if (pool.size !== a.ids.length || new Set(a.ids).size !== pool.size || !a.ids.every(k => pool.has(k)))
      throw Error('必须包含该章节下全部场景且不得重复');
    if (a.expectedRevs !== undefined) {
      if (a.expectedRevs.length !== a.ids.length) throw Error('版本数组必须与 ids 等长');
      a.ids.forEach((k, i) => checkRev(pool.get(k), a.expectedRevs[i]));
    }
    const changes = [];
    a.ids.forEach((k, i) => {
      const r = pool.get(k);
      if (r.order !== i + 1) changes.push(ctx.edit(r, { order: i + 1 }));
    });
    if (changes.length) ctx.commit(changes);
    return { bookId: a.bookId, chapterId: ch.id, total: pool.size, changed: changes.length };
  });

  // ==================== 3. 伏笔追踪 (5 tools) ====================
  const foreshadowProps = {
    title: { ...str('伏笔标题', 256), minLength: 1 },
    tag: str('伏笔分类（如主线、身世、道具、反转）', 120),
    markdown,
    status: choice('伏笔状态：planted 未回收、hinting 推进中、resolved 已回收、abandoned 已废弃', foreshadowStatuses),
    importance: choice('重要程度：major 核心主线、normal 普通、minor 细节', foreshadowLevels),
    plantedChapterId: str('埋设章节或场景 ID', 100),
    plantedNote: str('埋设位置说明', 500),
    targetChapterId: str('计划回收章节或场景 ID', 100),
    resolvedChapterId: str('实际回收章节或场景 ID', 100),
    resolvedNote: str('回收方式说明', 500),
    roleIds: { type: 'array', items: id('关联角色 ID'), maxItems: 50, description: '关联角色 ID 列表' },
  };

  read('foreshadows_list', '分页列出作品（可含绑定共享世界观）的伏笔，支持按状态、重要度、分类筛选并返回状态统计。', {
    bookId: id('作品 ID 或共享世界观 ID'),
    includeShared: bool('是否同时包含绑定共享世界观的伏笔，默认 true'),
    status: choice('按状态筛选', foreshadowStatuses),
    importance: choice('按重要度筛选', foreshadowLevels),
    tag: str('按分类标签筛选', 120),
    ...page,
  }, ['bookId'], (a, ctx) => {
    const { ids } = scopeIds(ctx, a.bookId, a.includeShared !== false);
    const all = ctx.records.filter(r => r.type === 'foreshadow' && !r.deleted && ids.has(r.bookId));
    const counts = { planted: 0, hinting: 0, resolved: 0, abandoned: 0, majorOpen: 0 };
    for (const r of all) {
      const st = r.meta?.status || 'planted';
      if (Object.hasOwn(counts, st)) counts[st]++;
      if ((st === 'planted' || st === 'hinting') && r.meta?.importance === 'major') counts.majorOpen++;
    }
    const filtered = all.filter(r =>
      (!a.status || (r.meta?.status || 'planted') === a.status) &&
      (!a.importance || (r.meta?.importance || 'normal') === a.importance) &&
      (!a.tag || r.tag === a.tag)
    ).sort((x, y) => Number(y.pinned) - Number(x.pinned) || recent(x, y));
    return { counts, ...paginate(filtered, a, r => ({ ...summarizeBase(r), foreshadowId: r.id, meta: r.meta || {} })) };
  });

  read('foreshadow_read', '读取指定伏笔的完整信息、线索推进记录与分页正文。', {
    foreshadowId: id('伏笔 ID'),
    ...textPage,
  }, ['foreshadowId'], (a, ctx) => {
    const f = getByType(ctx, a.foreshadowId, 'foreshadow');
    return { ...summarizeBase(f), foreshadowId: f.id, meta: f.meta || {}, ...textSlice(f.body, a) };
  });

  write('foreshadow_create', '新建伏笔追踪条目，可归属作品或共享世界观。', {
    bookId: id('所属作品 ID 或共享世界观 ID'),
    ...foreshadowProps,
  }, ['bookId', 'title'], (a, ctx) => {
    getContainer(ctx, a.bookId);
    const title = a.title.trim();
    if (!title) throw Error('伏笔标题不能为空');
    const meta = {
      status: a.status || 'planted',
      importance: a.importance || 'normal',
      ...(a.plantedChapterId ? { plantedChapterId: a.plantedChapterId } : {}),
      ...(a.plantedNote ? { plantedNote: a.plantedNote.trim() } : {}),
      ...(a.targetChapterId ? { targetChapterId: a.targetChapterId } : {}),
      ...(a.resolvedChapterId ? { resolvedChapterId: a.resolvedChapterId } : {}),
      ...(a.resolvedNote ? { resolvedNote: a.resolvedNote.trim() } : {}),
      ...(a.roleIds ? { roleIds: [...new Set(a.roleIds)] } : {}),
      clues: [],
    };
    const row = ctx.create('foreshadow', {
      bookId: a.bookId, title, tag: (a.tag || '主线').trim(), body: a.markdown || '', meta,
    });
    ctx.commit([row]);
    return { ...summarizeBase(row), foreshadowId: row.id, meta: row.meta };
  });

  write('foreshadow_update', '更新伏笔标题、分类、正文、状态、重要度或埋设/回收位置，支持 expectedRev。', {
    foreshadowId: id('伏笔 ID'),
    ...foreshadowProps,
    ...expected,
  }, ['foreshadowId'], (a, ctx) => {
    const f = getByType(ctx, a.foreshadowId, 'foreshadow');
    checkRev(f, a.expectedRev);
    const patch = {};
    if (a.title !== undefined) {
      if (!a.title.trim()) throw Error('伏笔标题不能为空');
      patch.title = a.title.trim();
    }
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.markdown !== undefined) patch.body = a.markdown;
    const nextMeta = { status: 'planted', importance: 'normal', clues: [], ...(f.meta || {}) };
    let metaChanged = false;
    for (const k of ['status', 'importance', 'plantedChapterId', 'plantedNote', 'targetChapterId', 'resolvedChapterId', 'resolvedNote']) {
      if (a[k] !== undefined) { nextMeta[k] = typeof a[k] === 'string' ? a[k].trim() : a[k]; metaChanged = true; }
    }
    if (a.roleIds !== undefined) { nextMeta.roleIds = [...new Set(a.roleIds)]; metaChanged = true; }
    if (metaChanged) patch.meta = nextMeta;
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(f, patch);
    ctx.commit([next]);
    return { ...summarizeBase(next), foreshadowId: next.id, meta: next.meta };
  });

  write('foreshadow_add_clue', '为伏笔追加一条线索推进或呼应记录，可同时变更伏笔状态。', {
    foreshadowId: id('伏笔 ID'),
    note: { ...str('本次推进或呼应的内容说明', 1000), minLength: 1 },
    chapterId: str('关联章节或场景 ID', 100),
    status: choice('可选，同时更新伏笔状态', foreshadowStatuses),
    ...expected,
  }, ['foreshadowId', 'note'], (a, ctx) => {
    const f = getByType(ctx, a.foreshadowId, 'foreshadow');
    checkRev(f, a.expectedRev);
    const note = a.note.trim();
    if (!note) throw Error('线索说明不能为空');
    const prev = f.meta && typeof f.meta === 'object' ? f.meta : {};
    const clues = Array.isArray(prev.clues) ? [...prev.clues] : [];
    const clue = { id: ctx.id(), note, chapterId: (a.chapterId || '').trim(), created: Date.now() };
    clues.push(clue);
    const nextMeta = { status: 'planted', importance: 'normal', ...prev, clues };
    if (a.status) nextMeta.status = a.status;
    if (a.status === 'resolved' && a.chapterId && !nextMeta.resolvedChapterId) nextMeta.resolvedChapterId = a.chapterId.trim();
    const next = ctx.edit(f, { meta: nextMeta });
    ctx.commit([next]);
    return { ...summarizeBase(next), foreshadowId: next.id, clue, meta: next.meta };
  });

  // ==================== 4. 人物关系图 (5 tools) ====================
  const relationProps = {
    label: { ...str('关系标签（如师徒、宿敌、暗恋、同盟）', 120), minLength: 1 },
    tag: str('关系分类（如亲情、敌对、阵营、情感、契约）', 80),
    direction: choice('箭头方向：forward 单向、both 双向、none 无向', directions),
    style: choice('连线样式：solid 实线、dashed 虚线', edgeStyles),
    color: str('连线颜色（十六进制如 #21644e 或预设色）', 32),
    strength: { type: 'integer', minimum: 1, maximum: 5, description: '关系紧密/冲突强度 1-5' },
    stage: str('生效剧情阶段或分卷名', 100),
    markdown,
  };

  read('character_graph_get', '获取作品（含绑定共享世界观）的完整人物关系图数据：角色节点、关系边及阵营列表。', {
    bookId: id('作品 ID 或共享世界观 ID'),
    includeShared: bool('是否同时包含绑定共享世界观的人物与关系，默认 true'),
  }, ['bookId'], (a, ctx) => {
    const { ids, worldId } = scopeIds(ctx, a.bookId, a.includeShared !== false);
    const roles = ctx.records.filter(r => r.type === 'role' && !r.deleted && ids.has(r.bookId)).sort(byOrder);
    const roleIdSet = new Set(roles.map(r => r.id));
    const relations = ctx.records.filter(r => r.type === 'relation' && !r.deleted && ids.has(r.bookId) &&
      roleIdSet.has(r.meta?.fromRoleId) && roleIdSet.has(r.meta?.toRoleId)).sort(recent);
    const factions = [...new Set(roles.map(r => r.meta?.faction || r.tag).filter(Boolean))];
    return {
      bookId: a.bookId, worldId, factions,
      nodes: roles.map(r => ({
        id: r.id, rev: r.rev, bookId: r.bookId, shared: r.bookId !== a.bookId,
        name: r.title, tag: r.tag, faction: r.meta?.faction || r.tag || '',
        color: r.meta?.color || '', x: r.meta?.x, y: r.meta?.y, preview: clip(r.body, 80),
      })),
      edges: relations.map(e => ({
        id: e.id, rev: e.rev, bookId: e.bookId, shared: e.bookId !== a.bookId,
        label: e.title, tag: e.tag, preview: clip(e.body, 80),
        fromRoleId: e.meta.fromRoleId, toRoleId: e.meta.toRoleId,
        direction: e.meta.direction || 'forward', style: e.meta.style || 'solid',
        color: e.meta.color || '', strength: e.meta.strength || 3, stage: e.meta.stage || '',
      })),
    };
  });

  read('relations_list', '分页列出人物关系边，可按 roleId（查某角色的全部羁绊）或分类标签筛选。', {
    bookId: id('作品 ID 或共享世界观 ID'),
    includeShared: bool('是否含共享世界观关系，默认 true'),
    roleId: str('可选，筛选涉及该角色的所有关系', 100),
    tag: str('可选，按关系分类筛选', 80),
    ...page,
  }, ['bookId'], (a, ctx) => {
    const { ids } = scopeIds(ctx, a.bookId, a.includeShared !== false);
    const rows = ctx.records.filter(r => r.type === 'relation' && !r.deleted && ids.has(r.bookId) &&
      (!a.roleId || r.meta?.fromRoleId === a.roleId || r.meta?.toRoleId === a.roleId) &&
      (!a.tag || r.tag === a.tag)).sort(recent);
    return paginate(rows, a, r => ({ ...summarizeBase(r), relationId: r.id, label: r.title, meta: r.meta || {} }));
  });

  write('relation_create', '在两个角色之间创建人物关系边，支持方向、实虚线、颜色、强度、阶段与说明。', {
    bookId: id('归属作品 ID 或共享世界观 ID'),
    fromRoleId: id('起始角色 ID'),
    toRoleId: id('目标角色 ID'),
    ...relationProps,
  }, ['bookId', 'fromRoleId', 'toRoleId', 'label'], (a, ctx) => {
    const { ids } = scopeIds(ctx, a.bookId, true);
    const from = getByType(ctx, a.fromRoleId, 'role');
    const to = getByType(ctx, a.toRoleId, 'role');
    if (from.id === to.id) throw Error('不能在同一个角色上创建自环关系');
    if (!ids.has(from.bookId) || !ids.has(to.bookId)) throw Error('关系两端角色必须属于当前作品或其绑定共享世界观');
    const label = a.label.trim();
    if (!label) throw Error('关系标签不能为空');
    const meta = {
      fromRoleId: from.id, toRoleId: to.id,
      direction: a.direction || 'forward', style: a.style || 'solid',
      color: (a.color || '').trim(), strength: a.strength ?? 3, stage: (a.stage || '').trim(),
    };
    const row = ctx.create('relation', {
      bookId: a.bookId, title: label, tag: (a.tag || '关系').trim(), body: a.markdown || '', meta,
    });
    ctx.commit([row]);
    return { ...summarizeBase(row), relationId: row.id, label: row.title, meta: row.meta };
  });

  write('relation_update', '修改人物关系边的标签、分类、方向、线型、颜色、强度、阶段或说明，支持 expectedRev。', {
    relationId: id('关系 ID'),
    fromRoleId: id('可选，改绑起始角色 ID'),
    toRoleId: id('可选，改绑目标角色 ID'),
    ...relationProps,
    ...expected,
  }, ['relationId'], (a, ctx) => {
    const r = getByType(ctx, a.relationId, 'relation');
    checkRev(r, a.expectedRev);
    const patch = {};
    if (a.label !== undefined) {
      if (!a.label.trim()) throw Error('关系标签不能为空');
      patch.title = a.label.trim();
    }
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.markdown !== undefined) patch.body = a.markdown;
    const nextMeta = { ...(r.meta || {}) };
    let metaChanged = false;
    if (a.fromRoleId !== undefined) { getByType(ctx, a.fromRoleId, 'role'); nextMeta.fromRoleId = a.fromRoleId; metaChanged = true; }
    if (a.toRoleId !== undefined) { getByType(ctx, a.toRoleId, 'role'); nextMeta.toRoleId = a.toRoleId; metaChanged = true; }
    if (nextMeta.fromRoleId === nextMeta.toRoleId) throw Error('不能将关系两端设为同一个角色');
    for (const k of ['direction', 'style', 'color', 'strength', 'stage']) {
      if (a[k] !== undefined) { nextMeta[k] = typeof a[k] === 'string' ? a[k].trim() : a[k]; metaChanged = true; }
    }
    if (metaChanged) patch.meta = nextMeta;
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(r, patch);
    ctx.commit([next]);
    return { ...summarizeBase(next), relationId: next.id, label: next.title, meta: next.meta };
  });

  write('role_layout_update', '批量更新人物关系图中角色节点的坐标 (x, y)、阵营名称或节点颜色。', {
    updates: {
      type: 'array', minItems: 1, maxItems: 500, description: '角色布局更新列表',
      items: {
        type: 'object', required: ['roleId'],
        properties: {
          roleId: id('角色 ID'),
          x: num('画布 X 坐标'),
          y: num('画布 Y 坐标'),
          faction: str('阵营分组名', 100),
          color: str('节点颜色（如 #21644e）', 32),
          expectedRev: { type: 'string', minLength: 1, maxLength: 100, description: '可选版本校验' },
        },
      },
    },
  }, ['updates'], (a, ctx) => {
    const changes = [];
    const seen = new Set();
    for (const item of a.updates) {
      if (seen.has(item.roleId)) throw Error('同一次更新中 roleId 不能重复');
      seen.add(item.roleId);
      const role = getByType(ctx, item.roleId, 'role');
      checkRev(role, item.expectedRev);
      const meta = { ...(role.meta || {}) };
      if (item.x !== undefined) meta.x = Math.round(item.x);
      if (item.y !== undefined) meta.y = Math.round(item.y);
      if (item.faction !== undefined) meta.faction = item.faction.trim();
      if (item.color !== undefined) meta.color = item.color.trim();
      if (!sameObj(meta, role.meta || {})) changes.push(ctx.edit(role, { meta }));
    }
    if (changes.length) ctx.commit(changes);
    return { updated: changes.length, items: changes.map(r => ({ roleId: r.id, rev: r.rev, meta: r.meta })) };
  });

  // ==================== 5. 无限故事画布 (8 tools, JSON Canvas 1.0) ====================
  const canvasNodeSchema = {
    type: 'object',
    properties: {
      id: str('节点 ID（新增时可省略自动生成）', 100),
      type: choice('节点类型：text 文本卡、ref 关联书库记录卡、group 分组框', canvasNodeTypes),
      x: num('X 坐标'),
      y: num('Y 坐标'),
      width: num('宽度（80-2400）'),
      height: num('高度（56-2400）'),
      color: str('颜色（1-6 预设色或十六进制）', 32),
      title: str('卡片标题', 256),
      text: str('卡片正文（Markdown）', 20000),
      label: str('分组框标题（type=group 时）', 200),
      refId: str('关联书库记录 ID（type=ref 时必填）', 100),
      refType: choice('关联记录类型', refTypes),
    },
  };
  const canvasEdgeSchema = {
    type: 'object',
    properties: {
      id: str('连线 ID（新增时可省略自动生成）', 100),
      fromNode: id('起点节点 ID'),
      toNode: id('终点节点 ID'),
      fromSide: choice('起点锚点方向', sides),
      toSide: choice('终点锚点方向', sides),
      fromEnd: choice('起点端点样式', ends),
      toEnd: choice('终点端点样式', ends),
      color: str('连线颜色', 32),
      label: str('连线标注文字', 120),
    },
  };

  read('canvases_list', '分页列出无限故事画布，返回每张画布的节点数与连线数。省略 bookId 列出全部。', {
    bookId: str('可选，作品 ID、共享世界观 ID，或空串查全局画布', 100),
    includeShared: bool('传 bookId 时是否同时含绑定共享世界观的画布，默认 true'),
    ...page,
  }, [], (a, ctx) => {
    let rows;
    if (a.bookId === undefined) {
      rows = ctx.records.filter(r => r.type === 'canvas' && !r.deleted);
    } else if (a.bookId === '') {
      rows = ctx.records.filter(r => r.type === 'canvas' && !r.deleted && !r.bookId);
    } else {
      const { ids } = scopeIds(ctx, a.bookId, a.includeShared !== false);
      rows = ctx.records.filter(r => r.type === 'canvas' && !r.deleted && ids.has(r.bookId));
    }
    return paginate(rows.sort(recent), a, r => {
      const m = canvasMeta(r);
      return { ...summarizeBase(r), canvasId: r.id, nodeCount: m.nodes.length, edgeCount: m.edges.length };
    });
  });

  read('canvas_read', '读取指定无限故事画布的完整 JSON Canvas 1.0 节点、连线与说明。', {
    canvasId: id('画布 ID'),
  }, ['canvasId'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    const m = canvasMeta(c);
    return { ...summarizeBase(c), canvasId: c.id, markdown: c.body, version: m.version, nodes: m.nodes, edges: m.edges };
  });

  write('canvas_create', '新建无限故事画布（兼容 JSON Canvas 1.0 格式），可同时写入初始节点与连线。', {
    bookId: str('所属作品 ID 或共享世界观 ID，留空表示全局画布', 100),
    title: { ...str('画布名称', 256), minLength: 1 },
    tag: str('画布分类标签', 120),
    markdown,
    nodes: { type: 'array', items: canvasNodeSchema, maxItems: 500, description: '初始节点列表' },
    edges: { type: 'array', items: canvasEdgeSchema, maxItems: 1000, description: '初始连线列表' },
  }, ['title'], (a, ctx) => {
    const bookId = (a.bookId || '').trim();
    if (bookId) getContainer(ctx, bookId);
    const title = a.title.trim();
    if (!title) throw Error('画布名称不能为空');
    const nodes = (a.nodes || []).map(n => normalizeCanvasNode(n, 'n_' + ctx.id()));
    const nodeIds = new Set(nodes.map(n => n.id));
    if (nodeIds.size !== nodes.length) throw Error('画布节点 ID 不能重复');
    const edges = (a.edges || []).map(e => normalizeCanvasEdge(e, 'e_' + ctx.id(), nodeIds));
    const row = ctx.create('canvas', {
      bookId, title, tag: (a.tag || '剧情').trim(), body: a.markdown || '',
      meta: { version: '1.0', nodes, edges },
    });
    ctx.commit([row]);
    return { ...summarizeBase(row), canvasId: row.id, nodes, edges };
  });

  write('canvas_update', '修改故事画布名称、标签、说明，或整体替换节点与连线数组，支持 expectedRev。', {
    canvasId: id('画布 ID'),
    title: { ...str('画布名称', 256), minLength: 1 },
    tag: str('画布分类标签', 120),
    markdown,
    nodes: { type: 'array', items: canvasNodeSchema, maxItems: 500, description: '完整节点数组' },
    edges: { type: 'array', items: canvasEdgeSchema, maxItems: 1000, description: '完整连线数组' },
    ...expected,
  }, ['canvasId'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    checkRev(c, a.expectedRev);
    const patch = {};
    if (a.title !== undefined) {
      if (!a.title.trim()) throw Error('画布名称不能为空');
      patch.title = a.title.trim();
    }
    if (a.tag !== undefined) patch.tag = a.tag.trim();
    if (a.markdown !== undefined) patch.body = a.markdown;
    if (a.nodes !== undefined || a.edges !== undefined) {
      const prev = canvasMeta(c);
      const nodes = a.nodes !== undefined ? a.nodes.map(n => normalizeCanvasNode(n, 'n_' + ctx.id())) : prev.nodes;
      const nodeIds = new Set(nodes.map(n => n.id));
      if (nodeIds.size !== nodes.length) throw Error('画布节点 ID 不能重复');
      const rawEdges = a.edges !== undefined ? a.edges : prev.edges.filter(e => nodeIds.has(e.fromNode) && nodeIds.has(e.toNode));
      const edges = rawEdges.map(e => normalizeCanvasEdge(e, 'e_' + ctx.id(), nodeIds));
      patch.meta = { version: '1.0', nodes, edges };
    }
    if (!Object.keys(patch).length) throw Error('请指定要修改的字段');
    const next = ctx.edit(c, patch);
    ctx.commit([next]);
    const m = canvasMeta(next);
    return { ...summarizeBase(next), canvasId: next.id, nodeCount: m.nodes.length, edgeCount: m.edges.length };
  });

  write('canvas_node_upsert', '在故事画布中新增或更新单个节点（文本卡、分组框或关联书库记录卡），支持 expectedRev。', {
    canvasId: id('画布 ID'),
    node: { ...canvasNodeSchema, description: '节点定义；传已有 id 则更新，省略则新建' },
    ...expected,
  }, ['canvasId', 'node'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    checkRev(c, a.expectedRev);
    const m = canvasMeta(c);
    const nodes = m.nodes.map(n => ({ ...n }));
    const idx = a.node.id ? nodes.findIndex(n => n.id === a.node.id) : -1;
    const base = idx >= 0 ? nodes[idx] : {};
    const merged = { ...base, ...a.node };
    if (merged.type === 'ref' && merged.refId) {
      const target = ctx.records.find(r => r.id === merged.refId && !r.deleted);
      if (target) {
        if (!merged.refType) merged.refType = target.type;
        if (!merged.title) merged.title = target.title || '未命名';
      }
    }
    const normalized = normalizeCanvasNode(merged, idx >= 0 ? base.id : 'n_' + ctx.id());
    if (idx >= 0) nodes[idx] = normalized; else nodes.push(normalized);
    if (nodes.length > 500) throw Error('单张画布节点不能超过 500 个');
    const next = ctx.edit(c, { meta: { version: '1.0', nodes, edges: m.edges } });
    ctx.commit([next]);
    return { canvasId: next.id, rev: next.rev, created: idx < 0, node: normalized, nodeCount: nodes.length };
  });

  write('canvas_node_delete', '从故事画布删除指定节点，并自动清理与之相连的所有连线，支持 expectedRev。', {
    canvasId: id('画布 ID'),
    nodeId: id('待删除节点 ID'),
    ...expected,
  }, ['canvasId', 'nodeId'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    checkRev(c, a.expectedRev);
    const m = canvasMeta(c);
    const nodes = m.nodes.filter(n => n.id !== a.nodeId);
    if (nodes.length === m.nodes.length) throw Error('画布中找不到指定节点');
    const edges = m.edges.filter(e => e.fromNode !== a.nodeId && e.toNode !== a.nodeId);
    const next = ctx.edit(c, { meta: { version: '1.0', nodes, edges } });
    ctx.commit([next]);
    return { canvasId: next.id, rev: next.rev, removedNodeId: a.nodeId, removedEdges: m.edges.length - edges.length };
  });

  write('canvas_edge_upsert', '在故事画布中新增或更新一条节点连线，支持箭头方向、颜色与标注，支持 expectedRev。', {
    canvasId: id('画布 ID'),
    edge: { ...canvasEdgeSchema, required: ['fromNode', 'toNode'], description: '连线定义；传已有 id 则更新，省略则新建' },
    ...expected,
  }, ['canvasId', 'edge'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    checkRev(c, a.expectedRev);
    const m = canvasMeta(c);
    const nodeIds = new Set(m.nodes.map(n => n.id));
    const edges = m.edges.map(e => ({ ...e }));
    const idx = a.edge.id ? edges.findIndex(e => e.id === a.edge.id) : -1;
    const base = idx >= 0 ? edges[idx] : {};
    const normalized = normalizeCanvasEdge({ ...base, ...a.edge }, idx >= 0 ? base.id : 'e_' + ctx.id(), nodeIds);
    if (idx >= 0) edges[idx] = normalized; else edges.push(normalized);
    if (edges.length > 1000) throw Error('单张画布连线不能超过 1000 条');
    const next = ctx.edit(c, { meta: { version: '1.0', nodes: m.nodes, edges } });
    ctx.commit([next]);
    return { canvasId: next.id, rev: next.rev, created: idx < 0, edge: normalized, edgeCount: edges.length };
  });

  write('canvas_edge_delete', '从故事画布删除指定连线，支持 expectedRev。', {
    canvasId: id('画布 ID'),
    edgeId: id('待删除连线 ID'),
    ...expected,
  }, ['canvasId', 'edgeId'], (a, ctx) => {
    const c = getByType(ctx, a.canvasId, 'canvas');
    checkRev(c, a.expectedRev);
    const m = canvasMeta(c);
    const edges = m.edges.filter(e => e.id !== a.edgeId);
    if (edges.length === m.edges.length) throw Error('画布中找不到指定连线');
    const next = ctx.edit(c, { meta: { version: '1.0', nodes: m.nodes, edges } });
    ctx.commit([next]);
    return { canvasId: next.id, rev: next.rev, removedEdgeId: a.edgeId, edgeCount: edges.length };
  });

  // ==================== 6. 章节细纲 / 节拍表 (6 tools) ====================
  const beatSchema = {
    type: 'object',
    properties: {
      id: str('节拍 ID（新增时可省略自动生成）', 100),
      title: { ...str('节拍标题（如：起·雨夜异响）', 200), minLength: 1 },
      summary: str('节拍内容、冲突与推进要点', 4000),
      pov: str('视角人物（POV）', 100),
      location: str('地点', 120),
      roleIds: { type: 'array', items: id('出场角色 ID'), maxItems: 50, description: '关联角色 ID 列表' },
      foreshadowIds: { type: 'array', items: id('关联伏笔 ID'), maxItems: 50, description: '关联埋设/回收的伏笔 ID 列表' },
      done: bool('该节拍是否已写完'),
      sceneId: str('已转换关联的场景 ID', 100),
    },
  };

  function normalizeBeat(input, fallbackId) {
    const title = String(input.title || '').trim();
    if (!title) throw Error('细纲节拍标题不能为空');
    const beat = {
      id: input.id ? String(input.id).slice(0, 100) : fallbackId,
      title: title.slice(0, 200),
      summary: String(input.summary || '').trim().slice(0, 4000),
      done: input.done === true,
    };
    if (input.pov && String(input.pov).trim()) beat.pov = String(input.pov).trim().slice(0, 100);
    if (input.location && String(input.location).trim()) beat.location = String(input.location).trim().slice(0, 120);
    if (Array.isArray(input.roleIds) && input.roleIds.length) beat.roleIds = [...new Set(input.roleIds)];
    if (Array.isArray(input.foreshadowIds) && input.foreshadowIds.length) beat.foreshadowIds = [...new Set(input.foreshadowIds)];
    if (input.sceneId && String(input.sceneId).trim()) beat.sceneId = String(input.sceneId).trim().slice(0, 100);
    return beat;
  }

  function formatChapterOutline(ctx, ch) {
    const m = ch.meta && typeof ch.meta === 'object' ? ch.meta : {};
    const beats = Array.isArray(m.beats) ? m.beats : [];
    const childScenes = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === ch.bookId && r.meta?.chapterId === ch.id);
    const words = count(ch.body) + childScenes.reduce((n, s) => n + count(s.body), 0);
    const targetWords = Number(m.targetWords) || 0;
    const doneBeats = beats.filter(b => b.done).length;
    return {
      bookId: ch.bookId, nodeId: ch.id, rev: ch.rev, title: ch.title, volume: ch.tag,
      words, targetWords,
      wordProgress: targetWords > 0 ? Math.min(100, Math.round((words / targetWords) * 100)) : null,
      status: m.status || 'draft',
      summary: m.summary || '',
      goal: m.goal || '',
      hook: m.hook || '',
      outlineMarkdown: m.outlineMarkdown || '',
      beatCount: beats.length,
      doneBeats,
      beats,
    };
  }

  function getChapter(ctx, bookId, nodeId) {
    getBook(ctx, bookId);
    const ch = getByType(ctx, nodeId, 'chapter');
    if (ch.bookId !== bookId) throw Error('章节不属于指定作品');
    return ch;
  }

  read('chapter_outline_read', '读取指定章节的完整细纲：本章梗概、目标、章末钩子、目标字数、完成进度、全部细纲节拍与长细纲备注。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
  }, ['bookId', 'nodeId'], (a, ctx) => formatChapterOutline(ctx, getChapter(ctx, a.bookId, a.nodeId)));

  write('chapter_outline_update', '更新章节细纲的梗概、目标、章末钩子、目标字数、写作状态、自由 Markdown 细纲或整体替换节拍列表，支持 expectedRev。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
    summary: str('本章核心梗概', 2000),
    goal: str('本章主角目标/核心冲突', 1000),
    hook: str('章末悬念/断章钩子', 1000),
    status: choice('章节状态', sceneStatuses),
    targetWords: { type: 'integer', minimum: 0, maximum: 500000, description: '目标字数（0 表示不设目标）' },
    outlineMarkdown: str('自由格式长细纲备注（Markdown）', 200000),
    beats: { type: 'array', items: beatSchema, maxItems: 200, description: '可选，整体替换细纲节拍列表' },
    ...expected,
  }, ['bookId', 'nodeId'], (a, ctx) => {
    const ch = getChapter(ctx, a.bookId, a.nodeId);
    checkRev(ch, a.expectedRev);
    const meta = { ...(ch.meta || {}) };
    let changed = false;
    for (const k of ['summary', 'goal', 'hook', 'status', 'outlineMarkdown']) {
      if (a[k] !== undefined) {
        meta[k] = k === 'outlineMarkdown' ? a[k] : a[k].trim();
        changed = true;
      }
    }
    if (a.targetWords !== undefined) { meta.targetWords = a.targetWords; changed = true; }
    if (a.beats !== undefined) {
      const normalized = a.beats.map(b => normalizeBeat(b, 'bt_' + ctx.id()));
      if (new Set(normalized.map(b => b.id)).size !== normalized.length) throw Error('细纲节拍 ID 不能重复');
      meta.beats = normalized;
      changed = true;
    }
    if (!changed) throw Error('请指定要修改的细纲字段');
    const next = ctx.edit(ch, { meta });
    ctx.commit([next]);
    return formatChapterOutline(ctx, next);
  });

  write('chapter_beat_upsert', '在章节细纲中新增或修改单条节拍（传已有 id 则更新，省略则新建），可指定插入位置 index，支持 expectedRev。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
    beat: { ...beatSchema, required: ['title'], description: '细纲节拍定义' },
    index: { type: 'integer', minimum: 0, maximum: 200, description: '可选，新增节拍时的插入下标' },
    ...expected,
  }, ['bookId', 'nodeId', 'beat'], (a, ctx) => {
    const ch = getChapter(ctx, a.bookId, a.nodeId);
    checkRev(ch, a.expectedRev);
    const meta = { ...(ch.meta || {}) };
    const beats = Array.isArray(meta.beats) ? meta.beats.map(b => ({ ...b })) : [];
    const idx = a.beat.id ? beats.findIndex(b => b.id === a.beat.id) : -1;
    const base = idx >= 0 ? beats[idx] : {};
    const normalized = normalizeBeat({ ...base, ...a.beat }, idx >= 0 ? base.id : 'bt_' + ctx.id());
    if (idx >= 0) {
      beats[idx] = normalized;
    } else {
      if (beats.length >= 200) throw Error('单章细纲节拍不能超过 200 条');
      const pos = a.index !== undefined ? Math.min(a.index, beats.length) : beats.length;
      beats.splice(pos, 0, normalized);
    }
    meta.beats = beats;
    const next = ctx.edit(ch, { meta });
    ctx.commit([next]);
    return { ...formatChapterOutline(ctx, next), created: idx < 0, beat: normalized };
  });

  write('chapter_beat_delete', '删除章节细纲中的指定节拍，支持 expectedRev。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
    beatId: id('待删除节拍 ID'),
    ...expected,
  }, ['bookId', 'nodeId', 'beatId'], (a, ctx) => {
    const ch = getChapter(ctx, a.bookId, a.nodeId);
    checkRev(ch, a.expectedRev);
    const meta = { ...(ch.meta || {}) };
    const prev = Array.isArray(meta.beats) ? meta.beats : [];
    const beats = prev.filter(b => b.id !== a.beatId);
    if (beats.length === prev.length) throw Error('章节细纲中找不到指定节拍');
    meta.beats = beats;
    const next = ctx.edit(ch, { meta });
    ctx.commit([next]);
    return { ...formatChapterOutline(ctx, next), removedBeatId: a.beatId };
  });

  write('chapter_beats_reorder', '原子重排章节细纲中全部节拍的先后顺序，支持 expectedRev。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
    beatIds: { type: 'array', items: id('节拍 ID'), minItems: 1, maxItems: 200, description: '完整节拍 ID 顺序数组' },
    ...expected,
  }, ['bookId', 'nodeId', 'beatIds'], (a, ctx) => {
    const ch = getChapter(ctx, a.bookId, a.nodeId);
    checkRev(ch, a.expectedRev);
    const meta = { ...(ch.meta || {}) };
    const prev = Array.isArray(meta.beats) ? meta.beats : [];
    const byId = new Map(prev.map(b => [b.id, b]));
    if (byId.size !== a.beatIds.length || new Set(a.beatIds).size !== byId.size || !a.beatIds.every(k => byId.has(k))) {
      throw Error('必须包含该章节全部细纲节拍且不得重复');
    }
    meta.beats = a.beatIds.map(k => byId.get(k));
    const next = ctx.edit(ch, { meta });
    ctx.commit([next]);
    return formatChapterOutline(ctx, next);
  });

  write('chapter_outline_to_scenes', '按章节细纲的节拍一键生成对应的场景（scene）节点，已转换过的节拍会自动跳过不重复创建。', {
    bookId: id('作品 ID'),
    nodeId: id('章节 ID'),
    onlyPending: bool('为 true 时仅转换尚未标记完成的节拍'),
    ...expected,
  }, ['bookId', 'nodeId'], (a, ctx) => {
    const ch = getChapter(ctx, a.bookId, a.nodeId);
    checkRev(ch, a.expectedRev);
    const meta = { ...(ch.meta || {}) };
    const beats = Array.isArray(meta.beats) ? meta.beats.map(b => ({ ...b })) : [];
    if (!beats.length) throw Error('该章节还没有细纲节拍，请先添加细纲节拍');
    const existingScenes = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === a.bookId && r.meta?.chapterId === ch.id);
    const existingIds = new Set(existingScenes.map(s => s.id));
    let nextOrder = existingScenes.reduce((m, s) => Math.max(m, s.order), 0);
    const createdScenes = [];
    for (const beat of beats) {
      if (beat.sceneId && existingIds.has(beat.sceneId)) continue;
      if (a.onlyPending && beat.done) continue;
      nextOrder++;
      const sMeta = {
        chapterId: ch.id,
        status: beat.done ? 'draft' : 'outline',
        ...(beat.pov ? { pov: beat.pov } : {}),
        ...(beat.location ? { location: beat.location } : {}),
        ...(beat.summary ? { goal: beat.summary.slice(0, 500) } : {}),
        ...(Array.isArray(beat.roleIds) && beat.roleIds.length ? { roleIds: [...beat.roleIds] } : {}),
      };
      const row = ctx.create('scene', {
        bookId: a.bookId, title: beat.title, tag: beat.pov || '',
        body: '', order: nextOrder, meta: sMeta,
      });
      beat.sceneId = row.id;
      createdScenes.push(row);
    }
    if (!createdScenes.length) return { bookId: a.bookId, nodeId: ch.id, rev: ch.rev, createdCount: 0, scenes: [] };
    meta.beats = beats;
    const nextCh = ctx.edit(ch, { meta });
    ctx.commit([nextCh, ...createdScenes]);
    return {
      bookId: a.bookId, nodeId: nextCh.id, rev: nextCh.rev,
      createdCount: createdScenes.length,
      scenes: createdScenes.map(s => ({ sceneId: s.id, title: s.title, order: s.order, meta: s.meta })),
    };
  });

  // ==================== 7. 角色卡图片（头像与图集，3 tools） ====================
  const IMAGE_DATA_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  const MAX_IMAGE_CHARS = 1100000; // ~800 KB binary

  function validateImageDataUrl(raw) {
    const s = String(raw || '').trim();
    if (!IMAGE_DATA_RE.test(s)) throw Error('仅支持 png、jpeg、webp 或 gif 格式的 Base64 Data URL');
    if (s.length > MAX_IMAGE_CHARS) throw Error('单张图片编码不能超过 800 KB，请适当压缩后再上传');
    return s;
  }

  function roleImagesInfo(role, includeData = false) {
    const m = role.meta && typeof role.meta === 'object' ? role.meta : {};
    const list = Array.isArray(m.images) ? m.images : [];
    const avatar = typeof m.avatar === 'string' && IMAGE_DATA_RE.test(m.avatar) ? m.avatar : (list[0]?.dataUrl || '');
    return {
      roleId: role.id, bookId: role.bookId, rev: role.rev, name: role.title,
      hasAvatar: !!avatar,
      ...(includeData && avatar ? { avatar } : {}),
      count: list.length,
      images: list.map(img => ({
        id: img.id, caption: img.caption || '',
        mime: (/^data:(image\/[a-z]+);/.exec(img.dataUrl || '') || [])[1] || 'image/jpeg',
        bytes: Math.floor(((img.dataUrl || '').split(',')[1] || '').length * 0.75),
        isAvatar: !!avatar && img.dataUrl === avatar,
        created: img.created || 0,
        ...(includeData ? { dataUrl: img.dataUrl } : {}),
      })),
    };
  }

  read('role_images_list', '列出指定角色卡的头像与配图元数据，传 includeData: true 时包含 Base64 dataUrl。', {
    roleId: id('角色 ID'),
    includeData: bool('是否返回完整图片 Base64 dataUrl，默认 false'),
  }, ['roleId'], (a, ctx) => roleImagesInfo(getByType(ctx, a.roleId, 'role'), a.includeData === true));

  write('role_image_add', '为角色卡添加一张图片（png/jpeg/webp/gif Base64 Data URL，单张上限 800 KB，单角色最多 8 张），支持 expectedRev。', {
    roleId: id('角色 ID'),
    dataUrl: { type: 'string', description: '图片 Base64 Data URL（data:image/png|jpeg|webp|gif;base64,...）', minLength: 30, maxLength: MAX_IMAGE_CHARS },
    caption: str('图片说明（如：正装立绘、战损造型）', 200),
    setAsAvatar: bool('是否设为角色主头像（首张图片默认设为主头像）'),
    ...expected,
  }, ['roleId', 'dataUrl'], (a, ctx) => {
    const role = getByType(ctx, a.roleId, 'role');
    checkRev(role, a.expectedRev);
    const dataUrl = validateImageDataUrl(a.dataUrl);
    const m = { ...(role.meta || {}) };
    const images = Array.isArray(m.images) ? m.images.map(x => ({ ...x })) : [];
    if (images.length >= 8) throw Error('单个角色卡最多保存 8 张图片');
    const img = { id: 'img_' + ctx.id(), caption: (a.caption || '').trim(), dataUrl, created: Date.now() };
    images.push(img);
    m.images = images;
    if (a.setAsAvatar === true || !m.avatar) m.avatar = dataUrl;
    const next = ctx.edit(role, { meta: m });
    ctx.commit([next]);
    return { ...roleImagesInfo(next, false), addedImageId: img.id };
  });

  write('role_image_update', '修改角色卡指定图片的说明、切换为主头像，或传 remove: true 删除该图片，支持 expectedRev。', {
    roleId: id('角色 ID'),
    imageId: id('图片 ID'),
    caption: str('更新图片说明', 200),
    setAsAvatar: bool('将该图片设为角色主头像'),
    remove: bool('为 true 时从角色卡删除该图片'),
    ...expected,
  }, ['roleId', 'imageId'], (a, ctx) => {
    const role = getByType(ctx, a.roleId, 'role');
    checkRev(role, a.expectedRev);
    const m = { ...(role.meta || {}) };
    const images = Array.isArray(m.images) ? m.images.map(x => ({ ...x })) : [];
    const idx = images.findIndex(x => x.id === a.imageId);
    if (idx < 0) throw Error('角色卡中找不到指定图片');
    if (a.remove === true) {
      const removed = images.splice(idx, 1)[0];
      m.images = images;
      if (m.avatar === removed.dataUrl) m.avatar = images[0]?.dataUrl || '';
      if (!m.avatar) delete m.avatar;
    } else {
      if (a.caption !== undefined) images[idx].caption = a.caption.trim();
      if (a.setAsAvatar === true) m.avatar = images[idx].dataUrl;
      if (a.caption === undefined && a.setAsAvatar !== true) throw Error('请指定 caption、setAsAvatar 或 remove');
      m.images = images;
    }
    const next = ctx.edit(role, { meta: m });
    ctx.commit([next]);
    return roleImagesInfo(next, false);
  });

  // ── 9. 正文双版比对（默认左版 GPT / 右版 Gemini） ────────────────────────────
  function getActiveRecord(ctx, recordId) {
    const r = ctx.records.find(x => x.id === recordId && !x.deleted);
    if (!r) throw Error('记录不存在或已在回收站');
    return r;
  }

  function readCompareMeta(r) {
    const c = r.meta && typeof r.meta === 'object' && r.meta.compare && typeof r.meta.compare === 'object'
      ? r.meta.compare : {};
    return {
      leftLabel: typeof c.leftLabel === 'string' && c.leftLabel.trim() ? c.leftLabel.trim() : 'GPT 版',
      rightLabel: typeof c.rightLabel === 'string' && c.rightLabel.trim() ? c.rightLabel.trim() : 'Gemini 版',
      leftText: typeof c.leftText === 'string' ? c.leftText : '',
      rightText: typeof c.rightText === 'string' ? c.rightText : '',
      updated: Number.isFinite(c.updated) ? c.updated : 0,
    };
  }

  read('compare_read', '读取指定记录（如章节/场景）保存的左右双版比对内容（默认左版 GPT、右版 Gemini），返回逐段差异高亮数据与统计；也可临时传入 leftText/rightText 直接比对。', {
    id: id('记录 ID（章节、场景或任意正文记录）'),
    includeText: bool('是否返回完整 leftText 与 rightText 原文，默认 true'),
    onlyDiffs: bool('是否仅返回有差异的段落行，默认 false'),
    leftText: str('可选，临时覆盖左侧文本用于即时比对（不写入书库）', 500000),
    rightText: str('可选，临时覆盖右侧文本用于即时比对（不写入书库）', 500000),
  }, ['id'], (a, ctx) => {
    const r = getActiveRecord(ctx, a.id);
    const saved = readCompareMeta(r);
    const leftText = a.leftText !== undefined ? a.leftText : saved.leftText;
    const rightText = a.rightText !== undefined ? a.rightText : saved.rightText;
    const cmp = compareTexts(leftText, rightText);
    const rows = a.onlyDiffs === true
      ? cmp.rows.filter(row => row.type !== 'equal' && row.type !== 'blank')
      : cmp.rows;
    return {
      id: r.id,
      type: r.type,
      title: r.title,
      rev: r.rev,
      hasCompare: !!(leftText || rightText),
      leftLabel: saved.leftLabel,
      rightLabel: saved.rightLabel,
      updated: saved.updated,
      separator: cmp.separator,
      stats: cmp.stats,
      rows,
      ...(a.includeText !== false ? { leftText, rightText } : {}),
    };
  });

  write('compare_save', '为指定记录（如章节/场景）写入或更新双版比对文本（默认左版「GPT 版」、右版「Gemini 版」），保存到 record.meta.compare 并支持跨端同步、只更新单侧与 expectedRev。', {
    id: id('记录 ID（章节、场景或任意正文记录）'),
    leftText: str('左侧版本正文（默认 GPT 版），不传则保留原值', 500000),
    rightText: str('右侧版本正文（默认 Gemini 版），不传则保留原值', 500000),
    leftLabel: str('左侧版本名称，默认「GPT 版」', 60),
    rightLabel: str('右侧版本名称，默认「Gemini 版」', 60),
    clear: bool('为 true 时清空该记录已保存的双版比对数据'),
    ...expected,
  }, ['id'], (a, ctx) => {
    const r = getActiveRecord(ctx, a.id);
    checkRev(r, a.expectedRev);
    const m = { ...(r.meta || {}) };
    if (a.clear === true) {
      delete m.compare;
      const next = ctx.edit(r, { meta: m });
      ctx.commit([next]);
      return { id: next.id, type: next.type, title: next.title, rev: next.rev, hasCompare: false, cleared: true };
    }
    if (a.leftText === undefined && a.rightText === undefined && a.leftLabel === undefined && a.rightLabel === undefined) {
      throw Error('请至少提供 leftText、rightText、leftLabel、rightLabel 或 clear');
    }
    const prev = readCompareMeta(r);
    const nextCmp = {
      leftLabel: a.leftLabel !== undefined ? (a.leftLabel.trim() || 'GPT 版') : prev.leftLabel,
      rightLabel: a.rightLabel !== undefined ? (a.rightLabel.trim() || 'Gemini 版') : prev.rightLabel,
      leftText: a.leftText !== undefined ? a.leftText : prev.leftText,
      rightText: a.rightText !== undefined ? a.rightText : prev.rightText,
      updated: Date.now(),
    };
    m.compare = nextCmp;
    if (JSON.stringify(m).length > 1900000) throw Error('双版比对文本过大，超出单条记录元数据上限');
    const next = ctx.edit(r, { meta: m });
    ctx.commit([next]);
    const diffRes = compareTexts(nextCmp.leftText, nextCmp.rightText);
    return {
      id: next.id,
      type: next.type,
      title: next.title,
      rev: next.rev,
      hasCompare: !!(nextCmp.leftText || nextCmp.rightText),
      leftLabel: nextCmp.leftLabel,
      rightLabel: nextCmp.rightLabel,
      updated: nextCmp.updated,
      stats: diffRes.stats,
    };
  });

  write('compare_apply', '将双版比对结果写入记录正文（支持全用左版 GPT、全用右版 Gemini，或按行逐段采纳合并），默认保留双版比对快照，支持 expectedRev。', {
    id: id('记录 ID'),
    choice: choice('采纳方式：left（全用左版）/ right（全用右版）/ merge（逐段合并）', ['left', 'right', 'merge']),
    picks: {
      type: 'array',
      description: '逐段采纳规则（仅 choice="merge" 时生效），每项指定 compare_read 返回的行序号 index 与 choice（left/right/both/skip）',
      minItems: 0,
      maxItems: 5000,
      items: {
        type: 'object',
        required: ['index', 'choice'],
        properties: {
          index: { type: 'integer', minimum: 0, maximum: 50000, description: '行序号 index' },
          choice: choice('该段采纳方式', ['left', 'right', 'both', 'skip']),
        },
      },
    },
    fallback: choice('merge 模式下未指定 picks 的差异段默认采纳哪一侧，默认 left', ['left', 'right']),
    keepCompare: bool('写入正文后是否保留双版比对数据，默认 true'),
    ...expected,
  }, ['id', 'choice'], (a, ctx) => {
    const r = getActiveRecord(ctx, a.id);
    checkRev(r, a.expectedRev);
    const saved = readCompareMeta(r);
    if (!saved.leftText && !saved.rightText) throw Error('该记录尚未保存双版比对内容');
    let nextBody = '';
    if (a.choice === 'left') {
      if (!saved.leftText) throw Error('左侧版本为空，无法写入正文');
      nextBody = saved.leftText;
    } else if (a.choice === 'right') {
      if (!saved.rightText) throw Error('右侧版本为空，无法写入正文');
      nextBody = saved.rightText;
    } else {
      const cmp = compareTexts(saved.leftText, saved.rightText);
      const pickMap = {};
      for (const item of a.picks || []) pickMap[item.index] = item.choice;
      nextBody = buildMergedText(cmp.rows, pickMap, a.fallback || 'left', cmp.separator);
    }
    const patch = { body: nextBody };
    if (a.keepCompare === false) {
      const m = { ...(r.meta || {}) };
      delete m.compare;
      patch.meta = m;
    }
    const next = ctx.edit(r, patch);
    ctx.commit([next]);
    return {
      id: next.id,
      type: next.type,
      title: next.title,
      rev: next.rev,
      words: count(next.body),
      appliedChoice: a.choice,
      keptCompare: a.keepCompare !== false,
    };
  });
};
