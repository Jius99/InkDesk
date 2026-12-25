'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const MB = 1024 * 1024, maxLibrary = 48 * MB, maxSnapshot = maxLibrary + 16384;
const types = new Set(['book', 'chapter', 'idea', 'role', 'lore', 'event', 'world', 'volume', 'scene', 'foreshadow', 'relation', 'canvas']);
const sharedTypes = new Set(['role', 'lore', 'event', 'relation', 'foreshadow', 'canvas']);
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(s);
const autoFile = /^backup-\d{4}-\d\d-\d\d-\d\d\.json$/;
const snapId = /^snap-\d{13}-[0-9a-f]{20}$/;
const invalidChars = /[\\/:*?"<>|\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const reserved = /^(?:con|prn|nul|aux|clock\$|conin\$|conout\$|(?:com|lpt)[0-9]) *(?:\.|$)/i;
const ownFile = s => typeof s === 'string' && s.length > 0 && s === s.trim() &&
  Buffer.byteLength(s) <= 235 && !s.startsWith('.') && !s.endsWith('.') &&
  s.replace(invalidChars, '') === s && !reserved.test(s.normalize('NFKC'));

function error(message) { throw new Error(message); }
function disk(fn) {
  try { return fn(); }
  catch (e) {
    if (e.code) error('文件读写失败，请检查本地目录、权限和可用空间');
    throw e;
  }
}
function folder(ctx, area, create = false) {
  const base = path.resolve(ctx.home);
  const root = fs.lstatSync(base);
  if (root.isSymbolicLink() || !root.isDirectory()) error('书库目录不能是链接');
  const dir = path.join(fs.realpathSync.native(base), area);
  let stat = fs.lstatSync(dir, {throwIfNoEntry:false});
  if (!stat && !create) return null;
  if (!stat) {
    fs.mkdirSync(dir, {mode:0o700});
    stat = fs.lstatSync(dir);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(dir) !== dir)
    error('不允许使用链接或重定向的书库子目录');
  return dir;
}
const ordinary = stat => stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
function checkOpened(file, fd, before) {
  const current = fs.lstatSync(file), opened = fs.fstatSync(fd);
  if (!ordinary(current) || !ordinary(opened) || fs.realpathSync.native(file) !== file ||
      [current, before].some(x => x && (x.dev !== opened.dev || x.ino !== opened.ino))) {
    error('不允许读写链接或被替换的文件');
  }
  return opened;
}

// 调用方只能提供文件名，不能提供路径。先检查目录项，再检查打开的文件句柄。
function readFile(dir, name, max, headOnly = false) {
  if (!dir || !ownFile(name)) error('找不到指定文件');
  const file = path.join(dir, name);
  const before = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!ordinary(before)) error('文件不存在或不是独立的普通文件');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const {size} = checkOpened(file, fd, before);
    if (size > max) error('文件过大，无法读取');
    const buf = Buffer.alloc(headOnly ? Math.min(16384, size) : size);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) error('文件读取不完整，请重试');
      offset += n;
    }
    return {bytes:size, text:buf.toString('utf8').replace(/^\uFEFF/, '')};
  } finally { fs.closeSync(fd); }
}

function writeNew(ctx, area, stem, extension, text) {
  return disk(() => {
    const dir = folder(ctx, area, true);
    for (let i = 1; i <= 1000; i++) {
      const name = stem + (i === 1 ? '' : '-' + i) + extension;
      if (!ownFile(name)) error('文件名不合法或过长');
      const file = path.join(dir, name);
      let fd;
      try { fd = fs.openSync(file, 'wx', 0o600); }
      catch (e) {
        if (e.code === 'EEXIST' && area === 'exports') continue;
        throw e;
      }
      try {
        checkOpened(file, fd);
        fs.writeFileSync(fd, text, 'utf8');
        fs.fsyncSync(fd);
        return {fileName:name, path:file, bytes:fs.fstatSync(fd).size};
      } finally { fs.closeSync(fd); }
    }
    error('同名导出太多，请指定新的文件名');
  });
}
function exportStem(input, title, ext) {
  if (input !== undefined) {
    if (!ownFile(input)) error('请只提供安全的文件名，不可包含路径或保留名称');
    const name = input.toLowerCase().endsWith(ext) ? input.slice(0, -ext.length) : input;
    if (!ownFile(name) || !ownFile(name + ext)) error('文件名不合法或过长');
    return name;
  }
  const name = Array.from(title.replace(invalidChars, '_')).slice(0, 52).join('').trim().replace(/\.+$/, '');
  return ownFile(name) ? name : '拾墨导出';
}

