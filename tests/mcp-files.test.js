'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const register = require('../mcp-files');

const fixture = [
  ['second','chapter','第二章','月夜','第一卷','b',2],
  ['b','book','灯雨','简介'],
  ['first','chapter','第一章','灯亮了💡。','第一卷','b',1],
  ['extra','chapter','尾声','夜尽','第二卷','b',3],
  ['hidden','chapter','草稿','已删除','','b',4],
  ['other','book','浮云'],
  ['free','idea','','未来的剧情'],
  ['note','idea','灵感','灯灭了','场景','b'],
  ['person','role','甲','主角','','b'],
  ['item','lore','灯','旧物','','b'],
  ['clock','event','停电','在第一章','','b'],
].map(([id,type,title,body='',tag='',bookId='',order=10]) => Object.freeze({
  id,type,title,body,tag,bookId,order,created:10,updated:11,deleted:id==='hidden',
  pinned:id==='free',archived:id==='note',base:'original',rev:'original',
}));
const idList = fixture.map(r => r.id);

function setup(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp,'inkdesk-files-'));
  t.after(() => {
    if (path.dirname(home) === tmp && /^inkdesk-files-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
    }
  });
  const tools = new Map(), commits = [];
  register((name,description,properties,required,handler,mode) => {
    assert.ok(!tools.has(name));
    assert.ok(description && ['write','read'].includes(mode));
    assert.ok(required.every(key => Object.hasOwn(properties,key)));
    tools.set(name,handler);
  });
  let serial = 0;
  const id = () => 'new_' + ++serial;
  const ctx = {
    home, id, records:Object.freeze([...fixture]),
    create:(type,fields) => Object.freeze({id:id(),rev:id(),type,created:100,updated:100,order:100,
      title:'',tag:'',body:'',bookId:'',deleted:false,archived:false,pinned:false,...fields,base:''}),
    commit(changes) { commits.push(changes); ctx.records = Object.freeze([...ctx.records,...changes]); },
  };
  return {ctx,home,commits,call:(tool,args={}) => tools.get(tool)(args,ctx)};
}

test('快照按作品筛选，分页浏览目录和含表情的正文，按原编号恢复到独立作品', t => {
  const {home,ctx,call,commits} = setup(t);
  assert.equal(call('snapshots_list').total,0);
  assert.equal(fs.existsSync(path.join(home,'snapshots')),false);
  const one = call('snapshot_create',{bookId:'b',label:'改稿前 “一”'});
  assert.equal(one.count,9);
  assert.equal(one.bookTitle,'灯雨');
  const {snapshotId} = one;
  call('snapshot_create');
  assert.equal(call('snapshots_list',{limit:1}).nextOffset,1);
  assert.deepEqual(call('snapshots_list',{bookId:'b'}).snapshots,[one]);
  const list = call('snapshot_read',{snapshotId,limit:3});
  assert.deepEqual(list.records.map(r => r.id),['second','b','first']);
  assert.equal(list.records[0].body,undefined);
  assert.equal(list.nextOffset,3);
  assert.equal(call('snapshot_read',{snapshotId,offset:3}).records.length,6);
  const read = offset => call('snapshot_read',{snapshotId,recordId:'first',offset,limit:4});
  const p = read(0), q = read(p.nextOffset);
  assert.equal(p.record.body,'灯亮了💡');
  assert.equal(p.record.body + q.record.body,'灯亮了💡。');
  assert.equal(q.nextOffset,null);
  assert.throws(() => call('snapshot_read',{snapshotId,recordId:'free'}),/没有/);
  assert.throws(() => call('snapshot_read',{snapshotId,offset:-1}),/分页/);
  assert.throws(() => call('snapshot_create',{bookId:'first'}),/作品/);
  assert.equal(commits.length,0);
  const result = call('snapshot_restore',{snapshotId});
  assert.equal(result.count,9);
  assert.equal(commits.length,1);
  const [changes] = commits;
  const book = changes.find(r => r.type === 'book');
  assert.equal(book.title,'灯雨（恢复副本）');
  assert.equal(result.books[0].id,book.id);
  assert.equal(book.bookId,'');
  assert.ok(changes.filter(r => r !== book).every(r => r.bookId === book.id));
  assert.ok(changes.every(r => !idList.includes(r.id) && r.base === '' && r.rev !== 'original'));
  assert.ok(changes.find(r => r.title === '草稿').deleted);
  assert.ok(changes.find(r => r.title === '灵感').archived);
  assert.equal(ctx.records.find(r => r.id === 'b').title,'灯雨');
  assert.notEqual(call('snapshot_restore',{snapshotId}).books[0].id,book.id);
});

