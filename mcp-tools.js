'use strict';

// The same registry powers offline discovery in mcp.js and validation on the live desktop.
const version='1.5.0';
const registry=new Map();
const validate=(value,schema,field)=>{
  const {type}=schema;
  const fail=detail=>{throw Error(field+' '+detail)};
  if(type==='object'){
    if(!value||typeof value!=='object'||Array.isArray(value))fail('必须是对象');
    for(const k of schema.required||[])if(!Object.hasOwn(value,k))fail('缺少参数 '+k);
    for(const k of Object.keys(value)){
      if(!Object.hasOwn(schema.properties,k))fail('不接受参数 '+k.slice(0,80));
      validate(value[k],schema.properties[k],k);
    }
  }else if(type==='array'){
    if(!Array.isArray(value)||value.length<schema.minItems||value.length>schema.maxItems)fail('列表长度不正确');
    value.forEach((v,i)=>validate(v,schema.items,field+'['+i+']'));
  }else if(type==='integer'||type==='number'){
    if(!Number.isFinite(value)||(type==='integer'&&!Number.isSafeInteger(value))||
      value<schema.minimum||value>schema.maximum)fail('数值类型或范围不正确');
  }else if(type==='string'){
    if(typeof value!=='string'||!value.isWellFormed())fail('必须是有效字符串');
    if(value.length>schema.maxLength||value.length<schema.minLength)fail('文字长度不符合要求');
  }else if(typeof value!==type)fail('类型错误，应为 '+type);
  if(schema.enum&&!schema.enum.includes(value))fail('只能是 '+schema.enum.join(', '));
};
function add(name,description,properties,required,handler,mode){
  if(registry.has(name))throw Error('Duplicate tool '+name);
  const inputSchema={type:'object',properties,required,additionalProperties:false};
  const annotations={readOnlyHint:mode==='read',destructiveHint:mode==='destructive'||name==='content_write'||
    name==='content_replace'||name==='compare_apply'||name.endsWith('_update')||name.endsWith('_delete'),openWorldHint:false,idempotentHint:mode==='read'};
  registry.set(name,{spec:{name,description,inputSchema,annotations},handler,mode});
}
require('./mcp-records')(add);
require('./mcp-studio')(add);
require('./mcp-files')(add);

function status(ctx){
  const {on,addresses,paired,lastSync,until,error}=ctx.state();
  return {on,addresses,paired,lastSync,waiting:until>Date.now(),error};
}
async function lan(ctx,action,code){
  await ctx.lan({action,code});
  const s=status(ctx);
  if(s.error)throw Error(s.error);
  return s;
}
add('inkdesk_status','查看拾墨版本、工具数、书库版本标识与记录总数。',{},[],(_,c)=>({
  version,tools:registry.size,stamp:c.state().stamp,records:c.records.length,agent:c.state().mcp.name
}),'read');
add('agent_introduce','在本机同步页显示当前 Agent 的名称。不会调用任何模型。',
  {name:{type:'string',minLength:1,maxLength:64}},['name'],({name},c)=>c.identify(name),'write');
add('sync_status','查看局域网监听、配对、电脑地址和最近同步时间。仅手机可主动发起书库同步。',{},[],(_,c)=>status(c),'read');
add('sync_set_enabled','开启或关闭电脑局域网同步服务，保留已配对设备。仅在用户要求时修改。',
  {enabled:{type:'boolean'}},['enabled'],({enabled},c)=>lan(c,enabled?'on':'off'),'write');
add('pairing_start','打开三分钟配对窗口并返回电脑地址。需要用户在自己的手机上申请并核对配对码。',{},[],
  (_,c)=>lan(c,'pair'),'write');
add('pairing_cancel','取消本次手机配对申请，保留之前已配对的设备。',{},[],(_,c)=>lan(c,'reject'),'write');
add('pairing_confirm','确认用户手机显示的 8 位配对码。允许该设备同步全部书库，替换原配对。须由用户核对并明确授权。',
  {code:{type:'string',minLength:8,maxLength:8}},['code'],({code},c)=>lan(c,'accept',code.toUpperCase()),'destructive');
add('sync_unpair','解除电脑与当前手机的配对。两端本机书库不删除。',{},[],(_,c)=>lan(c,'forget'),'destructive');
add('update_check','读取 GitHub 仓库最新 Release（默认 Jius99/InkDesk），对比当前版本并返回更新日志、安装包链接与 SHA-256。',
  {force:{type:'boolean',description:'是否忽略 6 小时缓存强制刷新'}},[],
  ({force},c)=>c.update.check(force===true),'read');
