'use strict';
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const http=require('node:http'), https=require('node:https'), tls=require('node:tls');
const {randomBytes,createHash}=require('node:crypto'), {execFileSync}=require('node:child_process');
const {merge}=require('./merge');
const mcp=require('./mcp-tools');
const {createUpdater}=require('./updater');
const {createGitHubSync}=require('./gh-sync');
const home=process.env.INKDESK_HOME||path.join(process.env.LOCALAPPDATA||os.homedir(),'InkDesk');
const dir=path.join(home,'data'), data=path.join(dir,'library.json'), cfg=path.join(home,'devices.json');
const port=+(process.env.INKDESK_PORT||43761), lanPort=port+1;
const root='127.0.0.1:'+port, max=48*1024*1024;
fs.mkdirSync(dir,{recursive:true});
const rnd=()=>randomBytes(20).toString('hex');
const hash=x=>createHash('sha256').update(x).digest('hex');
const get=(file,def)=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):def;
function atomic(file,buf){
  const temp=file+'.tmp';
  fs.writeFileSync(temp,buf,{flush:true,mode:0o600});
  fs.renameSync(temp,file);
}
let settings=get(cfg,{on:false,token:''}), db=get(data,{version:1,stamp:rnd(),records:[]});
if(db.version!==1||!Array.isArray(db.records))throw Error('无法识别书库文件，请保留原文件检查备份');
function backup(){
  if(!fs.existsSync(data))return;
  const dest=path.join(dir,'backup-'+new Date().toISOString().slice(0,13).replace('T','-')+'.json');
  if(!fs.existsSync(dest)){
    fs.copyFileSync(data,dest,fs.constants.COPYFILE_EXCL);
    for(const file of fs.readdirSync(dir).filter(f=>/^backup-\d{4}-\d\d-\d\d-\d\d\.json$/.test(f)).sort().slice(0,-48))
      fs.unlinkSync(path.join(dir,file));
  }
}
function bad(message,status=400){const e=Error(message);e.status=status;throw e}
const key=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
const recordTypes=['book','chapter','idea','role','lore','event','world','volume','scene','foreshadow','relation','canvas'];
function validMeta(m){
  if(m===undefined)return true;
  if(!m||typeof m!=='object'||Array.isArray(m))return false;
  try{return JSON.stringify(m).length<=2000000}catch{return false}
}
function storeChanges(changes){
  if(!Array.isArray(changes)||changes.length>100000)bad('记录数量异常');
  for(const r of changes){
    if(!r||!key(r.id)||!key(r.rev)||!(r.base===''||key(r.base))||!(r.bookId===''||key(r.bookId))||
    !recordTypes.includes(r.type)||
    !['title','body','tag'].every(k=>typeof r[k]==='string')||
    !['created','updated','order'].every(k=>Number.isFinite(r[k]))||
    !['deleted','pinned','archived'].every(k=>typeof r[k]==='boolean')||
    !validMeta(r.meta))bad('记录格式不正确');
  }
  if(!changes.length)return [];
  const {records,conflicts}=merge(db.records,changes);
  if(records.length>100000)bad('书库记录总数超过 10 万，请先导出备份');
  const next={version:1,stamp:rnd(),records}, buf=JSON.stringify(next);
  if(Buffer.byteLength(buf)>max)bad('书库超过 48 MB，请先导出备份');
  backup();
  atomic(data,buf);
  db=next;
  if(typeof ghSync!=='undefined')ghSync.notifyLocalChange();
  return conflicts;
}
function applyCloudRecords(records){
  if(!Array.isArray(records)||records.length>100000)bad('书库记录总数超过 10 万，请先导出备份');
  const next={version:1,stamp:rnd(),records}, buf=JSON.stringify(next);
  if(Buffer.byteLength(buf)>max)bad('书库超过 48 MB，请先导出备份');
  backup();
  atomic(data,buf);
  db=next;
  return db;
}
const reply=(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value))};
async function body(req){
  const parts=[];let total=0;
  for await(const c of req){total+=c.length;if(total>max)bad('内容过大',413);parts.push(c)}
  try{return JSON.parse(Buffer.concat(parts).toString())}catch{bad('无法读取数据')}
}
let lan=null, pin='', pair=null, until=0, lastSync=0, lanError='';
const agent={name:'',lastSeen:0,tools:mcp.tools().length};
function identify(name){
  const short=typeof name==='string'?name.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,64):'';
  if(!short)bad('请填写 Agent 名称');
  agent.name=short;agent.lastSeen=Date.now();
  return {...agent};
}
const saveCfg=()=>atomic(cfg,JSON.stringify(settings));
const updater=createUpdater({
  currentVersion:mcp.version,
  home,
  getConfig:()=>settings.update||{},
  saveConfig:u=>{settings.update=u;saveCfg();},
});
const ghSync=createGitHubSync({
  currentVersion:mcp.version,
  getConfig:()=>settings.githubSync||{},
  saveConfig:g=>{settings.githubSync=g;saveCfg();},
  getRecords:()=>db.records,
  applyRecords:applyCloudRecords,
});
const isLocal=ip=>/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip||'').replace(/^::ffff:/,''))||
   (process.env.INKDESK_LOOPBACK_TEST==='1'&&ip==='127.0.0.1');
