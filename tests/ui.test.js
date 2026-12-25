'use strict';

// 运行 node --test tests/ui.test.js。需安装 playwright 和 Chrome。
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
const { chromium } = require(require.resolve('playwright', { paths: [
  __dirname, path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node'),
] }));

async function fixture(t) {
  const socket = net.createServer();
  await once(socket.listen(0, '127.0.0.1'), 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const temp = path.resolve(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'inkdesk-ui-'));
  const token = randomBytes(24).toString('hex');
  const server = spawn(process.execPath, [path.resolve(__dirname, '..', 'server.js')], {
    cwd: home, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, INKDESK_HOME: home, INKDESK_PORT: String(port),
      INKDESK_SHUTDOWN: token, INKDESK_LOOPBACK_TEST: '1' },
  });
  const closed = once(server, 'close');
  let browser, errors = '';
  server.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      if (ready && server.exitCode === null) {
        try {
          await fetch(origin + '/api/shutdown', { method: 'POST', redirect: 'error',
            headers: { 'x-shutdown-token': token }, signal: AbortSignal.timeout(1200) });
          await Promise.race([closed, delay(1500, null, { ref: false })]);
        } catch { /* 清理时仅可终止本次测试启动的进程。 */ }
      }
      if (server.exitCode === null) server.kill();
      await closed;
      if (path.dirname(home) === temp && /^inkdesk-ui-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
  let ready = false;
  for (let i = 0; i < 80 && server.exitCode === null; i++) {
    try {
      const ping = await fetch(origin + '/api/ping', { redirect: 'error', signal: AbortSignal.timeout(1000) });
      assert.equal((await ping.json()).service, 'inkdesk-v1');
      ready = true;
      break;
    } catch (e) {
      if (e.cause?.code !== 'ECONNREFUSED') throw e;
      await delay(60);
    }
  }
  assert.ok(ready, '本地测试服务未就绪 ' + errors);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  async function open(subtest, phone = false) {
    const context = await browser.newContext({
      viewport: phone ? { width: 360, height: 780 } : { width: 1440, height: 900 },
      locale: 'zh-CN', isMobile: phone, hasTouch: phone, serviceWorkers: 'block',
    });
    const problems = [];
    subtest.after(async () => {
      await context.close();
      assert.deepEqual(problems, [], '脚本、资源或网络请求异常');
    });
    context.setDefaultTimeout(6500);
    const assets = new Map([['/', 'index.html'], ['/icon.png', 'icon.png'], ['/app.css', 'app.css'],
      ['/app.js', 'app.js'], ['/studio.js', 'studio.js'], ['/icons.js', 'icons.js']]);
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && !phone) return route.continue();
      // APK 从打包资源加载，不应因离线丢失图标、脚本或样式。
      if (url.origin === origin && phone && assets.has(url.pathname)) {
        return route.fulfill({ path: path.resolve(__dirname, '../web', assets.get(url.pathname)) });
      }
      problems.push('未授权请求 ' + url.href);
      return route.abort();
    });
    if (phone) {
      await context.addInitScript(mockInk);
      await context.setOffline(true);
    }
    const page = await context.newPage();
    page.on('pageerror', err => problems.push(err.message));
    page.on('requestfailed', req => {
      if (!req.failure()?.errorText.includes('ERR_ABORTED')) problems.push(req.url() + ' ' + req.failure()?.errorText);
    });
    page.on('response', resp => {
      if (resp.status() >= 400) problems.push(resp.status() + ' ' + resp.url());
    });
    await page.goto(origin);
    await page.locator('#quick, #app main h2').first().waitFor();
    if (!await page.locator('#quick').isVisible()) {
      assert.fail([await page.locator('body').innerText(), ...problems].join('\n'));
    }
    return page;
  }
  const rows = () => JSON.parse(fs.readFileSync(path.join(home, 'data', 'library.json'), 'utf8')).records;
  return { open, rows, home };
}

// 只模拟 WebView 桥的本地存储契约，页面和事件处理仍使用正式 app.js。
function mockInk() {
  window.InkDeskBridge = {
    load: () => localStorage.mockLibrary || JSON.stringify({ version: 1, stamp: '', records: [] }),
    state: () => JSON.stringify({ paired: false, wifi: false }),
    save(raw) {
      const db = JSON.parse(this.load());
      const records = new Map(db.records.map(row => [row.id, row]));
      for (const { prev, ...row } of JSON.parse(raw)) {
        const old = records.get(row.id);
        if (old && old.rev === prev) row.base = old.base;
        records.set(row.id, row);
      }
      localStorage.mockLibrary = JSON.stringify({ ...db, records: [...records.values()] });
      return true;
    },
    sync() { localStorage.unexpectedSync = '1'; },
    exportFile(name, body) { window.downloaded = { name, body }; },
  };
}