function listExports(ctx) {
  const files = [];
  for (const source of ['exports','data']) {
    const dir = folder(ctx, source);
    if (!dir) continue;
    for (const fileName of fs.readdirSync(dir)) {
      if (!ownFile(fileName) || !(source === 'data' ? autoFile : /\.(json|md|txt)$/i).test(fileName)) continue;
      const stat = fs.lstatSync(path.join(dir, fileName), {throwIfNoEntry:false});
      if (!ordinary(stat)) continue;
      files.push({source, fileName, bytes:stat.size, createdAt:Math.trunc(stat.mtimeMs),
        format:path.extname(fileName).slice(1).toLowerCase()});
    }
  }
  return files.sort((a,b) => b.createdAt - a.createdAt || a.fileName.localeCompare(b.fileName));
}
function parse(text) {
  try { return JSON.parse(text); }
  catch { error('JSON 文件损坏或格式不正确'); }
}
function validate(db) {
  if (db?.version !== 1 || !Array.isArray(db.records) || db.records.length > 100000)
    error('无法识别的拾墨备份或记录数量超限');
  const ids = new Map();
  for (const r of db.records) {
    if (!r || !validId(r.id) || !types.has(r.type) || !(r.bookId === '' || validId(r.bookId)) ||
        !['title','body','tag'].every(k => typeof r[k] === 'string') ||
        !['created','updated','order'].every(k => Number.isFinite(r[k])) ||
        !['deleted','pinned','archived'].every(k => typeof r[k] === 'boolean') ||
        !(r.meta === undefined || (r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta)))) error('记录格式不正确');
    if (ids.has(r.id)) error('备份含有重复的记录编号');
    ids.set(r.id, r.type);
  }
  for (const r of db.records) {
    if (r.bookId) {
      const ownerType = ids.get(r.bookId);
      const ok = r.type !== 'book' && r.type !== 'world' &&
        (ownerType === 'book' || (ownerType === 'world' && sharedTypes.has(r.type)));
      if (!ok) error('记录的所属作品缺失或不正确');
    }
  }
  return db.records;
}

function remapMeta(meta, remap) {
  if (meta === undefined) return undefined;
  const m = JSON.parse(JSON.stringify(meta));
  const mapId = v => (typeof v === 'string' && remap.has(v)) ? remap.get(v) : v;
  for (const k of ['worldId', 'volumeId', 'chapterId', 'fromRoleId', 'toRoleId', 'plantedChapterId', 'targetChapterId', 'resolvedChapterId']) {
    if (m[k]) m[k] = mapId(m[k]);
  }
  if (Array.isArray(m.roleIds)) m.roleIds = m.roleIds.map(mapId);
  if (Array.isArray(m.clues)) m.clues.forEach(c => { if (c && c.chapterId) c.chapterId = mapId(c.chapterId); });
  if (Array.isArray(m.nodes)) m.nodes.forEach(n => { if (n && n.refId) n.refId = mapId(n.refId); });
  if (Array.isArray(m.beats)) m.beats.forEach(b => {
    if (!b) return;
    if (b.sceneId) b.sceneId = mapId(b.sceneId);
    if (Array.isArray(b.roleIds)) b.roleIds = b.roleIds.map(mapId);
    if (Array.isArray(b.foreshadowIds)) b.foreshadowIds = b.foreshadowIds.map(mapId);
  });
  return m;
}
function copyInto(ctx, records, suffix) {
  // 先在内存中构建全部副本，再一次提交。只复制业务字段，不沿用历史同步版本。
  const allocated = new Set([...ctx.records, ...records].map(r => r.id)), remap = new Map();
  const copies = records.map(r => {
    const {body,tag,created,updated,order,deleted,pinned,archived,meta} = r;
    const title = (r.type === 'book' || r.type === 'world') ? r.title + suffix : r.title;
    const row = ctx.create(r.type, {title,body,tag,created,updated,order,deleted,pinned,archived,
      ...(meta !== undefined ? {meta} : {})});
    if (allocated.has(row.id)) error('副本编号冲突，请重试');
    allocated.add(row.id);
    remap.set(r.id, row.id);
    return row;
  });
  const changes = copies.map((r,i) => {
    const next = {...r, bookId:remap.get(records[i].bookId) || ''};
    if (records[i].meta !== undefined) next.meta = remapMeta(records[i].meta, remap);
    return next;
  });
  if (changes.length) ctx.commit(changes);
  const books = changes.filter(r => r.type === 'book');
  return {count:changes.length, bookCount:books.length,
    books:books.slice(0,30).map(r => ({id:r.id,title:r.title.slice(0,256)}))};
}