test('TXT 与 Markdown 按用户顺序拼卷章，跳过回收站，同名不覆盖，单条记录可无标题', t => {
  const {call,commits} = setup(t);
  const first = call('export_txt',{bookId:'b',fileName:'灯雨.txt'});
  const second = call('export_txt',{recordId:'free',fileName:'灯雨'});
  assert.equal(first.fileName,'灯雨.txt');
  assert.notEqual(first.path,second.path);
  assert.equal(fs.readFileSync(first.path,'utf8'),'灯雨\n\n第一卷\n\n第一章\n\n灯亮了💡。\n\n第二章\n\n月夜\n\n第二卷\n\n尾声\n\n夜尽');
  assert.equal(fs.readFileSync(second.path,'utf8'),'未来的剧情');
  const md = call('export_markdown',{bookId:'b'});
  const s = fs.readFileSync(md.path,'utf8');
  assert.match(s,/^# 灯雨\n\n## 第一卷\n\n### 第一章/);
  assert.match(s,/## 第二卷\n\n### 尾声\n\n夜尽$/);
  assert.doesNotMatch(s,/草稿|主角|灵感/);
  assert.throws(() => call('export_txt',{bookId:'other'}),/没有/);
  assert.throws(() => call('export_txt',{recordId:'hidden'}),/回收站/);
  assert.throws(() => call('export_txt',{recordId:'first',bookId:'b'}),/二选一/);
  assert.equal(commits.length,0);
});

test('v1 全量备份保留回收站和未归入作品的灵感，导入与自动备份恢复都重新分配编号', t => {
  const {home,call,commits} = setup(t);
  const backup = call('backup_create',{fileName:'测试.json'});
  assert.deepEqual(JSON.parse(fs.readFileSync(backup.path,'utf8')),{version:1,records:fixture});
  const auto = 'backup-2026-12-25-11.json', dir = path.join(home,'data');
  fs.mkdirSync(dir);
  for (const name of [auto,'library.json','other.json']) fs.copyFileSync(backup.path,path.join(dir,name));
  const listed = call('exports_list');
  assert.equal(listed.total,2);
  assert.deepEqual(call('exports_list',{source:'data'}).files.map(f => f.fileName),[auto]);
  for (const fileName of ['测试.json',auto]) {
    const result = call('backup_import',{fileName});
    assert.equal(result.count,fixture.length);
    const added = commits.at(-1);
    assert.equal(new Set(added.map(r => r.id)).size,fixture.length);
    assert.equal(added[0].bookId,added[1].id);
    assert.equal(added[6].bookId,'');
    assert.equal(added[6].pinned,true);
    assert.equal(added[4].deleted,true);
  }
  assert.equal(commits.length,2);
  assert.ok(commits[1].every(r => !commits[0].some(p => p.id === r.id)));
  call('backup_create',{fileName:auto});
  assert.throws(() => call('backup_import',{fileName:auto}),/source/);
  assert.ok(call('backup_import',{fileName:auto,source:'data'}).count);
});

test('导入 Markdown、普通文本为新章，不把文本当本地文件路径', t => {
  const {call,commits} = setup(t);
  const saved = call('import_text',{bookId:'b',text:'\uFEFF# 雨夜\n\n  台词',tag:'第二卷'});
  assert.equal(saved.title,'雨夜');
  assert.equal(commits[0][0].body,'# 雨夜\n\n  台词');
  assert.equal(commits[0][0].tag,'第二卷');
  assert.equal(commits[0][0].type,'chapter');
  call('import_text',{bookId:'b',text:'../devices.json',title:'章'});
  assert.equal(commits[1][0].body,'../devices.json');
  assert.throws(() => call('import_text',{bookId:'b',text:'   '}),/不能为空/);
  assert.throws(() => call('import_text',{bookId:'hidden',text:'正文'}),/作品/);
  assert.equal(commits.length,2);
});

test('拒绝越界、保留设备、伪造备份、异常快照，拒绝后零写入', t => {
  const {call,home,commits} = setup(t);
  for (const fileName of ['../data/other.json','..\\data\\other.json','C:devices.json','\\\\server\\test',
      'CON','AUX.json','LPT1.tmp','NUL .json','COM¹.json','x:ads','x.json ','..','x\0','/test.json']) {
    assert.throws(() => call('backup_create',{fileName}),/文件名/);
    assert.throws(() => call('backup_import',{fileName}),/请选择/);
  }
  const saved = call('backup_create');
  for (const obj of [{version:2,records:[]},{version:1,records:[fixture[0]]},
      {version:1,records:[fixture[1],fixture[1]]},{version:1,records:[{...fixture[1],title:123}]}]) {
    fs.writeFileSync(saved.path,JSON.stringify(obj));
    assert.throws(() => call('backup_import',{fileName:saved.fileName}));
  }
  assert.throws(() => call('backup_import',{fileName:saved.fileName,source:'../exports'}),/请选择/);
  assert.throws(() => call('snapshot_read',{snapshotId:'../data/library'}),/编号/);
  const {snapshotId} = call('snapshot_create');
  fs.writeFileSync(path.join(home,'snapshots',snapshotId+'.json'),'{}');
  assert.equal(call('snapshots_list').skipped,1);
  assert.throws(() => call('snapshot_restore',{snapshotId}),/格式/);
  assert.equal(commits.length,0);
});

function makeLink(t, create) {
  try { create(); return true; }
  catch (e) {
    if (!['EPERM','ENOTSUP','EACCES'].includes(e.code)) throw e;
    t.skip('当前文件系统或受限测试环境不支持创建链接');
    return false;
  }
}

test('拒绝硬链接，重名备份不能读取或覆盖其他内容', t => {
  const {call,home,commits} = setup(t);
  const outside = path.join(home,'other');
  fs.mkdirSync(outside);
  const src = path.join(outside,'other.json');
  fs.writeFileSync(src,JSON.stringify({version:1,records:fixture}));
  fs.mkdirSync(path.join(home,'exports'));
  if (!makeLink(t, () => fs.linkSync(src,path.join(home,'exports','linked.json')))) return;
  assert.equal(call('exports_list').total,0);
  assert.throws(() => call('backup_import',{fileName:'linked.json'}),/请选择/);
  assert.equal(call('backup_create',{fileName:'linked.json'}).fileName,'linked-2.json');
  assert.equal(JSON.parse(fs.readFileSync(src)).records.length,fixture.length);
  assert.equal(commits.length,0);
});

test('快照目录联接不能把读写重定向到其他目录', t => {
  const {call,home} = setup(t);
  const outside = path.join(home,'other');
  fs.mkdirSync(outside);
  if (!makeLink(t, () => fs.symlinkSync(outside,path.join(home,'snapshots'),'junction'))) return;
  assert.throws(() => call('snapshot_create'),/链接|重定向/);
  assert.throws(() => call('snapshots_list'),/链接|重定向/);
  assert.deepEqual(fs.readdirSync(outside),[]);
});