add('update_config_get','查看当前 GitHub 自动检查更新设置、仓库地址与上次检查结果。',{},[],
  (_,c)=>c.update.summary(),'read');
add('update_config_set','修改自动读取 GitHub 更新开关、仓库地址（owner/repo）或忽略指定版本标签。',
  {autoCheck:{type:'boolean',description:'启动时自动检查更新'},
   repo:{type:'string',minLength:3,maxLength:201,description:'GitHub 仓库，如 Jius99/InkDesk'},
   ignoredTag:{type:'string',maxLength:64,description:'忽略提示的版本标签，传空串取消忽略'}},[],
  (args,c)=>c.update.setConfig(args),'write');
add('update_download','下载最新 GitHub Release 的安装包到本机 updates 目录，并自动校验 SHA-256 哈希。',
  {target:{type:'string',enum:['windows','android'],description:'下载目标平台包，默认 windows'},
   assetName:{type:'string',minLength:1,maxLength:180,description:'可选，精确指定 Release 附件文件名'}},[],
  (args,c)=>c.update.download(args),'write');
add('github_sync_status','查看 GitHub 私有仓库云同步配置与状态（仅返回脱敏 Token 摘要，不暴露明文 Token）。',{},[],
  (_,c)=>c.githubSync.summary(),'read');
add('github_sync_config','配置 GitHub 私有仓库云同步（仓库 owner/repo、分支、同步路径、Personal Access Token 及自动同步开关）。Token 仅存本机，不返回明文。',
  {repo:{type:'string',maxLength:201,description:'GitHub 私有仓库，如 owner/my-private-notes'},
   branch:{type:'string',minLength:1,maxLength:100,description:'分支名，默认 main'},
   filePath:{type:'string',minLength:1,maxLength:200,description:'远端同步文件路径，默认 inkdesk/library.json'},
   token:{type:'string',minLength:10,maxLength:300,description:'GitHub Personal Access Token（需具备该私有仓库 Contents 读写权限）'},
   clearToken:{type:'boolean',description:'为 true 时清除已保存的 Token 并停用云同步'},
   enabled:{type:'boolean',description:'是否启用 GitHub 私有仓库云同步'},
   autoSync:{type:'boolean',description:'是否在启动与改动后自动节流同步'}},[],
  (args,c)=>c.githubSync.setConfig(args),'write');
add('github_sync_test','检测 GitHub 私有仓库连接、Token 权限与私有属性（强制校验 private=true 防止误推公开仓库），并查询远端同步文件状态。',{},[],
  (_,c)=>c.githubSync.test(),'read');
add('github_sync_run','执行 GitHub 私有仓库数据同步（支持双向三方合并 sync、仅拉取 pull、推送 push，支持 dryRun 预览）。并发编辑同一条记录时自动保留冲突副本不丢稿。',
  {mode:{type:'string',enum:['sync','pull','push'],description:'同步方向：sync（默认双向三方合并）/ pull / push'},
   dryRun:{type:'boolean',description:'为 true 时仅预览将拉取、推送与冲突的条目数，不写入本机或远端'},
   message:{type:'string',maxLength:120,description:'可选，自定义 GitHub 提交说明'}},[],
  (args,c)=>c.githubSync.sync(args),'write');
add('github_sync_history','查看 GitHub 私有仓库同步文件的近期提交记录（默认 10 条，最多 30 条）。',
  {limit:{type:'integer',minimum:1,maximum:30,description:'返回提交条数，默认 10'}},[],
  ({limit},c)=>c.githubSync.history(limit),'read');

function tools(readOnly=false){
  return [...registry.values()].filter(t=>!readOnly||t.mode==='read').map(t=>t.spec);
}
function check(name,args,readOnly=false){
  const t=registry.get(name);
  if(!t)throw Error('没有这个拾墨工具');
  if(readOnly&&t.mode!=='read')throw Error('当前连接为只读，写入已禁用');
  validate(args,t.spec.inputSchema,'arguments');
  return t;
}
function call(name,args,ctx){
  const {handler}=check(name,args);
  return handler(args,ctx);
}
module.exports={version,tools,check,call};