function readSnapshot(ctx, snapshotId, headOnly = false) {
  if (typeof snapshotId !== 'string' || !snapId.test(snapshotId)) error('快照编号不正确');
  const {text, bytes} = readFile(folder(ctx,'snapshots'), snapshotId + '.json', maxSnapshot, headOnly);
  // 文件头独立于正文，列出快照时只读取前 16 KiB。
  const split = text.indexOf(',"records":[');
  if (split < 0) error('快照格式不正确');
  const db = parse(headOnly ? text.slice(0, split) + '}' : text);
  const {version, snapshotId:id, label, bookId, bookTitle, createdAt, count} = db || {};
  if (version !== 1 || id !== snapshotId || !Number.isSafeInteger(createdAt) ||
      typeof label !== 'string' || typeof bookTitle !== 'string' || !(bookId === '' || validId(bookId)) ||
      !Number.isInteger(count) || count < 0 || count > 100000) error('快照头信息不正确');
  const result = {snapshotId,label,bookId,bookTitle,createdAt,count,bytes};
  if (headOnly) return result;
  const records = validate(db);
  if (records.length !== count || (bookId && (!records.some(r => r.type === 'book' && r.id === bookId) ||
      records.some(r => r.id !== bookId && r.bookId !== bookId)))) error('快照内容不完整或范围不正确');
  return {...result, records};
}
function paging(args, total, fallback = 30, max = 100) {
  const {offset = 0, limit = fallback} = args;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > max)
    error('分页范围不正确，limit 应在 1 到 ' + max + ' 之间');
  return {total,offset,limit,nextOffset:offset + limit < total ? offset + limit : null};
}
function page(args, data, key) {
  const p = paging(args, data.length);
  return {...p, [key]:data.slice(p.offset, p.offset + p.limit)};
}
function active(ctx, id, type) {
  const row = ctx.records.find(r => r.id === id && !r.deleted && (!type || r.type === type));
  if (!row || (row.bookId && !ctx.records.some(r => (r.type === 'book' || r.type === 'world') && r.id === row.bookId && !r.deleted)))
    error(type === 'book' ? '作品不存在或已在回收站' : '记录不存在或已在回收站');
  return row;
}
function exportText(args, ctx, md) {
  if (!!args.bookId === !!args.recordId) error('请提供 bookId 或 recordId，二选一');
  const row = args.bookId ? active(ctx, args.bookId, 'book') : active(ctx, args.recordId);
  const heading = (s, depth) => (md ? '#'.repeat(depth) + ' ' : '') + s.replace(/[\r\n]+/g,' ');
  const title = row.title || (args.bookId ? '未命名作品' : '未命名记录');
  const parts = [];
  let count = 1;
  if (args.bookId) {
    const chapters = ctx.records.filter(r => r.type === 'chapter' && !r.deleted && r.bookId === row.id)
      .sort((a,b) => a.order - b.order);
    if (!chapters.length) error('作品中没有可导出的章节');
    const scenes = ctx.records.filter(r => r.type === 'scene' && !r.deleted && r.bookId === row.id)
      .sort((a,b) => a.order - b.order);
    const byChapter = new Map();
    for (const s of scenes) {
      const cid = s.meta?.chapterId || '';
      if (!byChapter.has(cid)) byChapter.set(cid, []);
      byChapter.get(cid).push(s);
    }
    count = chapters.length;
    parts.push(heading(title, 1));
    let volume = '';
    for (const chapter of chapters) {
      if (chapter.tag && volume !== chapter.tag) parts.push(heading(chapter.tag, 2));
      volume = chapter.tag;
      parts.push(heading(chapter.title || '未命名章节', volume ? 3 : 2));
      const children = byChapter.get(chapter.id) || [];
      if (chapter.body || !children.length) parts.push(chapter.body);
      for (const s of children) {
        if (md && s.title) parts.push(heading(s.title, volume ? 4 : 3));
        if (s.body) parts.push(s.body);
      }
    }
  } else {
    if (row.title) parts.push(heading(row.title, 1));
    parts.push(row.body);
  }
  const ext = md ? '.md' : '.txt';
  return {...writeNew(ctx,'exports',exportStem(args.fileName, title, ext),ext,parts.join('\n\n')), count};
}

