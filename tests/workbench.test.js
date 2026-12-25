'use strict';
// 运行 node --test tests/workbench.test.js。使用 Chrome、Playwright 和隔离的模拟书库。
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
  path.join(os.homedir(),'.cache','codex-runtimes','codex-primary-runtime','dependencies','node')]}));

function row(type,id,title,more={}){
  return {id,type,bookId:type==='book'?'':'b',title,body:'',tag:'',created:1,updated:1,order:0,
    rev:id,base:id,pinned:false,deleted:false,archived:false,...more};
}
const records=[
  row('book','a','甲书'),row('book','b','河畔'),row('book','c','河畔旧版',{deleted:true}),
  row('chapter','text','长夜',{body:'夜色。'.repeat(300)+'<第一站> & 橘灯照在水面。'}),
  row('role','role','橘灯掌柜'),row('lore','lore','夜市',{tag:'橘灯'}),
  row('event','event','橘灯节'),row('idea','idea','橘灯的起源',{archived:true,bookId:''}),
  row('role','trash','橘灯废案',{deleted:true}),row('chapter','hidden','橘灯旧章',{bookId:'c'}),
];
const action=(page,name)=>page.locator('[data-a="'+name+'"]');
async function setup(t,phone){
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const context=await browser.newContext({viewport:{width:phone?360:1360,height:780},isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
  const errors=[], calls=[], snapshots=[];
  const state={on:false,stamp:'r1',mcp:{name:'测试 <Agent>',lastSeen:Date.now(),tools:31}};
  const config={mcpServers:{inkdesk:{command:'node',args:['拾墨.js']}}};
  const command='codex mcp add inkdesk -- node "拾墨.js"';
  t.after(async()=>{await browser.close();assert.deepEqual(errors,[])});
  const origin='http://127.0.0.1:48790';
  const assets=['index.html','app.css','app.js','studio.js','icons.js','icon.png'];
  await context.route('**/*',route=>{
    const request=route.request(), url=new URL(request.url());
    const file=url.pathname.slice(1)||'index.html';
    if(url.origin===origin){
      if(assets.includes(file))return route.fulfill({path:path.resolve(__dirname,'../web',file)});
      if(!phone){
        if(file==='api/state')return route.fulfill({json:state});
        if(file==='api/load')return route.fulfill({json:{records,state,stamp:state.stamp}});
        if(file==='api/mcp/config')return route.fulfill({json:{config,command}});
        if(file==='api/mcp/call'){
          const {name,arguments:args}=request.postDataJSON();
          calls.push({name,args});
          if(name==='snapshots_list')return route.fulfill({json:{total:snapshots.length,
            snapshots:snapshots.slice(args.offset,args.offset+args.limit)}});
          if(name==='snapshot_create'){
            const shot={snapshotId:'id'+snapshots.length,label:args.label,createdAt:Date.now(),count:records.length};
            snapshots.unshift(shot);return route.fulfill({json:shot});
          }
          if(name==='snapshot_restore')return route.fulfill({json:{count:records.length}});
        }
      }
    }
    errors.push(request.url());return route.abort();
  });
  await context.addInitScript(({phone,records})=>{
    localStorage.book='a';
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}});
    if(phone)window.InkDeskBridge={
      load:()=>JSON.stringify({records,stamp:'m1'}),state:()=>JSON.stringify({paired:false,wifi:false})};
  },{phone,records});
  if(phone)await context.setOffline(true);
  const page=await context.newPage();
  page.setDefaultTimeout(5000);page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);await page.locator('#quick').waitFor();
  return {page,state,calls,config,command,snapshots};
}
async function search(page){
  await page.locator('#q').fill('橘灯');
  await action(page,'searchAll').click();
  assert.equal(await page.locator('#libraryQuery').inputValue(),'橘灯');
  assert.equal(await action(page,'jump').count(),5);
  assert.equal(await page.locator('.hit mark').count(),5);
  assert.equal(await page.locator('.hit .hitBook').first().innerText(),'河畔');
  const chapter=page.locator('.hit[data-id=text]');
  assert.match(await chapter.innerText(),/<第一站> & 橘灯照在水面/);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await chapter.click();
  assert.equal(await page.locator('#owner').inputValue(),'b');
  assert.equal(await page.locator('#body').evaluate(e=>e.value.slice(e.selectionStart,e.selectionEnd)),'橘灯');
  assert.ok(await page.locator('#body').evaluate(e=>e.scrollTop+e.clientHeight>=e.scrollHeight-2));
  await action(page,'done').click();
  await action(page,'searchAll').click();await page.locator('#libraryQuery').fill('甲书');
  await action(page,'jump').click();
  assert.equal(await page.evaluate(()=>localStorage.book),'a');
}
test('桌面全库搜索、Agent 信息、复制命令、命名快照及恢复确认',async t=>{
  const {page,state,calls,config,command,snapshots}=await setup(t,false);
  await search(page);
  await page.locator('.side [data-id=sync]').click();
  assert.match(await page.locator('#agentInfo').innerText(),/测试 <Agent>/);
  assert.match(await page.locator('#agentInfo').innerText(),/31 个工具/);
  const copy=kind=>page.locator('[data-a=copyMcp][data-id='+kind+']').click();
  await copy('config');await page.waitForFunction(()=>window.copied);
  assert.deepEqual(JSON.parse(await page.evaluate(()=>window.copied)),config);
  await copy('command');await page.waitForFunction(text=>window.copied===text,command);
  await action(page,'newSnapshot').click();
  const label='第二卷 <定稿前>';
  await page.locator('#snapshotName').fill(label);
  state.mcp.name='新连接';state.stamp='r2';
  await page.locator('#agentInfo',{hasText:'新连接'}).waitFor();
  assert.equal(await page.locator('#snapshotName').inputValue(),label);
  assert.ok(await page.locator('#snapshotName').evaluate(e=>e===document.activeElement));
  await action(page,'saveSnapshot').click();
  await page.locator('#snapshotRows',{hasText:label}).waitFor();
  await action(page,'restoreSnapshot').click();
  await page.getByRole('button',{name:'取消'}).click();
  assert.equal(calls.filter(c=>c.name==='snapshot_restore').length,0);
  await action(page,'restoreSnapshot').click();
  await action(page,'saveSnapshot').click();
  await page.locator('#toast',{hasText:'已恢复为副本'}).waitFor();
  assert.deepEqual(calls.filter(c=>c.name==='snapshot_restore').map(c=>c.args),[{snapshotId:snapshots[0].snapshotId}]);
});
test('手机断网全库检索，排除回收站，无 MCP 请求或本机快照入口',async t=>{
  const {page}=await setup(t,true);
  await search(page);
  await page.locator('.tabs [data-id=sync]').click();
  assert.equal(await page.locator('#agentInfo,#snapshotRows').count(),0);
  assert.equal(await page.evaluate(()=>navigator.onLine),false);
});
