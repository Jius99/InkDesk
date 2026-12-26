'use strict';
const $=s=>document.querySelector(s), isPhone=typeof window.InkDeskBridge?.load==='function', ls=localStorage;
const esc=v=>String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=(n,s=19)=>`<svg class="ico" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[n]||''}</svg>`;
const btn=(a,t,i='',cls='',d='')=>`<button type="button" class="${cls}" data-a="${a}" data-id="${esc(d)}">${i?icon(i):''}${t}</button>`;
const ib=(a,name,i,d='')=>`<button class="icbtn" data-a="${a}" data-id="${esc(d)}" title="${name}" aria-label="${name}">${icon(i)}</button>`;
const uuid=()=>Array.from(crypto.getRandomValues(new Uint8Array(12)),i=>i.toString(16).padStart(2,'0')).join('');
const kinds={
  idea:['灵感匣','Lightbulb','灵感'],
  chapter:['卷章场景','FolderTree','章节'],
  canvas:['故事画布','LayoutGrid','画布'],
  role:['人物','UsersRound','人物'],
  relgraph:['人物关系图','GitFork','关系图'],
  foreshadow:['伏笔追踪','BookmarkCheck','伏笔'],
  lore:['世界观','Earth','设定'],
  event:['时间线','Clock3','事件'],
  world:['共享世界观','Earth','世界观'],
  volume:['分卷','FolderOpen','分卷'],
  scene:['场景','FileText','场景'],
  relation:['人物关系','Link2','关系'],
  trash:['回收站','Trash2'],
  sync:['同步与备份','RefreshCw'],
  book:['作品','BookMarked','作品']
};
const sharedKinds=new Set(['role','lore','event','relation','foreshadow','canvas']);
const categories=['剧情','对白','人物','设定','伏笔'];
let items=[], stamp='', state={}, page='idea', selected=ls.book||'', archived=false, filter='', query='', editing=null, prevPage='', timer, toastTime, busy=false, loading=false, editorOld=null;
let mdMode=['edit','split','preview'].includes(ls.mdMode)?ls.mdMode:'edit';
let pending=new Map(), posting=false, savingErr=false, lastTry=0;
const find=id=>items.find(x=>x.id===id);
const books=()=>items.filter(r=>r.type==='book'&&!r.deleted).sort((a,b)=>a.created-b.created);
const active=()=>books().find(r=>r.id===selected);
const byBook=()=>{
  const b=active(), wid=b?.meta?.worldId||'';
  const validWorlds=new Set(items.filter(r=>r.type==='world'&&!r.deleted).map(r=>r.id));
  const validBooks=new Set(books().map(r=>r.id));
  return items.filter(r=>{
    if(r.deleted||r.type==='book'||r.type==='world')return false;
    if(r.bookId&&!validBooks.has(r.bookId)&&!validWorlds.has(r.bookId))return false;
    if(!selected)return true;
    if(r.bookId===selected)return true;
    return wid&&sharedKinds.has(r.type)&&r.bookId===wid;
  });
};
const words=s=>s.replace(/\s/g,'').length;
const day=(t,full=false)=>{const d=new Date(t),z=n=>String(n).padStart(2,'0');return (full?d.getFullYear()+'-':'')+z(d.getMonth()+1)+(full?'-':'月')+z(d.getDate())+(full?'':'日')};
const clock=t=>new Date(t).toTimeString().slice(0,5);
const when=t=>!t?'尚未同步':(day(t,true)===day(Date.now(),true)?'今天':day(t))+' '+clock(t);
const tagLabel={chapter:'分卷',role:'身份/阵营',lore:'分类',event:'故事时间',idea:'标签',world:'题材标签',volume:'分卷状态',scene:'视角/标签',foreshadow:'伏笔分类',relation:'关系分类',canvas:'画布分类'};
function toast(t){clearTimeout(toastTime);$('#toast').textContent=t;$('#toast').hidden=false;toastTime=setTimeout(()=>$('#toast').hidden=true,3100)}
function pop(t,body,cls=''){$('#modal').className=cls;$('#modal').innerHTML=`<div class="row between"><h2>${t}</h2>${ib('close','关闭','X')}</div>${body}`;$('#overlay').hidden=false}
function closePop(silent=false){
  const hadOutline=!!$('#modal.outline-modal');
  const hadCompare=!!$('#modal.cmp-modal');
  if(window.InkStudio?.flushOutlineSave)InkStudio.flushOutlineSave();
  if(window.InkStudio?.flushCompareSave)InkStudio.flushCompareSave();
  $('#overlay').hidden=true;$('#modal').innerHTML='';
  if(hadCompare&&editing&&window.InkStudio?.syncCompareButton)InkStudio.syncCompareButton(editing);
  if(silent||!hadOutline)return;
  if(editing&&window.InkStudio?.refreshOpenOutline)InkStudio.refreshOpenOutline(editing);
  else if(!editing&&page==='chapter')render();
}
function failed(msg){toast(msg||'未能保存，请先导出备份');savingErr=true;saveHint()}
async function api(route,value={}){
  const r=await fetch('/api/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-InkDesk-Client':'1'},body:JSON.stringify(value)});
  const data=await r.json();if(!r.ok)throw Error(data.error||'电脑端服务异常');return data;
}
function newRow(type,partial={}){
  let t=Date.now();return {type,id:uuid(),title:'',body:'',tag:'',created:t,updated:t,order:t,deleted:false,pinned:false,archived:false,bookId:type==='book'?'':selected,rev:uuid(),base:'',...partial};
}
function setBook(id){selected=id||'';ls.book=selected}
function saveHint(){
  const el=$('#hint');if(el)el.textContent=savingErr?'保存失败，请导出备份':timer?'正在编辑…':(pending.size||posting)?'保存中…':blank?'新建'+kinds[blank.type][2]:'已保存到本机';
}
function refreshRows(data){
  if(data.error)throw Error(data.error);
  if(!Array.isArray(data.records))throw Error('无法读取本机书库');
  const map=new Map(data.records.map(x=>[x.id,x]));
  pending.forEach((v,k)=>map.set(k,v));
  items=Array.from(map.values());stamp=data.stamp;
  if(data.state)state=data.state;
  if(!active()&&selected)setBook('');
  if($('#libraryQuery'))showMatches();
}
function cache(){
  if(isPhone&&!savingErr&&pending.size)return;
  try{if(!pending.size)ls.removeItem('recover');else ls.recover=JSON.stringify([...pending.values()])}catch(e){toast('浏览器暂存空间不足，请保持窗口开启直到保存完成')}
}
function update(rows){
  for(const r of rows){
    const i=items.findIndex(x=>x.id===r.id);
    if(i<0)items.push(r);else items[i]=r;
    pending.set(r.id,r);
  }
  cache();saveHint();flush();
}
function revise(r,more){return {...r,...more,updated:Date.now(),rev:uuid()}}
async function flush(){
  if(posting||!pending.size)return;
  posting=true;const changes=[...pending.values()];
  try{
    let result;
    if(isPhone){
      if(!InkDeskBridge.save(JSON.stringify(changes.map(r=>({...r,prev:editorOld&&editorOld.id===r.id?editorOld.rev:''})))))throw Error('手机本地保存失败，请检查可用空间');
    }else result=await api('save',{changes});
    for(const r of changes){
      const newer=pending.get(r.id);
      if(newer?.rev===r.rev)pending.delete(r.id);
      else if(newer&&result?.records.find(x=>x.id===r.id)?.rev===r.rev)newer.base=r.rev;
    }
    cache();
    if(result){
      refreshRows(result);
      if(result.conflicts.length){
        if(editing&&changes.some(r=>r.id===editing)){
          editing=result.conflicts[0];editorOld=find(editing);
        }
        toast('两端都有修改，已另外保留冲突副本');
      }
    }
    savingErr=false;
  }catch(e){failed('尚未写入书库，等待重试。'+(e.message||''));cache()}
  finally{posting=false;saveHint();if(!savingErr&&pending.size)flush()}
}
function scene(){
  let trees='';
  for(let i=0;i<42;i++){
    const x=(i*43)%350,h=7+(i*139%27),y=124+Math.sin(x/45)*11-x*.05;
    trees+=`<path d="M${x} ${y-h}l${-h*.19} ${h*.57}h${h*.08}l${-h*.17} ${h*.43}h${h*.56}l${-h*.17} ${-h*.43}h${h*.08}Z"/>`;
  }
  return `<svg viewBox="0 0 340 140" class="scene" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
  <circle cx="249" cy="48" r="23" fill="#e6af6a"/><g fill="none" stroke="#8a7758" stroke-width="1.2"><path d="M160 39q5 -2 9 3q4 -6 9 -5m5 -11q4 -2 6 2q3 -4 7 -4m6 15q3 -1 5 2q2 -4 6 -4"/></g>
  <path fill="#c2d2bd" d="M0 76L45 58 78 65 103 54 146 74 210 51 247 69 285 65 340 36V140H0Z"/>
  <path fill="#92b3a3" d="M0 53L65 74 93 72 145 87 173 78 208 84 285 53 324 69 340 70V140H0Z"/>
  <path fill="#5f9281" d="M0 76Q75 68 128 93T256 85L340 69V140H0Z"/>
  <path fill="#dce5ce" d="M43 92Q147 96 244 92L290 126H30Z"/>
  <path fill="#f9e6b6" d="M214 95h49l-33 2 11 2-23 1 7 2-19 2-30-2 42-2-13-2 23-1Z"/>
  <g fill="#376e5e">${trees}<path d="M0 105L74 109 167 124 241 110 340 86V140H0Z"/></g>
  <path fill="#1d5146" d="M0 112Q199 157 340 103V140H0Z"/></svg>`;
}
const navBtn=p=>btn('nav',kinds[p][0],kinds[p][1],'navitem '+(p===page?'current':''),p);
const bookTitle=()=>esc(active()?.title||'全部作品');
function nav(){
  return `<aside class="side"><div class="logo"><img src="icon.png" alt="">拾墨</div>
  <div class="mini">我的书架</div><button data-a="books" class="booksel">${icon('BookMarked')}<span>${bookTitle()}</span>${icon('ChevronDown',16)}</button>
  <div class="mini">创作空间</div>${['idea','chapter','canvas','role','relgraph','foreshadow','lore','event'].map(navBtn).join('')}
  <div class="bottom">${navBtn('trash')}${navBtn('sync')}</div></aside>
  <nav class="tabs">${[['idea','灵感','Lightbulb'],['chapter','写作','BookOpen'],['more','工坊','Layers'],['sync','同步','RefreshCw']].map(([p,t,i])=>btn(p==='more'?'more':'nav',t,i,(p===page||p==='more'&&['canvas','role','relgraph','foreshadow','lore','event','trash'].includes(page))?'tab current':'tab',p)).join('')}</nav>`;
}
function dashboard(rows){
  const chapters=rows.filter(x=>x.type==='chapter'), scenes=rows.filter(x=>x.type==='scene'), recent=chapters.sort((a,b)=>b.updated-a.updated)[0];
  const count=chapters.reduce((v,c)=>v+words(c.body),0)+scenes.reduce((v,s)=>v+words(s.body),0);
  const openFs=rows.filter(x=>x.type==='foreshadow'&&['planted','hinting'].includes(x.meta?.status||'planted')).length;
  const tags=new Map();
  for(const r of rows)if(r.type==='idea'&&!r.archived&&r.tag)tags.set(r.tag,(tags.get(r.tag)||0)+1);
  return `<aside class="rail"><section class="recap"><div class="summary"><div class="row between"><strong>创作概览</strong>${icon('Feather',20)}</div>
  <div class="numbers">${[[count,'正文字数'],[chapters.length,'章节'],[rows.filter(r=>r.type==='idea'&&!r.archived).length,'灵感']].map(([v,k])=>`<div><b>${v.toLocaleString()}</b><small>${k}</small></div>`).join('')}</div></div>${scene()}</section>
  <div class="railbox"><h3>${recent?'继续写作':'我的书架'}${icon('BookOpen',17)}</h3>
  ${recent?`<button data-a="edit" data-id="${recent.id}" class="resume"><b>${esc(recent.title||'未命名章节')}</b><span>${esc((window.InkStudio?InkStudio.stripMarkdown(recent.body):recent.body).slice(0,65)||'暂无正文')}</span><small>${when(recent.updated)} · ${words(recent.body)} 字</small></button>`:`<p>${books().length?'给你的作品写下第一章。':'创建作品后，人物、设定和章节就能放在一起。'}</p>${btn(books().length?'new':'newbook',books().length?'写第一章':'新建作品','Plus','soft wide','chapter')}`}</div>
  ${openFs?`<div class="railbox"><h3>伏笔提醒${icon('BookmarkCheck',17)}</h3><p>还有 <strong>${openFs}</strong> 条未回收/推进中的伏笔。</p>${btn('nav','查看伏笔追踪','ArrowRight','soft wide','foreshadow')}</div>`:''}
  ${tags.size?`<div class="railbox"><h3>灵感标签${icon('Tags',17)}</h3><div class="tagcloud">${[...tags].map(([k,v])=>btn('filt',esc(k)+' · '+v,'',filter===k?'chip chosen':'chip',k)).join('')}</div></div>`:''}
  <div class="local">${icon('HardDrive',16)} 本机保存 · ${(state.on&&state.paired)?'已配对手机':'离线可用'}</div></aside>`;
}
const authorBox=()=>`<section class="composer">
<textarea id="quick" rows="4" placeholder="刚刚想到了什么？" aria-label="随手记灵感">${esc(ls.draft||'')}</textarea>
<div class="composerbar"><div class="tags">${categories.map(k=>btn('tag',k,'','chip'+(ls.tag===k?' chosen':''),k)).join('')}</div>
${btn('capture','记下','Feather','solid')}</div></section>`;
function viewList(){
  if(page==='chapter'&&window.InkStudio&&InkStudio.getTreeMode()==='tree')return InkStudio.renderStoryTree();
  const rows=sharedKinds.has(page)&&window.InkStudio?InkStudio.scopedRecords(page):byBook();
  const all=page==='trash'?items.filter(r=>r.deleted):rows.filter(r=>r.type===page&&(page!=='idea'||(r.archived===archived&&(!filter||filter===r.tag))));
  let list=all.filter(r=>!query||[r.title,r.body,r.tag,find(r.bookId)?.title].join(' ').toLowerCase().includes(query.toLowerCase()));
  list.sort((a,b)=>(Number(b.pinned)-Number(a.pinned))||(['chapter','event'].includes(page)?a.order-b.order:b.updated-a.updated));
  if(!list.length)return `<div class="empty">${icon(query?'Search':kinds[page][1],30)}<b>${query?'没有找到相关内容':page==='idea'?(archived?'暂时没有归档':'还没有灵感'):page==='trash'?'回收站是空的':'还没有'+kinds[page][2]}</b>
  <span>${query?'换个关键词试试':page==='idea'&&!archived?'一句对白、一个画面，都可以从上面记下来。':page==='chapter'?'先写下一段，标题可以之后再想。':''}</span></div>`;
  return list.map((r,n)=>{
    const idea=r.type==='idea', del=page==='trash', move=['event','chapter'].includes(page);
    const shared=window.InkStudio&&InkStudio.isSharedRecord(r);
    const av=r.type==='role'&&window.InkStudio?InkStudio.roleAvatar(r):'';
    const imgCnt=r.type==='role'&&Array.isArray(r.meta?.images)?r.meta.images.length:0;
    return `<article class="entry ${page==='event'?'timeline':''}"><div class="meta">${r.pinned?icon('Pin',14):''}
    ${move?`<b class="seq">${String(n+1).padStart(2,'0')}</b>`:''}
    ${r.tag?`<span class="tag">${esc(r.tag)}</span>`:''}
    ${imgCnt?`<span class="pill">${imgCnt} 张图</span>`:''}
    ${shared?`<span class="badge badge-shared">跨书共享 · ${esc(InkStudio.worldName(r.bookId))}</span>`:''}
    ${del?(kinds[r.type]?.[2]||r.type)+' · ':''}${when(r.updated)}${r.bookId&&!selected&&!shared?`<span class="owner">${esc(find(r.bookId)?.title||'')}</span>`:''}
    <div class="grow"></div>${del?btn('restore','恢复','RotateCcw','link',r.id):`${idea?ib('pin',r.pinned?'取消置顶':'置顶',r.pinned?'PinOff':'Pin',r.id):''}${ib('actions','更多操作','Ellipsis',r.id)}`}</div>
    <button class="snippet ${av?'role-card-row':''}" data-a="${del?'preview':'edit'}" data-id="${r.id}">${av?`<img class="role-thumb" src="${av}" alt="">`:''}<div class="grow">${r.title?`<b>${esc(r.title)}</b>`:idea?'':'<b>未命名'+(kinds[r.type]?.[2]||r.type)+'</b>'}
    ${r.body?(window.InkStudio?`<div class="md-view md-card">${InkStudio.renderMarkdown(r.body,{compact:true,maxLen:420})}</div>`:`<span>${esc(r.body.slice(0,360))}${r.body.length>360?'…':''}</span>`):'<span></span>'}</div></button>
    ${page==='chapter'?`<div class="count">${words(r.body)} 字</div>`:''}</article>`;
  }).join('');
}
// Both desktop and WebView search the current local library, including unsynced drafts.
function searchLibrary(){
  pop('全库搜索',`<label class="search libraryField">${icon('Search')}
    <input id="libraryQuery" type="search" aria-label="全库关键词" placeholder="搜索书名、正文、人物或设定…" value="${esc(query)}" autocomplete="off"></label>
    <div id="libraryCount" role="status"></div><div id="libraryResults"></div>`,'finder');
  showMatches();
  $('#libraryQuery').focus();
  $('#libraryQuery').select();
}
function highlight(text,term){
  const index=text.toLowerCase().indexOf(term);
  if(index<0)return esc(text);
  return esc(text.slice(0,index))+'<mark>'+esc(text.slice(index,index+term.length))+'</mark>'+esc(text.slice(index+term.length));
}
function showMatches(limit=40){
  const field=$('#libraryQuery');
  if(!field)return;
  const term=field.value.trim().toLowerCase(), results=$('#libraryResults'), count=$('#libraryCount');
  if(!term){
    count.textContent='查找所有作品、灵感、章节、人物、设定和时间线';
    results.innerHTML='';
    return;
  }
  const booksById=new Map(items.filter(r=>r.type==='book'||r.type==='world').map(r=>[r.id,r]));
  const extraText=r=>{
    if(r.type==='canvas'&&Array.isArray(r.meta?.nodes))return r.meta.nodes.map(n=>[n.title,n.text,n.label].join(' ')).join(' ');
    if(r.type==='chapter'&&r.meta)return [r.meta.summary,r.meta.goal,r.meta.hook,r.meta.outlineMarkdown,...(r.meta.beats||[]).map(b=>[b.title,b.summary].join(' '))].filter(Boolean).join(' ');
    return '';
  };
  const hits=items.filter(r=>!r.deleted&&!booksById.get(r.bookId)?.deleted&&
    [r.title,r.tag,r.body,extraText(r)].some(s=>s.toLowerCase().includes(term))).sort((a,b)=>b.updated-a.updated);
  count.textContent=hits.length?'找到 '+hits.length+' 条结果':'没有找到相关内容，换个关键词试试';
  if(limit===40)results.scrollTop=0;
  results.innerHTML=hits.slice(0,limit).map(r=>{
    const owner=r.type==='book'?'查看章节':r.type==='world'?'共享世界观':booksById.get(r.bookId)?.title||'未归入作品';
    const at=r.body.toLowerCase().indexOf(term), from=Math.max(0,at-35);
    const end=from+Math.max(100,term.length+65);
    const context=r.body.slice(from,end);
    const k=kinds[r.type]||['记录','FileText','记录'];
    return `<button data-a="jump" data-id="${esc(r.id)}" class="hit">
      <span class="row">${icon(k[1],15)}${k[2]}${r.archived?' · 已归档':''}<span class="hitBook">${esc(owner)}</span>${icon('ChevronRight',15)}</span>
      ${r.title?`<b>${highlight(r.title,term)}</b>`:''}
      ${r.tag?`<small>${highlight(r.tag,term)}</small>`:''}
      ${context?`<span>${from?'…':''}${highlight(context,term)}${end<r.body.length?'…':''}</span>`:''}
    </button>`;
  }).join('')+(hits.length>limit?btn('moreHits','显示更多','ChevronDown','soft wide',limit+40):'');
}
function jumpToMatch(r){
  if(!r||r.deleted||find(r.bookId)?.deleted){showMatches();return toast('这条记录已移入回收站')}
  if(r.type==='book'){setBook(r.id);return go('chapter')}
  if(r.type==='canvas'){closePop();return go('canvas')}
  if(r.type==='relation'){closePop();return go('relgraph')}
  const term=$('#libraryQuery').value.trim().toLowerCase();
  if(find(r.bookId)?.type==='book')setBook(r.bookId);
  page=r.type==='scene'||r.type==='volume'?'chapter':r.type==='world'?'lore':r.type;
  archived=r.archived;filter='';query='';
  if(mdMode==='preview')mdMode='edit';
  openEditor(r);
  for(const id of ['#body','#title','#detail']){
    const el=$(id), at=el.value.toLowerCase().indexOf(term);
    if(at>=0){
      el.focus();el.setSelectionRange(at,at+term.length);
      // setSelectionRange does not scroll a textarea in Chromium. Measure wrapped lines
      // at the same content width without replacing or temporarily editing the draft.
      if(id==='#body'&&el.scrollHeight>el.clientHeight){
        const probe=document.createElement('textarea'), css=getComputedStyle(el);
        probe.style.cssText='position:fixed;visibility:hidden;height:0;overflow:hidden';
        probe.style.width=el.clientWidth+'px';probe.style.font=css.font;
        probe.style.padding=css.padding;probe.value=el.value.slice(0,at);
        document.body.append(probe);
        el.scrollTop=probe.scrollHeight-parseFloat(css.paddingBottom)-el.clientHeight/2;
        probe.remove();
      }
      break;
    }
  }
}
function render(){
  if(editing)return;
  const isIdea=page==='idea', rows=byBook();
  const isWide=page==='canvas'||page==='relgraph';
  const d=new Date(), weekday='日一二三四五六'[d.getDay()];
  const headAct=isIdea?`<div class="date">${icon('CalendarDays',16)} ${day(d)}　星期${weekday}</div>`
    :page==='sync'||page==='trash'||isWide?''
    :page==='chapter'?`<div class="row">${btn('st_new_vol','新建分卷','FolderPlus','soft')}${btn('new','新建章节','Plus','solid','chapter')}</div>`
    :page==='foreshadow'?btn('st_fs_new','新建伏笔','Plus','solid')
    :page==='role'?`<div class="row">${btn('nav','关系图','GitFork','soft','relgraph')}${btn('new','新建人物','Plus','solid','role')}</div>`
    :btn('new','新建'+kinds[page][2],'Plus','solid',page);
  const bodyHtml=page==='sync'?syncView()
    :page==='canvas'?InkStudio.renderCanvas()
    :page==='relgraph'?InkStudio.renderRelGraph()
    :page==='foreshadow'?InkStudio.renderForeshadow()
    :`${isIdea&&!archived?authorBox():''}
      ${['lore','role','event'].includes(page)&&window.InkStudio?InkStudio.universeBanner():''}
      <div class="tools">${isIdea?`<div class="switch">${btn('recent','最近记录','',''+(!archived?'on':''))}${btn('arch','已归档','',archived?'on':'')}</div>`:''}
      ${page==='chapter'&&window.InkStudio?`<div class="switch">${btn('st_tree_mode','结构树','',InkStudio.getTreeMode()==='tree'?'on':'','tree')}${btn('st_tree_mode','列表','',InkStudio.getTreeMode()==='flat'?'on':'','flat')}</div>`:''}
      ${filter?btn('filt',esc(filter),'X','chip chosen',filter):''}
      <label class="search">${icon('Search',16)}<input id="q" placeholder="搜索${kinds[page][2]||'内容'}" value="${esc(query)}"></label>
      ${page==='trash'?'':'<button data-a="searchAll" class="searchAll" aria-label="全库搜索" title="全库搜索">'+icon('LibraryBig',16)+'全库<span>搜索</span></button>'}
      ${['chapter','event'].includes(page)&&rows.some(r=>r.type===page)?ib('sort','调整顺序','ListFilter'):''}</div><div id="list">${viewList()}</div>`;
  $('#app').innerHTML=`${nav()}<main><div class="workspace ${page==='sync'?'syncview':isWide?'wideview':''}"><div class="desk">
  ${window.InkStudio&&page!=='sync'?InkStudio.updateBanner(state.update):''}
  <header><h1>${kinds[page][0]}</h1>
  <button data-a="books" class="mobileBook"><span>${bookTitle()}</span>${icon('ChevronDown',15)}</button>
  ${headAct}
  </header>
  ${bodyHtml}
  </div>${page==='sync'||isWide?'':dashboard(rows)}</div></main>`;
  if(page==='sync'){
    drawDevice();
    if(!isPhone&&state.mcp)loadSnapshots();
  }
}


