const fs=require('fs'),os=require('os'),path=require('path'),{spawn}=require('child_process');
const {chromium}=require(process.env.PLAYWRIGHT_DIR||'playwright');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'inkdesk-preview-'));
const out=path.join(__dirname,'..','preview');
fs.mkdirSync(out,{recursive:true});
const host='http://127.0.0.1:49173/';
const svc=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{windowsHide:true,env:{...process.env,INKDESK_PORT:'49173',INKDESK_HOME:tmp,INKDESK_LOOPBACK_TEST:'1'},stdio:'inherit'});
function rec(type,id,title,body,tag,other={}){const t=Date.now()-id*895200;return {id:'t'+id,type,bookId:type==='book'?'':'t1',title,body,tag,deleted:false,archived:false,pinned:false,created:t,updated:t,order:id,rev:'r'+id,base:'',...other}}
async function run(){
 const br=await chromium.launch({channel:'chrome',headless:true});
 try{
 const p=await br.newPage({viewport:{width:1360,height:850}});p.setDefaultTimeout(5000);
 p.on('pageerror',e=>console.log(e));p.on('console',m=>{if(m.type()==='error')console.log(m.text())});
 await p.goto(host);await p.waitForSelector('#app > *'); console.log((await p.locator('body').innerText()).slice(0,200));await p.waitForSelector('#quick',{timeout:1200});
 await p.screenshot({path:path.join(out,'empty.png')});
 const demo=[rec('book',1,'山间来信','',''),rec('chapter',2,'第一章　雨夜来客','屋檐的雨水挂成了一幅帘子。门外站着一个人，手里捏着一个发黄的信封。\n\n“打烊了。”\n\n门外的人没动。','第一卷'),
 rec('idea',3,'','老邮局的钟慢了五分钟，赶车的人都知道，只有刚回来的人不知道。','剧情',{pinned:true}),
 rec('idea',5,'','“这封信是谁寄来的？”\n“寄信人写的是你。”','对白'),
 rec('idea',7,'','信封上的邮戳，盖的是明年的日期。','伏笔')];
 let res=await fetch(host+'api/save',{method:'POST',headers:{'x-inkdesk-client':'1'},body:JSON.stringify({changes:demo})});if(!res.ok)throw Error(await res.text());
 await p.evaluate(()=>localStorage.book='t1');await p.reload();await p.waitForSelector('.snippet');
 await p.screenshot({path:path.join(out,'desktop.png')});
 const connect=await fetch(host+'api/mcp/call',{method:'POST',headers:{'x-inkdesk-client':'1'},body:JSON.stringify({client:'Codex',name:'inkdesk_status',arguments:{}})});
 if(!connect.ok)throw Error(await connect.text());
 await p.locator('.side [data-id=sync]').click();
 await p.locator('#agentInfo strong').filter({hasText:'Codex'}).waitFor();
 await p.click('[data-a=newSnapshot]');
 await p.fill('#snapshotName','第一卷 · 初稿');
 await p.click('[data-a=saveSnapshot]');
 await p.locator('#snapshotRows b').filter({hasText:'第一卷 · 初稿'}).waitFor();
 await p.screenshot({path:path.join(out,'mcp.png'),fullPage:true});
 await p.locator('.side [data-id=idea]').click();
 for(const width of [360,390,430,768,1024,1180]){
 await p.setViewportSize({width,height:820});await p.screenshot({path:path.join(out,'w'+width+'.png')});
 console.log('width,overflow',width,await p.evaluate(()=>[document.body.scrollWidth,document.body.clientWidth]));
 }
 await p.setViewportSize({width:390,height:820});
 await p.locator('.tabs [data-id=chapter]').click();await p.locator('.snippet').click();
 await p.screenshot({path:path.join(out,'editor.png')});
 await p.click('[data-a=back]');await p.locator('.tabs [data-id=sync]').click();
 await p.screenshot({path:path.join(out,'sync.png')});
 }finally{await br.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{
 svc.kill();
 if(path.dirname(tmp)===path.resolve(os.tmpdir())&&/^inkdesk-preview-[a-zA-Z0-9]{6}$/.test(path.basename(tmp)))
   fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
});