function state(){
  const addresses=Object.values(os.networkInterfaces()).flat().filter(a=>a.family==='IPv4'&&!a.internal&&isLocal(a.address)).map(a=>a.address);
  return {on:!!lan?.listening,addresses,paired:!!settings.token,until,code:pair&&until>Date.now()?pair.code:'',lastSync,error:lanError,stamp:db.stamp,mcp:{...agent},update:updater.summary(),githubSync:ghSync.summary()};
}
function handler(fn){return async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  try{await fn(req,res)}catch(e){if(!res.headersSent)reply(res,{error:e.status?e.message:'读写失败，请检查磁盘空间或文件权限'},e.status||500);else res.end()}
}}
async function remote(req,res){
  if(!isLocal(req.socket.remoteAddress)||req.method!=='POST')bad('仅限家庭网络',403);
  if(req.url==='/pair'){
    if(Date.now()>=until||pair)bad('请在电脑上点「配对手机」',409);
    await body(req);
    if(Date.now()>=until||pair)bad('请在电脑上点「配对手机」',409);
    const token=rnd();
    pair={token:hash(token),code:hash(pin+':'+token).slice(0,8).toUpperCase()};
    return reply(res,{token});
  }
  if(req.url!=='/sync'||!settings.token||settings.token!==hash(req.headers['x-ink-token']||''))bad('请先完成电脑确认',403);
  const value=await body(req);
  if(!settings.on||!settings.token||settings.token!==hash(req.headers['x-ink-token']||''))bad('配对已解除',403);
  if(value.probe===true)return reply(res,{approved:true});
  const conflicts=storeChanges(value.changes);
  lastSync=Date.now();
  reply(res,{stamp:db.stamp,conflicts,records:value.stamp===db.stamp?null:db.records});
}
async function enable(){
  if(lan)return;
  const certFile=path.join(home,'local.pfx');
  if(!fs.existsSync(certFile)){
    const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const result=execFileSync(exe,['-NonInteractive','-NoProfile','-Command',fs.readFileSync(path.join(__dirname,'certificate.ps1'),'utf8')],{windowsHide:true,timeout:15000});
    atomic(certFile,Buffer.from(result.toString(),'base64'));
  }
  const pfx=fs.readFileSync(certFile);
  pin=hash(tls.createSecureContext({pfx}).context.getCertificate());
  const s=https.createServer({pfx,minVersion:'TLSv1.2',handshakeTimeout:8000,requestTimeout:25000},handler(remote));
  lan=s;
  try {
    await new Promise((resolve,reject)=>{
      s.once('error',reject);
      s.listen(lanPort,process.env.INKDESK_LOOPBACK_TEST==='1'?'127.0.0.1':'0.0.0.0',resolve);
    });
    settings.on=true;saveCfg();lanError='';
  }catch(e){s.close();lan=null;throw e}
}
function disable(){
  settings.on=false;saveCfg();until=0;pair=null;lanError='';
  if(lan){lan.close();lan.closeAllConnections();lan=null}
}
async function controlLan(input){
  if(input.action==='off')disable();
  else if(input.action==='on'||input.action==='pair'){
    try{await enable()}catch{lanError='开启失败，请检查端口 '+lanPort+' 是否被占用，或系统是否支持证书生成。'}
    if(input.action==='pair'&&lan?.listening){until=Date.now()+180000;pair=null}
  }else if(input.action==='accept'&&pair&&input.code===pair.code&&Date.now()<until){
    settings.token=pair.token;lastSync=0;pair=null;until=0;saveCfg();
  }else if(input.action==='reject'){pair=null;until=0}
  else if(input.action==='forget'){settings.token='';lastSync=0;pair=null;until=0;saveCfg()}
  else bad('配对已过期或配对码不符，请重新核对');
  return state();
}
function mcpConfig(){
  const command=process.execPath, script=path.join(__dirname,'mcp.js');
  const quote=s=>"'"+s.replaceAll("'","''")+"'";
  return {config:{mcpServers:{inkdesk:{command,args:[script]}}},
    command:'codex mcp add inkdesk -- '+quote(command)+' '+quote(script)};
}
function toolContext(){
  const id=()=>randomBytes(12).toString('hex');
  return {home,records:db.records,state,identify,lan:controlLan,update:updater,githubSync:ghSync,id,
    create(type,fields){
      const now=Date.now();
      const row={title:'',body:'',tag:'',bookId:'',order:now,created:now,updated:now,
        pinned:false,archived:false,deleted:false,...fields,type,id:id(),rev:id(),base:''};
      if(row.meta===undefined||row.meta===null)delete row.meta;
      return row;
    },
    edit(row,patch){
      const next={...row,...patch,base:row.rev,rev:id(),updated:Date.now()};
      if(Object.hasOwn(patch,'meta')&&(patch.meta===null||patch.meta===undefined))delete next.meta;
      return next;
    },
    // All content handlers are synchronous. No second process writes library.json.
    commit(changes){
      const revisions=new Map(db.records.map(r=>[r.id,r.rev]));
      for(const r of changes){
        if((revisions.get(r.id)||'')!==r.base)bad('内容已变更，请重新读取',409);
        revisions.set(r.id,r.rev);
      }
      storeChanges(changes);
    }
  };
}
const files={'/':'index.html','/app.js':'app.js','/studio.js':'studio.js','/app.css':'app.css','/icons.js':'icons.js','/icon.png':'icon.png'};
const types={html:'text/html; charset=utf-8',css:'text/css',js:'text/javascript; charset=utf-8',png:'image/png'};
const server=http.createServer(handler(async(req,res)=>{
  if(req.headers.host!==root||(req.headers.origin&&req.headers.origin!=='http://'+root))bad('禁止外部访问',403);
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'");
  const url=req.url;
  if(req.method==='GET'&&url==='/api/ping')return reply(res,{service:'inkdesk-v1'});
  if(req.method==='GET'&&Object.hasOwn(files,url)){
    const name=files[url];const buf=fs.readFileSync(path.join(__dirname,'web',name));
    res.writeHead(200,{'Content-Type':types[name.split('.').pop()]});return res.end(buf);
  }
  if(req.method==='POST'&&url==='/api/shutdown'&&process.env.INKDESK_SHUTDOWN&&req.headers['x-shutdown-token']===process.env.INKDESK_SHUTDOWN){
    reply(res,{ok:true});server.close();setTimeout(()=>process.exit(0),250);return;
  }
  if(req.method!=='POST'||req.headers['x-inkdesk-client']!=='1')bad('仅限本机应用',403);
  const input=await body(req);
  switch(url){
    case '/api/mcp/config':return reply(res,mcpConfig());
    case '/api/mcp/call':{
      if(!input||typeof input.name!=='string')bad('请指定工具名称');
      if(req.headers.origin&&!['snapshots_list','snapshot_create','snapshot_restore'].includes(input.name))
        bad('请通过本机 stdio 使用 Agent 工具',403);
      if(!req.headers.origin&&input.client)identify(input.client);
      try{
        const result=await mcp.call(input.name,input.arguments===undefined?{}:input.arguments,toolContext());
        return reply(res,result);
      }catch(e){
        if(e.code)throw e;
        bad(e.message||'工具调用失败',e.status||400);
      }
    }
    case '/api/state':return reply(res,state());
    case '/api/load':return reply(res,{...db,state:state()});
    case '/api/save':{
      const conflicts=storeChanges(input.changes);
      return reply(res,{...db,conflicts,state:state()});
    }
    case '/api/lan':return reply(res,await controlLan(input));
    case '/api/update/check':return reply(res,await updater.check(input?.force===true));
    case '/api/update/config':try{return reply(res,updater.setConfig(input||{}))}catch(e){bad(e.message||'更新配置无效',400)}
    case '/api/update/download':try{return reply(res,await updater.download(input||{}))}catch(e){bad(e.message||'下载更新失败',400)}
    case '/api/ghsync/config':try{return reply(res,ghSync.setConfig(input||{}))}catch(e){bad(e.message||'GitHub 同步配置无效',400)}
    case '/api/ghsync/test':try{return reply(res,await ghSync.test())}catch(e){bad(e.message||'GitHub 私有仓库检测失败',400)}
    case '/api/ghsync/sync':try{
      const result=await ghSync.sync(input||{});
      return reply(res,{...result,db:{version:db.version,stamp:db.stamp,records:db.records},state:state()});
    }catch(e){bad(e.message||'GitHub 同步失败',400)}
    case '/api/ghsync/history':try{return reply(res,await ghSync.history(input?.limit))}catch(e){bad(e.message||'读取同步提交历史失败',400)}
    default:bad('找不到页面',404);
  }
}));
server.listen(port,'127.0.0.1',()=>{
  if(settings.on)enable().catch(()=>{lanError='同步服务启动失败，请尝试重新开启。'});
  updater.scheduleStartup();
  ghSync.scheduleStartup();
});