function go(p){
  if(editing)finish();
  page=p;query='';filter='';archived=false;closePop();render();scrollTo(0,0);
  if(p==='sync')poll();
}
function bookMenu(){
  pop('我的书架',`<div class="choices">${btn('switch','全部作品','LibraryBig','choice '+(!selected?'active':''))}
  ${books().map(r=>`<div class="row">${btn('switch',esc(r.title),'BookMarked','choice '+(selected===r.id?'active':''),r.id)}${ib('bookedit','管理作品','Pencil',r.id)}</div>`).join('')}</div>${btn('newbook','新建作品','Plus','solid wide')}`);
}
let afterBook='';
function bookForm(id='',later='',initial=''){
  afterBook=later;
  pop(id?'管理作品':'新建作品',`<label class="field">作品名称<input id="name" maxlength="120" placeholder="输入书名" value="${esc(id?find(id).title:initial)}"></label>
  <div class="row end">${id?btn('delete','移入回收站','Trash2','danger',id):''}${btn('savebook',id?'保存':'创建作品','Check','solid',id)}</div>`);
  $('#name').focus();
}
const options=(val,free,allowWorld=false)=>{
  const ws=allowWorld&&window.InkStudio?InkStudio.worlds():[];
  return `${free?'<option value="">未归入作品</option>':''}${books().map(x=>`<option value="${x.id}" ${val===x.id?'selected':''}>${esc(x.title)}</option>`).join('')}${ws.map(w=>`<option value="${w.id}" ${val===w.id?'selected':''}>共享世界观 · ${esc(w.title)}</option>`).join('')}`;
};
function start(type,from,body='',title=''){
  if(type!=='idea'&&!books().length){bookForm('',type);pendingText={body,title,from};return}
  const r=newRow(type,{body:from?.body||body,title:from?.title||title,bookId:from?.bookId||selected||(type==='idea'?'':books()[0]?.id||'')});
  if(type==='idea'&&from)r.tag=from.tag;
  if(!r.title&&type==='chapter')r.title='第'+(items.filter(x=>!x.deleted&&x.type==='chapter'&&x.bookId===r.bookId).length+1)+'章';
  openEditor(r);
  if(from||body)saveEdit(true);
}
let pendingText=null, blank=null;
function renderMdPreview(){
  const box=$('#mdPreview'), ta=$('#body');
  if(!box||!ta)return;
  box.innerHTML=window.InkStudio?(InkStudio.renderMarkdown(ta.value)||'<div class="md-empty">暂无正文内容，切换「编辑」或双击此处开始写作…</div>'):esc(ta.value);
}
function applyMdMode(next){
  mdMode=['edit','split','preview'].includes(next)?next:'edit';
  try{ls.mdMode=mdMode}catch{}
  const stage=$('#bodyStage'), paper=$('.edit .paper');
  if(stage)stage.className='body-stage md-mode-'+mdMode;
  if(paper)paper.classList.toggle('wide-split',mdMode==='split');
  document.querySelectorAll('.md-seg button').forEach(b=>b.classList.toggle('on',b.dataset.id===mdMode));
  if(mdMode!=='edit')renderMdPreview();
  else $('#body')?.focus();
}
function openEditor(r,opts={}){
  closePop(true);editing=r.id;editorOld=r;blank=find(r.id)?null:r;prevPage=page;
  const k=kinds[r.type]||['记录','FileText','记录'];
  const ownerHtml=r.type==='world'?`<select id="owner" aria-label="所属范围"><option value="">跨书共享世界观</option></select>`
    :`<select id="owner" aria-label="所属作品">${options(r.bookId,r.type==='idea',sharedKinds.has(r.type))}</select>`;
  const sm=r.type==='scene'?(r.meta||{}):null;
  const sceneBar=sm?`<div class="scene-meta-bar">
    <input id="scEdPov" placeholder="POV 视角人物" value="${esc(sm.pov||'')}">
    <input id="scEdLoc" placeholder="场景地点" value="${esc(sm.location||'')}">
    <select id="scEdSt" aria-label="场景状态">${Object.entries(InkStudio.SCENE_STATUS).map(([sk,sv])=>`<option value="${sk}" ${(sm.status||'draft')===sk?'selected':''}>${sv}</option>`).join('')}</select>
    <input id="scEdConf" placeholder="目标与核心冲突" value="${esc(sm.conflict||'')}">
  </div>`:'';
  const outCh=window.InkStudio?InkStudio.outlineChapterFor(r):null;
  if(outCh&&!opts.keepOutlineState)InkStudio.syncOutlineForEditor(r);
  const splitOut=outCh&&window.InkStudio?InkStudio.renderEditorOutline(r):'';
  const hasOutData=outCh&&window.InkStudio?InkStudio.chapterHasOutline(outCh):false;
  const outOpen=!!splitOut;
  const roleMedia=r.type==='role'&&window.InkStudio?InkStudio.renderRoleMediaBar(r):'';
  const hasCmp=window.InkStudio?InkStudio.hasCompareData(r):false;
  const fsz=Number(ls.size)||18;
  const mdSeg=`<div class="seg md-seg" role="group" aria-label="Markdown 显示模式">${btn('mdmode','编辑','',''+(mdMode==='edit'?'on':''),'edit')}${btn('mdmode','分栏','','md-split-btn '+(mdMode==='split'?'on':''),'split')}${btn('mdmode','预览','',''+(mdMode==='preview'?'on':''),'preview')}</div>`;
  const outBtn=outCh?`<button type="button" class="${outOpen?'soft':(hasOutData?'soft out-has-btn':'plain')} ed-out-btn" data-a="st_ed_outline">${icon('ScrollText')}<span>细纲</span>${hasOutData&&!outOpen?'<i class="out-dot" aria-label="已有细纲"></i>':''}</button>`:'';
  const cmpBtn=`<button type="button" class="${hasCmp?'soft out-has-btn':'plain'} ed-out-btn ed-cmp-btn" data-a="st_cmp_open" data-id="${esc(r.id)}" title="双版正文比对（左 GPT / 右 Gemini）">${icon('Columns2')}<span>比对</span>${hasCmp?'<i class="out-dot" aria-label="已有比对内容"></i>':''}</button>`;
  $('#app').innerHTML=`<div class="edit"><div class="editbar">
  <div class="editbar-main">${btn('back','返回','ChevronLeft','plain')}<span id="hint">${blank?'新建'+k[2]:'已保存到本机'}</span><div class="grow"></div>${btn('done','完成','Check','solid')}</div>
  <div class="editbar-tools">${mdSeg}${outBtn}${cmpBtn}<div class="grow ed-tools-gap"></div>${ib('textsize','调整字号','BookType')}${ib('exportOne','导出为文本','Download')}</div></div>
  <div class="edit-split ${splitOut?'has-outline':''}">
  <div class="paper ${mdMode==='split'?'wide-split':''}"><div class="row topfields"><span class="kind">${icon(k[1],16)}${k[2]}</span>
  ${ownerHtml}
  <input id="detail" placeholder="${tagLabel[r.type]||'标签'}（可选）" value="${esc(r.tag)}"></div>
  ${sceneBar}${roleMedia}
  <input id="title" placeholder="${r.type==='idea'?'标题（可选）':r.type==='role'?'人物姓名':r.type==='chapter'?'章节标题':'输入标题'}" value="${esc(r.title)}">
  <div id="bodyStage" class="body-stage md-mode-${mdMode}">
    <textarea id="body" aria-label="正文" spellcheck="false" placeholder="${r.type==='role'?'支持 Markdown：外貌、性格、经历、动机……':r.type==='event'?'支持 Markdown：记下事件经过和涉及的人物……':'支持 Markdown 语法，从这里开始写……'}" style="font-size:${fsz}px">${esc(r.body)}</textarea>
    <div id="mdPreview" class="md-view md-editor-preview" style="font-size:${fsz}px"></div>
  </div>
  <footer><span id="words">${words(r.body)} 字</span><span>${isPhone?'支持 Markdown · 离线可写':'支持 Markdown · Ctrl + S 保存'}</span></footer></div>${splitOut}</div></div>`;
  if(mdMode!=='edit')renderMdPreview();
  scrollTo(0,0);
  if(mdMode!=='preview'){
    const focus=r.title||r.type==='idea'?'#body':'#title';$(focus).focus();
    if(focus==='#body')$('#body').setSelectionRange(r.body.length,r.body.length);
  }
}
function saveEdit(force=false){
  clearTimeout(timer);timer=null;
  if(!editing)return;
  const before=editorOld, fields={title:$('#title').value,body:$('#body').value,tag:$('#detail').value.trim(),bookId:before.type==='world'?'':$('#owner').value};
  let metaChanged=false, nextMeta=before.meta;
  if(before.type==='scene'&&$('#scEdSt')){
    const m={...(before.meta||{}),pov:$('#scEdPov').value.trim(),location:$('#scEdLoc').value.trim(),status:$('#scEdSt').value,conflict:$('#scEdConf').value.trim()};
    if(JSON.stringify(m)!==JSON.stringify(before.meta||{})){metaChanged=true;nextMeta=m}
  }
  if(blank&&!force&&!fields.body&&!fields.title&&!metaChanged){saveHint();return}
  if(!(blank&&force)&&!metaChanged&&Object.keys(fields).every(k=>fields[k]===before[k])){saveHint();return}
  // A refreshed copy from the other device must not replace a draft still open in the editor.
  const current=find(editing), use=current&&current.rev===before.rev?current:before;
  const fresh=revise(use,{...fields,...(metaChanged?{meta:nextMeta}:{})});
  blank=null;update([fresh]);editorOld=fresh;
}
function finish(done=false){
  if(window.InkStudio?.flushOutlineSave)InkStudio.flushOutlineSave();
  if(window.InkStudio?.flushCompareSave)InkStudio.flushCompareSave();
  saveEdit(done&&!!($('#title').value||$('#body').value));editing=null;editorOld=null;blank=null;
  page=prevPage;render();
}
function actions(r){
  const b=(a,t,i,d=r.id)=>btn(a,t,i,'choice',d);
  const w=window.InkStudio&&InkStudio.activeWorld(), curBook=active();
  const isShared=window.InkStudio&&InkStudio.isSharedRecord(r);
  const shareBtn=sharedKinds.has(r.type)&&w&&curBook?(isShared?btn('st_share_rec','迁回当前作品','CornerUpLeft','choice',r.id+'|'+curBook.id):btn('st_share_rec','共享到「'+esc(w.title)+'」','Share2','choice',r.id+'|'+w.id)):'';
  pop('整理'+(kinds[r.type]?.[2]||'记录'),`<div class="choices">${b(r.type==='foreshadow'?'st_fs_edit':'edit','编辑','Pencil')}
  ${['chapter','scene','idea','role','lore','event'].includes(r.type)?btn('st_cmp_open','双版比对（GPT / Gemini）','Columns2','choice',r.id):''}
  ${r.type==='role'?btn('nav','在人物关系图中查看','GitFork','choice','relgraph'):''}
  ${r.type==='chapter'?btn('st_ch_outline','编辑章节细纲','List','choice',r.id)+btn('st_new_scene','在此章下新建场景','Plus','choice',r.id):''}
  ${shareBtn}
  ${r.type==='idea'?b('archive',r.archived?'取消归档':'归档灵感',r.archived?'ArchiveRestore':'Archive')+
    ['chapter','role','lore','event','foreshadow'].map(k=>b('convert','复制为'+kinds[k][2],kinds[k][1],r.id+'|'+k)).join(''):''}
  ${b('down','导出为文本','Download')}${b('delete','移入回收站','Trash2')}</div>`);
}
function sortMenu(){
  const rows=byBook().filter(x=>x.type===page).sort((a,b)=>a.order-b.order);
  pop('调整顺序',`<div class="choices">${rows.map((r,n)=>`<div class="row sortrow"><span>${esc(r.title||r.body.slice(0,14)||'未命名')}</span>
  ${n?ib('up','上移','ArrowUp',r.id):'<i></i>'}${n<rows.length-1?ib('downrow','下移','ArrowUp',r.id):'<i></i>'}</div>`).join('')}</div>${btn('close','完成','Check','solid wide')}`);
}
function syncView(){
  const device='<div id="device"></div>';
  if(isPhone)return device;
  if(!state.mcp)return '<section class="card"><h2>Agent 接口 · MCP</h2><p>请先从系统托盘退出旧版拾墨，再启动新版电脑端。</p></section>'+device;
  return `<section class="card agentCard">
    <h2>${icon('Link2',22)}Agent 接口 · MCP<span class="dot">仅限本机 · stdio</span></h2>
    <div id="agentInfo"></div>
    <p>请保持新版拾墨在电脑上运行。退出托盘后，Agent 将无法读写书库。手机上的修改会在同步到电脑后更新。</p>
    <div class="row wrap">${btn('copyMcp','复制 MCP 配置 JSON','Copy','solid','config')}${btn('copyMcp','复制 Codex 注册命令','Monitor','soft','command')}</div>
  </section>${device}
  <section class="card snapshots">
    <div class="row between wrap"><h2>${icon('History',21)}本机快照</h2>${btn('newSnapshot','创建整库快照','Plus','soft')}</div>
    <p>在大改前保存一份书库，包含归档和回收站。恢复时会新增副本，保留现有书稿。</p>
    <div class="row between"><small id="snapshotCount">正在读取快照…</small>${ib('refreshSnapshots','刷新快照列表','RefreshCw')}</div>
    <div id="snapshotRows"></div>
  </section>`;
}
function showAgent(){
  const info=$('#agentInfo'), m=state.mcp;
  if(!info||!m||isPhone)return;
  const seen=m.lastSeen?day(m.lastSeen,true)+' '+clock(m.lastSeen):'';
  const html=`<span>最近连接</span><strong>${esc(m.name||'暂无记录')}</strong><time>${seen}</time><span class="toolCount">${esc(m.tools)} 个工具</span>`;
  if(info.innerHTML!==html)info.innerHTML=html;
}
async function copyMcp(kind){
  if(isPhone)return;
  const {config,command}=await api('mcp/config');
  const json=kind==='config', text=json?JSON.stringify(config,null,2):command;
  const name=json?'MCP 配置 JSON':'Codex 注册命令';
  try{
    await navigator.clipboard.writeText(text);
    toast('已复制 '+name);
  }catch{
    pop(name,`<p>浏览器未允许自动复制，请手动复制下方内容。</p><textarea id="copyText" readonly rows="8">${esc(text)}</textarea>`);
    $('#copyText').select();
  }
}