module.exports = function registerFiles(add) {
  const string = (description, maxLength = 100) => ({type:'string', description, maxLength});
  const bookId = string('原作品 ID'), recordId = string('原记录 ID'), snapshotId = string('快照编号');
  const fileName = string('仅文件名，不接受路径',235);
  const pages = {offset:{type:'integer',minimum:0,description:'起始位置，从 0 开始'},
    limit:{type:'integer',minimum:1,maximum:100,description:'每页条数，默认 30，上限 100'}};

  add('snapshot_create', '将作品或全库保存为本地快照，包括回收站。省略 bookId 保存全库。',
    {bookId, label:string('快照名称',120)}, [], (args,ctx) => {
      const {bookId = ''} = args;
      const book = bookId ? active(ctx,bookId,'book') : null;
      const records = book ? ctx.records.filter(r => r.id === bookId || r.bookId === bookId) : ctx.records;
      const label = args.label?.trim() || '手动快照';
      if (label.length > 120) error('快照名称不能超过 120 个字符');
      const createdAt = Date.now(), snapshotId = 'snap-' + createdAt + '-' + randomBytes(10).toString('hex');
      const meta = {snapshotId,label,bookId,bookTitle:book ? book.title.slice(0,256) : '',createdAt,count:records.length};
      const data = {version:1, ...meta, records};
      validate(data);
      const text = JSON.stringify(data);
      if (Buffer.byteLength(text) > maxSnapshot) error('快照文件过大');
      const {bytes} = writeNew(ctx, 'snapshots', snapshotId, '.json', text);
      return {...meta, bytes};
    }, 'write');

  add('snapshots_list', '按创建时间倒序列出本机快照，可按作品筛选。', {bookId,...pages}, [], (args,ctx) => disk(() => {
    const dir = folder(ctx,'snapshots'), entries = [];
    let skipped = 0;
    if (dir) for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !snapId.test(name.slice(0,-5))) continue;
      try {
        const meta = readSnapshot(ctx, name.slice(0,-5), true);
        if (!args.bookId || args.bookId === meta.bookId) entries.push(meta);
      } catch { skipped++; }
    }
    entries.sort((a,b) => b.createdAt - a.createdAt);
    return {...page(args,entries,'snapshots'), skipped};
  }), 'read');

  add('snapshot_read', '不传 recordId 分页返回记录目录。传原记录 ID 后分页读取正文，offset 为 UTF-16 偏移，请使用 nextOffset 续读。',
    {snapshotId,recordId,offset:pages.offset,limit:{type:'integer',minimum:1,maximum:32000,
      description:'目录默认 30 条，最多 100 条。正文默认 8000 个字符，最多 32000 个。'}},
    ['snapshotId'], (args,ctx) => {
      const {records,...meta} = disk(() => readSnapshot(ctx,args.snapshotId));
      if (!args.recordId) {
        const p = page(args,records,'records');
        p.records = p.records.map(({id,bookId,type,title,tag,deleted,archived,pinned,order,body}) =>
          ({id,bookId,type,title:title.slice(0,256),tag:tag.slice(0,128),deleted,archived,pinned,order,chars:body.length}));
        return {...meta,...p};
      }
      const row = records.find(r => r.id === args.recordId);
      if (!row) error('快照中没有该原记录');
      const p = paging(args,row.body.length,8000,32000);
      if (p.nextOffset && /[\uD800-\uDBFF]/.test(row.body[p.nextOffset - 1]) &&
          /[\uDC00-\uDFFF]/.test(row.body[p.nextOffset])) {
        p.nextOffset = p.nextOffset + 1 === p.total ? null : p.nextOffset + 1;
      }
      return {...meta,...p,record:{...row,body:row.body.slice(p.offset,p.nextOffset ?? p.total)}};
    }, 'read');

  add('snapshot_restore', '以全新 ID 恢复快照中的记录，保留原稿与回收站状态。重复恢复会产生多份副本。',
    {snapshotId}, ['snapshotId'], (args,ctx) => {
      const {records} = disk(() => readSnapshot(ctx,args.snapshotId));
      return copyInto(ctx,records,'（恢复副本）');
    }, 'write');

  for (const md of [false,true]) {
    add(md ? 'export_markdown' : 'export_txt', '在本机 exports 目录新建 ' + (md ? 'Markdown' : 'TXT') +
      ' 文件。传 bookId 按卷章顺序导出作品，或传 recordId 导出单条记录。同名自动编号。',
      {bookId,recordId,fileName}, [], (args,ctx) => exportText(args,ctx,md), 'write');
  }
  add('backup_create', '导出包含回收站的拾墨 v1 全库 JSON 备份，供电脑或手机导入为副本。',
    {fileName}, [], (args,ctx) => {
      const db = {version:1,records:ctx.records};
      validate(db);
      const text = JSON.stringify(db);
      if (Buffer.byteLength(text) > maxLibrary) error('备份超出 48 MB');
      const stem = exportStem(args.fileName, '拾墨备份-' + Date.now(), '.json');
      return {...writeNew(ctx,'exports',stem,'.json',text),source:'exports',count:ctx.records.length};
    }, 'write');
  add('exports_list', '列出本机导出文件与自动备份。仅允许导入这里列出的 JSON。',
    {...pages, source:{type:'string',enum:['exports','data'],description:'手动导出或自动备份'}}, [], (args,ctx) => {
      const files = disk(() => listExports(ctx));
      return page(args,files.filter(f => !args.source || f.source === args.source),'files');
    }, 'read');
  add('backup_import', '从 exports_list 中选择拾墨 JSON 备份导入为全新副本。不会覆盖现有记录。',
    {fileName,source:{type:'string',enum:['exports','data'],description:'exports 为手动备份，data 为自动备份'}},
    ['fileName'], (args,ctx) => {
      const records = disk(() => {
        const matches = listExports(ctx).filter(f => f.format === 'json' && f.fileName === args.fileName &&
            (args.source === undefined || args.source === f.source));
        if (!matches.length) error('请选择 exports_list 中的 JSON 备份文件名');
        if (matches.length > 1) error('两个目录存在同名备份，请指定 source');
        const {source,fileName} = matches[0];
        return validate(parse(readFile(folder(ctx,source),fileName,maxLibrary).text));
      });
      return copyInto(ctx,records,'（导入副本）');
    }, 'write');
  add('import_text', '把传入的 TXT 或 Markdown 内容原样保存为作品的新章节。仅接收文本，不读取路径。',
    {bookId,title:string('章节标题，省略时使用首行 Markdown 标题或“导入章节”',256),
      tag:string('分卷名',128),text:string('章节全文',maxLibrary)}, ['bookId','text'], (args,ctx) => {
      active(ctx,args.bookId,'book');
      const body = args.text.replace(/^\uFEFF/, '');
      if (!body.trim()) error('导入文本不能为空');
      if (Buffer.byteLength(body) > maxLibrary) error('导入文本超出 48 MB');
      const heading = /^#{1,6}[ \t]+([^\r\n]+)/.exec(body);
      const title = args.title?.trim() || heading?.[1].trim().slice(0,256) || '导入章节';
      const record = ctx.create('chapter',{bookId:args.bookId,title,tag:args.tag?.trim() || '',body});
      ctx.commit([record]);
      return {id:record.id,bookId:record.bookId,title:record.title,chars:body.length};
    }, 'write');
};