const button = (root, a, id) => root.locator('[data-a="' + a + '"]' + (id ? '[data-id="' + id + '"]' : ''));
const modal = page => page.locator('#modal');
const entries = page => page.locator('#list .entry');
const saved = page => page.waitForFunction(() => localStorage.getItem('recover') === null);
const fits = async page => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, '页面存在横向溢出 ' + overflow + 'px');
};
async function capture(page, body) {
  await page.locator('#quick').fill(body);
  await button(page, 'tag', '伏笔').click();
  await button(page, 'capture').click();
  await entries(page).filter({ hasText: body }).waitFor();
  assert.equal(await page.locator('#quick').inputValue(), '');
}
async function createBook(page, name) {
  await page.locator('#name').fill(name);
  await button(modal(page), 'savebook').click();
}
async function download(page, action, pathToFile) {
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, action).click()]);
  await file.saveAs(pathToFile);
  return { name: file.suggestedFilename(), content: fs.readFileSync(pathToFile, 'utf8') };
}
async function upload(page, file) {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button(page, 'import').click()]);
  await picker.setFiles(file);
}

test('拾墨浏览器交互', { timeout: 90000 }, async t => {
  const { open, rows, home } = await fixture(t);
  await t.test('桌面端保存和刷新、复制灵感建书、编辑章节、回收恢复、TXT 和备份往返', async subtest => {
    const page = await open(subtest);
    const nav = id => button(page.locator('.side'), 'nav', id).click();
    const idea = '末班车停在一座没有名字的车站。';
    const book = '雾中站台', chapter = '第一章 夜车', volume = '卷一';
    const body = idea + '\n\n车窗写着 <下一站> & “故乡”。';
    await fits(page);
    await capture(page, idea);
    await saved(page);
    assert.equal(rows().length, 1);
    await page.reload();
    await entries(page).filter({ hasText: idea }).waitFor();
    assert.equal(await entries(page).locator('.tag').innerText(), '伏笔');
    await button(entries(page), 'actions').click();
    await modal(page).getByRole('button', { name: '复制为章节' }).click();
    await createBook(page, book);
    assert.equal(await page.locator('#body').inputValue(), idea);
    assert.equal(await page.locator('#owner option:checked').innerText(), book);
    await page.locator('#title').fill(chapter);
    await page.locator('#detail').fill(volume);
    const [response] = await Promise.all([
      page.waitForResponse(resp => resp.url().endsWith('/api/save') &&
        resp.request().postDataJSON().changes.some(row => row.body === body)),
      page.locator('#body').fill(body),
    ]);
    assert.deepEqual((await response.json()).conflicts, []);
    await page.locator('#hint', { hasText: '已保存到本机' }).waitFor();
    await saved(page);
    assert.equal(rows().find(row => row.type === 'chapter').body, body);
    await button(page, 'done').click();
    await page.reload();
    await nav('chapter');
    await entries(page).filter({ hasText: chapter }).waitFor();
    await button(entries(page), 'edit').click();
    assert.equal(await page.locator('#body').inputValue(), body);
    await button(page, 'back').click();
    await button(entries(page), 'actions').click();
    await button(modal(page), 'delete').click();
    await button(modal(page), 'trash').click();
    await saved(page);
    assert.equal(await entries(page).count(), 0);
    assert.equal(rows().find(row => row.type === 'chapter').deleted, true);
    await nav('trash');
    await button(entries(page), 'restore').click();
    await saved(page);
    assert.equal(rows().find(row => row.type === 'chapter').deleted, false);
    await nav('chapter');
    await entries(page).filter({ hasText: chapter }).waitFor();
    await nav('sync');
    await button(page, 'compile').click();
    const txt = await download(page, 'compileOK', path.join(home, '作品.txt'));
    assert.equal(txt.name, book + '.txt');
    assert.equal(txt.content, [book, volume, chapter, body].join('\n\n'));
    const file = path.join(home, '备份.json');
    const backup = await download(page, 'backup', file);
    const original = JSON.parse(backup.content);
    assert.equal(original.version, 1);
    assert.deepEqual(original.records, rows());
    assert.equal(original.records.length, 3);
    await upload(page, file);
    await button(modal(page), 'importOK').click();
    await saved(page);
    const restored = rows();
    assert.equal(restored.length, 6);
    const copies = restored.filter(row => !original.records.some(old => old.id === row.id));
    assert.equal(copies.length, 3);
    const copyBook = copies.find(row => row.type === 'book');
    assert.equal(copies.find(row => row.type === 'chapter').bookId, copyBook.id);
    assert.equal(copies.find(row => row.type === 'idea').body, idea);
    assert.deepEqual(restored.filter(row => !copies.includes(row)), original.records);
    await nav('sync');
    await upload(page, { name: '返程.md', mimeType: 'text/markdown', buffer: Buffer.from('清晨下起了雨。') });
    assert.equal(await page.locator('#title').inputValue(), '返程');
    assert.equal(await page.locator('#body').inputValue(), '清晨下起了雨。');
    await button(page, 'done').click();
    await saved(page);
    assert.equal(rows().length, 7);
  });

  await t.test('前一版响应迟到时，编辑中的新版本不应被误报为已保存', async subtest => {
    const page = await open(subtest);
    const first = '电车通过桥洞。', latest = first + '桥下有人挥手。';
    await capture(page, first);
    await saved(page);
    await button(entries(page).filter({ hasText: first }), 'edit').click();
    const id = rows().find(row => row.body === first).id;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/save', async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.locator('#title').fill('列车');
      await Promise.all([
        page.waitForRequest('**/api/save'),
        page.locator('#title').press('Control+s'),
      ]);
      await page.locator('#body').fill(latest);
    } finally { release(); }
    await saved(page);
    if (rows().find(row => row.id === id).body !== latest) {
      assert.notEqual(await page.locator('#hint').innerText(), '已保存到本机');
    }
    await page.locator('#body').press('Control+s');
    await saved(page);
    assert.equal(rows().find(row => row.id === id).body, latest);
    assert.equal(await page.locator('#hint').innerText(), '已保存到本机');
  });

  await t.test('手机端断网记录、书架切换、写作、接收分享、冷启动回读', async subtest => {
    const page = await open(subtest, true);
    const nav = id => button(page.locator('.tabs'), 'nav', id).click();
    const localRows = () => page.evaluate(() => JSON.parse(InkDeskBridge.load()).records);
    const book = '纸上的船', idea = '海面传来钟声。';
    const chapter = '潮汐', body = '海水退去，露出一个旧信箱。';
    const shared = '陌生来信：“退潮后见。”';
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await fits(page);
    await capture(page, idea);
    assert.equal((await localRows())[0].body, idea);
    await page.locator('.mobileBook').click();
    await button(modal(page), 'newbook').click();
    await createBook(page, book);
    await button(page.locator('header'), 'new', 'chapter').click();
    await fits(page);
    await page.locator('#title').fill(chapter);
    await page.locator('#body').fill(body);
    await page.evaluate(() => window.pauseInk());
    const phone = await localRows();
    assert.equal(phone.find(row => row.type === 'chapter').body, body);
    assert.equal(phone.find(row => row.type === 'chapter').bookId, phone.find(row => row.type === 'book').id);
    await button(page, 'exportOne').click();
    assert.deepEqual(await page.evaluate(() => window.downloaded), { name: chapter + '.txt', body: chapter + '\n\n' + body });
    await button(page, 'done').click();
    await nav('idea');
    assert.equal(await entries(page).count(), 0);
    await page.locator('#quick').fill('未发出的草稿');
    await page.evaluate(text => window.sharedText(text), shared);
    const draft = '未发出的草稿\n' + shared;
    assert.equal(await page.locator('#quick').inputValue(), draft);
    await button(page, 'capture').click();
    assert.equal((await localRows()).find(row => row.body === draft).bookId, phone.find(row => row.type === 'book').id);
    await page.locator('.mobileBook').click();
    await modal(page).getByRole('button', { name: '全部作品' }).click();
    assert.equal(await entries(page).count(), 2);
    await page.locator('.mobileBook').click();
    await modal(page).getByRole('button', { name: book }).click();
    assert.equal(await entries(page).count(), 1);
    assert.equal(await page.evaluate(() => localStorage.unexpectedSync), undefined);
    await page.reload();
    await entries(page).filter({ hasText: shared }).waitFor();
    assert.equal(await page.locator('.mobileBook').innerText().then(s => s.trim()), book);
    await nav('chapter');
    await button(entries(page), 'edit').click();
    assert.equal(await page.locator('#body').inputValue(), body);
    assert.equal(await page.evaluate(() => window.backInk()), true);
    await nav('sync');
    await fits(page);
    assert.equal(await page.evaluate(() => localStorage.unexpectedSync), undefined);
  });
  await t.test('安卓快速入口与存储空间不足时保留草稿', async subtest => {
    const page=await open(subtest,true);
    const phrase='这句话在磁盘写入失败后依然需要保留。';
    await page.evaluate(()=>{window.quickInk();window.InkDeskBridge.save=()=>false});
    await page.locator('#quick').fill(phrase);
    await button(page,'capture').click();
    assert.equal(await page.locator('#quick').inputValue(),phrase);
    assert.equal(await entries(page).count(),0);
    await page.reload();
    assert.equal(await page.locator('#quick').inputValue(),phrase);
    await button(page,'capture').click();
    assert.equal(await entries(page).count(),1);
    assert.equal(await page.evaluate(()=>JSON.parse(InkDeskBridge.load()).records[0].body),phrase);
  });
});