let snapshotPage=[], snapshotRequest=0, snapshotBusy=false;
const snapshotCall=(name,args)=>api('mcp/call',{name,arguments:args});
const snapshotTitle=r=>r.label||'手动快照';
const snapshotMeta=r=>[day(r.createdAt,true)+' '+clock(r.createdAt),r.bookId?r.bookTitle||'单部作品':'整库',r.count+' 条记录'].join(' · ');
async function loadSnapshots(offset=0){
  const area=$('#snapshotRows');
  if(isPhone||!area)return;
  const request=++snapshotRequest, limit=5;
  try{
    const {snapshots,total}=await snapshotCall('snapshots_list',{offset,limit});
    if(!area.isConnected||request!==snapshotRequest)return;
    snapshotPage=snapshots;
    $('#snapshotCount').textContent=total?'共 '+total+' 份快照':'暂无本机快照';
    area.innerHTML=snapshots.map(r=>`<div class="row between snapshot">
      <div><b>${esc(snapshotTitle(r))}</b><small>${esc(snapshotMeta(r))}</small></div>
      ${btn('restoreSnapshot','恢复为副本','RotateCcw','link',r.snapshotId)}
    </div>`).join('')+(total>limit?`<div class="row end paging">
      ${offset?btn('snapshotPage','上一页','ChevronLeft','link',offset-limit):''}
      <small>${1+Math.floor(offset/limit)} / ${Math.ceil(total/limit)}</small>
      ${offset+limit<total?btn('snapshotPage','下一页','ChevronRight','link',offset+limit):''}
    </div>`:'');
  }catch(e){
    if(area.isConnected&&request===snapshotRequest)$('#snapshotCount').textContent='无法读取快照，请刷新重试。'+e.message;
  }
}
function snapshotPrompt(id){
  if(isPhone||snapshotBusy)return;
  if(!id){
    pop('创建整库快照',`<label class="field">快照名称<input id="snapshotName" placeholder="例如，第一卷修订前" maxlength="80" autocomplete="off"></label>
      <div class="row end">${btn('close','取消','','plain')}${btn('saveSnapshot','创建快照','Save','solid')}</div>`);
    $('#snapshotName').focus();
    return;
  }
  const shot=snapshotPage.find(r=>r.snapshotId===id);
  if(!shot)return toast('请刷新快照列表');
  pop('确认恢复为副本？',`<div class="snapshot"><b>${esc(snapshotTitle(shot))}</b><small>${esc(snapshotMeta(shot))}</small></div>
    <p>将新增 ${shot.count} 条记录，保留现有内容。重复恢复会再创建一份副本。</p>
    <div class="row end">${btn('close','取消','','plain')}${btn('saveSnapshot','确认恢复副本','RotateCcw','solid',id)}</div>`);
}
async function saveSnapshot(id){
  if(isPhone||snapshotBusy)return;
  if(savingErr||pending.size||posting)return toast('请等待书稿保存完成后再试');
  const button=$('#modal [data-a=saveSnapshot]');
  if(!button)return;
  snapshotBusy=true;button.disabled=true;
  try{
    const result=id?await snapshotCall('snapshot_restore',{snapshotId:id})
      :await snapshotCall('snapshot_create',{label:$('#snapshotName').value.trim()});
    if(button.isConnected)closePop();
    toast(id?'已恢复为副本，新增 '+result.count+' 条记录':'已创建整库快照');
    if(id)poll();
    loadSnapshots();
  }finally{snapshotBusy=false;button.disabled=false}
}
function drawDevice(){
  if(!$('#device'))return;
  showAgent();
  const s=state, waiting=s.until>Date.now(),paired=s.paired;
  const label=(v,t)=>`<div class="pair"><b>${t}</b><code>${esc(v)}</code></div>`;
  const doLan=(a,t,cls='solid',i='')=>{
    const activeBusy=busy&&['sync','pair','confirm'].includes(a);
    return `<button type="button" class="${cls}${activeBusy?' is-busy':''}" data-a="lan" data-id="${esc(a)}" ${activeBusy?'disabled':''}>${i?icon(i):''}${activeBusy?(a==='pair'?'申请中…':'同步中…'):t}</button>`;
  };
  let panel='';
  if(isPhone){
    panel=`<p>${s.wifi?(s.vpn?'已连接局域网（检测到代理）':'已连接局域网 / 热点'):'请连接家庭 Wi-Fi 或开启手机热点，离线时仍可记录。'} · ${when(s.lastSync)}</p>`;
    if(!s.code){
      panel+=`<label class="field">电脑的局域网地址<input id="ip" placeholder="例如 192.168.1.8" value="${esc(s.host||'')}" inputmode="decimal" autocomplete="off"></label>`;
      if(!paired)panel+=`<p>先在电脑「同步与备份」点「配对手机」，在这里输入电脑显示的地址。</p>${doLan('pair','申请配对','solid wide','Link2')}`;
      else panel+=`<div class="row wrap">${doLan('sync','立即同步','solid','RefreshCw')}${doLan('host','更新地址','soft')}</div><p>打开应用或回到前台时自动尝试同步。安卓后台调度可能延迟。</p>`;
    }else panel+=label(s.code,'核对两端配对码')+`<p>确认数字和字母完全一致，先在电脑同意，再点下面的按钮。首次同步会合并两端书库。</p>${doLan('confirm','已核对，同步','solid wide','Check')}`;
    if(s.code||paired)panel+=doLan('forget',s.code?'取消配对':'解除本机配对','plain');
  }else{
    panel=`<p>手机和电脑连入同一个家庭网络。同步时请保留电脑托盘中的拾墨。</p>
    <div class="row wrap">${doLan('pair',paired?'重新配对手机':'配对手机','solid','Smartphone')}${doLan(s.on?'off':'on',s.on?'关闭局域网':'开启局域网','soft',s.on?'WifiOff':'Wifi')}</div>`;
    if(s.on)panel+=`${label((s.addresses||[]).join('  /  ')||'未找到，请检查网络','电脑的局域网地址')}
    ${waiting?s.code?`${label(s.code,'确认与手机上的配对码相同')}<p>只允许你自己的手机。配对成功后，手机可同步本机全部书稿。</p>
    <div class="row">${doLan('accept','一致，同意配对','solid','Check')}${doLan('reject','拒绝','soft')}</div>`:
    `<div class="row between"><p>等待手机申请，请在 3 分钟内输入上方地址。</p>${doLan('reject','取消','plain')}</div>`:''}`;
    if(paired)panel+=`<div class="row between"><span>已配对 1 台手机 · ${when(s.lastSync)}</span>${doLan('forget','解除配对','plain')}</div>`;
  }
  $('#device').innerHTML=`<section class="card"><h2>${icon('Wifi')}家庭 Wi-Fi 同步<span class="dot">${busy?'正在连接':paired?'已配对':s.code?'待确认':'未配对'}</span></h2>
  ${panel}${s.error?`<p class="warn">${esc(s.error)}</p>`:''}</section>
  ${window.InkStudio?InkStudio.renderGitHubSyncCard(s.githubSync,isPhone):''}
  ${window.InkStudio?InkStudio.renderUpdateCard(s.update,isPhone):''}
  <section class="card"><h2>${icon('Database')}数据与备份</h2><p>JSON 备份包含所有作品、灵感和回收站。导入时新建副本，保留原记录。TXT 和 Markdown 会作为单章导入。</p>
  <div class="row wrap">${btn('backup','备份全部','Download','soft')}${btn('import','导入文件','Upload','soft')}${btn('compile','导出作品','BookOpen','soft')}</div>
  <p>${isPhone?'数据保存在手机应用内，卸载或清除数据前请备份。':'书库和自动备份位于本机。右击托盘图标可打开数据目录。'}</p></section>`;
}
async function checkUpdate(force=false){
  if(isPhone){
    if(!InkDeskBridge.checkUpdate)return;
    InkDeskBridge.checkUpdate(!!force);
    return;
  }
  try{
    const upd=await api('update/check',{force:!!force});
    state={...state,update:upd};
    if(upd.error)toast(upd.error);
    else toast(upd.updateAvailable?'发现新版本 '+(upd.tagName||'v'+upd.latestVersion):'当前已是最新版本');
    if(page==='sync')drawDevice();else if(!editing)render();
  }catch(e){toast('检查更新失败：'+e.message)}
}
async function setUpdateConfig(patch){
  if(isPhone){
    if(InkDeskBridge.setUpdateConfig){
      state={...state,update:JSON.parse(InkDeskBridge.setUpdateConfig(JSON.stringify(patch)))};
      if(page==='sync')drawDevice();else if(!editing)render();
    }
    return;
  }
  try{
    const upd=await api('update/config',patch);
    state={...state,update:upd};
    if(page==='sync')drawDevice();else if(!editing)render();
    toast('已更新检查设置');
  }catch(e){toast(e.message)}
}
async function downloadUpdate(target='windows'){
  if(isPhone)return;
  toast('正在从 GitHub 下载安装包并校验 SHA-256…');
  try{
    const res=await api('update/download',{target});
    toast(`已下载 ${res.fileName}${res.verified?'（SHA-256 校验通过）':''}`);
    pop('下载完成',`<p>安装包已保存到本机，并${res.verified?'已通过 SHA-256 完整性校验':'已保存'}：</p>
      <div class="pair"><b>文件路径</b><code>${esc(res.path)}</code></div>
      <div class="pair"><b>SHA-256</b><code>${esc(res.sha256)}</code></div>
      <p>升级电脑端前请先右击系统托盘退出旧版，再完整解压覆盖运行。</p>
      ${btn('close','知道了','Check','solid wide')}`,'wide-modal');
  }catch(e){toast('下载失败：'+e.message)}
}
window.updateDone=upd=>{
  window.InkStudio?.setUpdBusy(false);
  state={...state,update:upd};
  if(page==='sync')drawDevice();else if(!editing&&upd?.hasUpdate)render();
  if(upd?.error)toast(upd.error);
  else if(page==='sync')toast(upd?.updateAvailable?'发现新版本 '+(upd.tagName||'v'+upd.latestVersion):'当前已是最新版本');
};
let ghAutoLast=0;
async function ghSyncConfig(patch){
  if(isPhone){
    if(!InkDeskBridge.ghSyncConfig)return false;
    const res=JSON.parse(InkDeskBridge.ghSyncConfig(JSON.stringify(patch)));
    if(res.error){toast(res.error);return false}
    state={...state,githubSync:res};
    if(page==='sync')drawDevice();
    toast('已保存 GitHub 云同步配置');
    return true;
  }
  try{
    const res=await api('ghsync/config',patch);
    state={...state,githubSync:res};
    if(page==='sync')drawDevice();
    toast('已保存 GitHub 云同步配置');
    return true;
  }catch(e){toast(e.message);return false}
}
async function ghSyncTest(){
  if(isPhone){
    if(!InkDeskBridge.ghSyncTest)return;
    InkDeskBridge.ghSyncTest();
    return;
  }
  try{
    const res=await api('ghsync/test',{});
    toast(`私有仓库 ${res.repo} 连接正常（${res.remoteExists?`云端已有 ${res.remoteRecords} 条记录`:'云端尚未初始化，首次同步将自动创建'}）`);
  }catch(e){toast('连接检测失败：'+e.message)}
}
async function ghSyncRun(mode='sync',dryRun=false){
  saveEdit();if(savingErr){toast('请先解决本机保存错误');return}
  if(isPhone){
    if(!InkDeskBridge.ghSyncRun)return;
    ghAutoLast=Date.now();
    InkDeskBridge.ghSyncRun(mode,!!dryRun);
    return;
  }
  try{
    const res=await api('ghsync/sync',{mode,dryRun});
    if(res.db)refreshRows(res.db);
    if(res.state)state=res.state;
    else if(res.status)state={...state,githubSync:res.status};
    if(page==='sync')drawDevice();else if(!editing)refreshList();
    toast(res.conflicts?`云同步完成（拉取 ${res.pulled} / 推送 ${res.pushed}，保留 ${res.conflicts} 个冲突副本）`:`云同步完成（拉取 ${res.pulled} · 推送 ${res.pushed}）`);
  }catch(e){
    try{state=await api('state')}catch{}
    if(page==='sync')drawDevice();
    toast('GitHub 同步失败：'+e.message);
  }
}
async function ghSyncHistory(limit=15){
  if(isPhone){
    if(!InkDeskBridge.ghSyncHistory)return;
    InkDeskBridge.ghSyncHistory(limit);
    return;
  }
  try{
    const res=await api('ghsync/history',{limit});
    window.InkStudio?.openGitHubSyncHistoryModal(res);
  }catch(e){toast('读取提交历史失败：'+e.message)}
}
window.ghSyncTestDone=res=>{
  window.InkStudio?.setGhSyncBusy('');
  if(page==='sync')drawDevice();
  if(res?.ok)toast(`私有仓库 ${res.repo} 连接正常（${res.remoteExists?`云端已有 ${res.remoteRecords} 条记录`:'云端空仓库，首次同步将自动初始化'}）`);
  else toast('连接检测失败：'+(res?.error||'未知错误'));
};
window.ghSyncDone=res=>{
  window.InkStudio?.setGhSyncBusy('');
  const before=stamp;
  if(res?.status)state={...state,githubSync:res.status};
  try{refreshRows(JSON.parse(InkDeskBridge.load()))}catch(e){failed(e.message)}
  if(res?.ok){
    toast(res.conflicts?`云同步完成（拉取 ${res.pulled} / 推送 ${res.pushed}，保留 ${res.conflicts} 个冲突副本）`:`云同步完成（拉取 ${res.pulled} · 推送 ${res.pushed}）`);
  }else if(res?.error){toast('GitHub 同步失败：'+res.error)}
  if(page==='sync')drawDevice();else if(before!==stamp&&!editing)refreshList();
};
window.ghSyncHistoryDone=res=>{
  window.InkStudio?.setGhSyncBusy('');
  if(page==='sync')drawDevice();
  if(res?.ok)window.InkStudio?.openGitHubSyncHistoryModal(res);
  else toast('读取提交历史失败：'+(res?.error||'未知错误'));
};
function mobile(action='sync',host='',silent=false){
  if(busy)return;
  saveEdit();if(savingErr){toast('请先保存本机修改');return}
  busy=true;lastTry=Date.now();drawDevice();
  if(!silent&&page==='sync'){
    toast(action==='pair'?'正在向电脑申请配对…':action==='confirm'?'正在核对配对码并同步…':action==='forget'?'正在解除配对…':action==='host'?'正在更新地址…':'正在连接电脑同步…');
  }
  InkDeskBridge.sync(action,host);
}
window.syncDone=s=>{
  busy=false;state=s;
  const before=stamp;
  try{refreshRows(JSON.parse(InkDeskBridge.load()))}catch(e){failed(e.message)}
  if(s.conflicts)toast('两端都有修改，已保留冲突副本');
  else if(page==='sync')toast(s.error|| (s.paired?'设备已连接':s.code?'请核对配对码':'已更新'));
  if(page==='sync')drawDevice();else if(before!==stamp&&!editing)refreshList();
};
function refreshList(){
  if(page==='sync'){if(!$('#ip:focus'))drawDevice();return}
  if($('#quick:focus')||$('#q:focus')){
    if($('#list'))$('#list').innerHTML=viewList();
  }else render();
}
async function poll(){
  if(loading||busy||posting||document.hidden)return;
  if(pending.size){flush();return}
  loading=true;
  try{
    if(isPhone){
      const current=JSON.parse(InkDeskBridge.state());
      if(InkDeskBridge.updateState)current.update=JSON.parse(InkDeskBridge.updateState());
      if(InkDeskBridge.ghSyncState)current.githubSync=JSON.parse(InkDeskBridge.ghSyncState());
      const changed=JSON.stringify(current)!==JSON.stringify(state);
      state=current;
      if(state.paired&&state.wifi&&Date.now()-lastTry>=20000&&!$('#ip:focus'))mobile('sync','',true);
      else if(state.githubSync?.autoSync&&state.githubSync?.configured&&Date.now()-ghAutoLast>=60000&&!editing)ghSyncRun('sync',false);
      else if(changed&&page==='sync'&&!$('#ip:focus'))drawDevice();
    }else{
      const current=await api('state');
      if(!posting&&!pending.size&&current.stamp!==stamp){
        const db=await api('load');
        if(!posting&&!pending.size){refreshRows(db);if(!editing)refreshList()}
      }
      const changed=JSON.stringify(state)!==JSON.stringify(current);
      state=current;if(page==='sync'&&(changed||state.until)&&!editing)drawDevice();
    }
  }catch(e){if(page==='sync')toast('无法连接电脑端，请重新打开拾墨')}
  finally{loading=false}
}
function output(name,content){
  name=name.replace(/[\\/:*?"<>|]/g,'_');
  if(isPhone){InkDeskBridge.exportFile(name,content);return}
  const link=document.createElement('a');link.download=name;
  link.href=URL.createObjectURL(new Blob([content],{type:name.endsWith('.json')?'application/json':'text/plain;charset=utf-8'}));
  link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
}
const exportOne=r=>output((r.title||kinds[r.type][2]).slice(0,90)+'.txt',[r.title,r.body].filter(Boolean).join('\n\n'));
let imports=null;
window.importInk=(s,name='')=>{
  try{
    s=s.replace(/^\uFEFF/,'');
    if(!s.trim())throw Error('文件为空');
    if(/\.canvas$/i.test(name)&&window.InkStudio){InkStudio.importCanvasFile(s,name);return}
    if(/\.json$/i.test(name)||(!name&&s.trim().startsWith('{'))){
      const db=JSON.parse(s);
      if(db&&!db.version&&(Array.isArray(db.nodes)||Array.isArray(db.edges))&&window.InkStudio){InkStudio.importCanvasFile(s,name);return}
      if(db.version!==1||!Array.isArray(db.records)||db.records.length>100000)throw Error('无法识别的拾墨备份');
      const ids=new Map(db.records.map(r=>[r.id,uuid()]));
      if(ids.size!==db.records.length)throw Error('备份内含重复编号');
      imports=db.records.map(r=>{
        if(!Object.hasOwn(kinds,r.type)||!kinds[r.type][2]||!['title','tag','body','id','bookId'].every(k=>typeof r[k]==='string')||
        !['order','updated','created'].every(k=>Number.isFinite(r[k]))||!['deleted','archived','pinned'].every(k=>typeof r[k]==='boolean'))throw Error('记录格式不正确');
        const {title,body,tag,created,updated,deleted,pinned,archived,order,meta}=r;
        let nextMeta=meta;
        if(meta&&typeof meta==='object'){
          nextMeta=JSON.parse(JSON.stringify(meta));
          const mapId=v=>ids.get(v)||v;
          for(const k of ['worldId','volumeId','chapterId','fromRoleId','toRoleId','plantedChapterId','targetChapterId','resolvedChapterId'])if(nextMeta[k])nextMeta[k]=mapId(nextMeta[k]);
          if(Array.isArray(nextMeta.roleIds))nextMeta.roleIds=nextMeta.roleIds.map(mapId);
          if(Array.isArray(nextMeta.clues))nextMeta.clues.forEach(c=>{if(c?.chapterId)c.chapterId=mapId(c.chapterId)});
          if(Array.isArray(nextMeta.nodes))nextMeta.nodes.forEach(n=>{if(n?.refId)n.refId=mapId(n.refId)});
          if(Array.isArray(nextMeta.beats))nextMeta.beats.forEach(b=>{
            if(!b)return;
            if(b.sceneId)b.sceneId=mapId(b.sceneId);
            if(Array.isArray(b.roleIds))b.roleIds=b.roleIds.map(mapId);
            if(Array.isArray(b.foreshadowIds))b.foreshadowIds=b.foreshadowIds.map(mapId);
          });
        }
        return newRow(r.type,{title,body,tag,created,updated,deleted,pinned,archived,order,id:ids.get(r.id),bookId:ids.get(r.bookId)||'',...(nextMeta!==undefined?{meta:nextMeta}:{})});
      });
      pop('导入备份',`<p>将新增 ${imports.length} 条记录，已有书稿不会被替换。重复导入会创建多份副本。</p>${btn('importOK','确认导入','Upload','solid wide')}`);
    }else{
      go('chapter');start('chapter',null,s,name.replace(/\.(txt|md)$/i,'')||'导入章节');
    }
  }catch(e){toast('导入失败，请检查文件格式')}
};


async function act(a,d){
  if(window.InkStudio&&InkStudio.handleAction(a,d))return;
  const r=find(d);
  switch(a){
    case 'searchAll':return searchLibrary();
    case 'moreHits':return showMatches(Number(d));
    case 'jump':return jumpToMatch(r);
    case 'copyMcp':return copyMcp(d);
    case 'newSnapshot':case 'restoreSnapshot':return snapshotPrompt(d);
    case 'refreshSnapshots':case 'snapshotPage':return loadSnapshots(Number(d));
    case 'saveSnapshot':return saveSnapshot(d);
    case 'nav':return go(d);
    case 'more':return pop('创作工坊与资料',`<div class="choices">${['canvas','role','relgraph','foreshadow','lore','event','trash'].map(p=>btn('nav',kinds[p][0],kinds[p][1],'choice',p)).join('')}${btn('st_univs','跨书共享世界观','Earth','choice')}${btn('books','管理作品','LibraryBig','choice')}</div>`);
    case 'close':return closePop();
    case 'books':return bookMenu();
    case 'newbook':pendingText=null;return bookForm();
    case 'bookedit':return bookForm(d);
    case 'savebook':{
      const title=$('#name').value.trim();if(!title)return toast('请先输入作品名称');
      const row=r?revise(r,{title}):newRow('book',{title});
      update([row]);setBook(row.id);go(afterBook||'chapter');
      if(afterBook){const {body,title,from}=pendingText||{};start(afterBook,from,body,title);pendingText=null;afterBook=''}
      return;
    }
    case 'switch':setBook(d);return go(['trash','sync'].includes(page)?'idea':page);
    case 'tag':ls.tag=ls.tag===d?'':d;document.querySelectorAll('[data-a="tag"]').forEach(b=>b.classList.toggle('chosen',b.dataset.id===ls.tag));return;
    case 'capture':{
      const body=$('#quick').value.trim();if(!body){$('#quick').focus();return toast('先写点什么吧')}
      const idea=newRow('idea',{body,tag:ls.tag||''});
      update([idea]);
      if(isPhone&&savingErr){
        pending.delete(idea.id);items=items.filter(x=>x.id!==idea.id);cache();
        toast('保存失败，已保留输入。请检查手机剩余空间后重试');return;
      }
      ls.draft='';ls.tag='';query='';filter='';render();if(!savingErr)toast('已记下这条灵感');return;
    }
    case 'filt':filter=filter===d?'':d;archived=false;return render();
    case 'recent':case 'arch':archived=a==='arch';filter='';query='';return render();
    case 'new':return start(d);
    case 'edit':return openEditor(r);
    case 'actions':return actions(r);
    case 'back':case 'done':return finish(a==='done');
    case 'mdmode':return applyMdMode(d);
    case 'textsize':ls.size=({16:18,18:21,21:24,24:16})[ls.size||18]||18;$('#body').style.fontSize=ls.size+'px';if($('#mdPreview'))$('#mdPreview').style.fontSize=ls.size+'px';return;
    case 'pin':update([revise(r,{pinned:!r.pinned})]);return render();
    case 'archive':update([revise(r,{archived:!r.archived})]);closePop();return render();
    case 'convert':{const [id,t]=d.split('|');const src=find(id);setBook(src.bookId);if(t==='foreshadow'){const bId=src.bookId||books()[0]?.id||'';if(!bId)return toast('请先创建一部作品');update([newRow('foreshadow',{bookId:bId,title:src.title||src.body.trim().slice(0,36),body:src.body,tag:src.tag||'主线',meta:{status:'planted',importance:'normal',clues:[]}})]);go('foreshadow');return toast('已复制为伏笔')}go(t);return start(t,src)}
    case 'delete':return pop('移入回收站',`<p>${r.type==='book'?'这部作品及所属内容会暂时隐藏，恢复作品后可再次查看。':'之后可以在回收站恢复。'}</p>${btn('trash','确认移入','Trash2','solid wide',d)}`);
    case 'trash':case 'restore':update([revise(r,{deleted:a==='trash'})]);if(r.type==='book'&&selected===r.id)setBook('');closePop();render();return toast(a==='trash'?'已移入回收站':'已恢复');
    case 'preview':return pop(esc(r.title||'预览'),`<div class="md-view trash-md">${window.InkStudio?InkStudio.renderMarkdown(r.body)||'<div class="md-empty">（空内容）</div>':esc(r.body)}</div><div class="row end" style="margin-top:14px">${btn('restore','恢复','RotateCcw','soft',d)}</div>`,'wide-modal');
    case 'sort':return sortMenu();
    case 'up':case 'downrow':{
      const rows=byBook().filter(x=>x.type===page).sort((a,b)=>a.order-b.order);
      const i=rows.indexOf(r), j=i+(a==='up'?-1:1);if(!rows[j])return;
      [rows[i],rows[j]]=[rows[j],rows[i]];
      update(rows.map((x,n)=>revise(x,{order:n+1})));render();return sortMenu();
    }
    case 'lan':
      if(isPhone)return mobile(d,$('#ip')?.value||'');
      if(busy)return;busy=true;
      try{state=await api('lan',{action:d,code:state.code})}catch(e){toast(e.message)}finally{busy=false;drawDevice()}return;
    case 'down':closePop();return exportOne(r);
    case 'exportOne':saveEdit();return exportOne(editorOld);
    case 'backup':return output('拾墨备份-'+day(Date.now(),true)+'.json',JSON.stringify({version:1,records:items}));
    case 'compile':if(!books().length)return toast('先创建一部作品');return pop('导出作品',`<label class="field">选择作品<select id="pick">${options(selected,false)}</select></label>${btn('compileOK','导出全文 TXT','Download','solid wide')}`);
    case 'compileOK':{
      const book=find($('#pick').value), rows=items.filter(x=>!x.deleted&&x.type==='chapter'&&x.bookId===book.id).sort((a,b)=>a.order-b.order);
      if(!rows.length)return toast('还没有可导出的章节');
      const scAll=items.filter(x=>!x.deleted&&x.type==='scene'&&x.bookId===book.id).sort((a,b)=>a.order-b.order);
      const byCh=new Map();for(const s of scAll){const k=s.meta?.chapterId||'';if(!byCh.has(k))byCh.set(k,[]);byCh.get(k).push(s)}
      let s=book.title,lastTag='';
      for(const x of rows){
        if(x.tag&&x.tag!==lastTag)s+='\n\n'+x.tag;lastTag=x.tag;
        s+='\n\n'+x.title;
        const chSc=byCh.get(x.id)||[];
        if(x.body||!chSc.length)s+='\n\n'+x.body;
        for(const sc of chSc)if(sc.body)s+='\n\n'+sc.body;
      }
      closePop();return output(book.title+'.txt',s);
    }
    case 'import':if(isPhone)InkDeskBridge.importFile();else $('#importer').click();return;
    case 'importOK':if(imports){update(imports);imports=null;setBook('');go('idea');if(!savingErr)toast('已导入备份副本')}return;
  }
}
document.addEventListener('pointerdown',e=>{
  const t=e.target.closest?.('button, .link-btn');
  if(!t||t.disabled)return;
  t.classList.add('is-pressed');
  const clear=()=>t.classList.remove('is-pressed');
  setTimeout(clear,220);
  t.addEventListener('pointerup',clear,{once:true});
  t.addEventListener('pointercancel',clear,{once:true});
},{passive:true});
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-a]');
  if(b)act(b.dataset.a,b.dataset.id||'').catch(err=>toast('未能完成操作，'+err.message));
  if(e.target===$('#overlay'))closePop();
});
document.addEventListener('dblclick',e=>{
  if(e.target.closest?.('#mdPreview')&&mdMode==='preview')applyMdMode('edit');
});
document.addEventListener('input',e=>{
  const id=e.target.id;
  if(id==='q'){query=e.target.value;if(page==='foreshadow'&&window.InkStudio){const el=$('#list');if(el)el.outerHTML=InkStudio.renderForeshadowList()}else if($('#list'))$('#list').innerHTML=viewList()}
  if(id==='libraryQuery')showMatches();
  if(id==='quick'){try{ls.draft=e.target.value}catch{toast('草稿过长，请点记下')}}
  if(['owner','body','detail','title','scEdPov','scEdLoc','scEdSt','scEdConf'].includes(id)){
    const wc=words($('#body').value);
    if($('#words'))$('#words').textContent=wc+' 字';
    if(id==='body'&&mdMode!=='edit')renderMdPreview();
    if(id==='body'&&window.InkStudio?.updateOutlineLiveWords)InkStudio.updateOutlineLiveWords(editorOld,wc);
    if($('#hint'))$('#hint').textContent='正在编辑…';clearTimeout(timer);timer=setTimeout(()=>saveEdit(),420);
  }
});
$('#importer').onchange=async e=>{
  const f=e.target.files[0];if(!f)return;
  if(f.size>48*1024*1024)toast('文件大于 48 MB');else window.importInk(await f.text(),f.name);e.target.value='';
};
if($('#imgPicker'))$('#imgPicker').onchange=e=>{
  const f=e.target.files[0];e.target.value='';
  if(!f)return;
  if(f.size>12*1024*1024){toast('图片大于 12 MB，请先适当裁剪');return}
  const reader=new FileReader();
  reader.onload=()=>{if(window.InkStudio)InkStudio.handlePickedImage(reader.result,f.name)};
  reader.onerror=()=>toast('读取图片失败');
  reader.readAsDataURL(f);
};
window.imagePicked=dataUrl=>{if(window.InkStudio)InkStudio.handlePickedImage(dataUrl)};
window.backInk=()=>{
  if(!$('#overlay').hidden){closePop();return true}
  if(editing){finish();return true}
  if(page!=='idea'||archived||query||filter){go('idea');return true}
  return false;
};
window.quickInk=()=>{go('idea');$('#quick').focus()};
window.sharedText=s=>{ls.draft=[ls.draft,s].filter(Boolean).join('\n');quickInk()};
window.wakeInk=()=>{
  if(isPhone&&!posting&&!pending.size){
    const before=stamp;refreshRows(JSON.parse(InkDeskBridge.load()));if(!editing&&before!==stamp)render();
  }
  lastTry=0;poll();
};
window.pauseInk=()=>{if(window.InkStudio?.flushOutlineSave)InkStudio.flushOutlineSave();if(window.InkStudio?.flushCompareSave)InkStudio.flushCompareSave();saveEdit();flush()};
document.addEventListener('visibilitychange',()=>document.hidden?pauseInk():wakeInk());
window.addEventListener('pagehide',pauseInk);
document.addEventListener('keydown',e=>{
  if(e.isComposing)return;
  if(e.key==='Escape')backInk();
  if(e.key==='Enter'&&e.target.id==='snapshotName'){e.preventDefault();$('#modal [data-a=saveSnapshot]')?.click()}
  if(e.key==='Enter'&&e.target.id==='libraryQuery'){e.preventDefault();$('#libraryResults .hit')?.click()}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'&&!editing&&$('#overlay').hidden){e.preventDefault();searchLibrary()}
  if(e.key==='Enter'&&e.target.id==='name'){e.preventDefault();$('#modal [data-a=savebook]').click()}
  if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&e.target.id==='quick'){e.preventDefault();act('capture','')}
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();pauseInk();saveHint()}
});
(async()=>{
  try{
    if(window.InkStudio)InkStudio.init({
      isPhone,
      getItems:()=>items,getSelected:()=>selected,getPage:()=>page,getQuery:()=>query,getEditing:()=>editing,getState:()=>state,
      find,books,active,words,when,esc,icon,btn,ib,uuid,newRow,revise,update,
      pop,closePop,toast,openEditor,saveEdit,syncEditorOld:r=>{if(editing===r.id)editorOld=r},
      setEditorBody:r=>{
        if(editing!==r.id)return;
        blank=null;editorOld=r;
        const ta=$('#body');if(ta)ta.value=r.body;
        const wc=words(r.body);
        if($('#words'))$('#words').textContent=wc+' 字';
        if(mdMode!=='edit')renderMdPreview();
        saveHint();
        if(window.InkStudio?.updateOutlineLiveWords)InkStudio.updateOutlineLiveWords(r,wc);
      },
      render,drawSync:drawDevice,go,output,start,kinds,setBook,
      checkUpdate,setUpdateConfig,downloadUpdate,ghSyncConfig,ghSyncTest,ghSyncRun,ghSyncHistory
    });
    if(ls.recover)pending=new Map(JSON.parse(ls.recover).map(x=>[x.id,x]));
    if(isPhone){
      state=JSON.parse(InkDeskBridge.state());
      if(InkDeskBridge.updateState){
        state.update=JSON.parse(InkDeskBridge.updateState());
        if(state.update?.autoCheck&&InkDeskBridge.checkUpdate)InkDeskBridge.checkUpdate(false);
      }
      if(InkDeskBridge.ghSyncState){
        state.githubSync=JSON.parse(InkDeskBridge.ghSyncState());
      }
    }
    refreshRows(isPhone?JSON.parse(InkDeskBridge.load()):await api('load'));
    render();flush();setInterval(poll,2400);poll();
  }catch(e){$('#app').innerHTML=`<main><h2>书库暂时无法打开</h2><p>${esc(e.message)}。请保留本机数据，重新启动拾墨。</p></main>`}
})();

