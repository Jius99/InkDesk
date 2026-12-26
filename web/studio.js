'use strict';
// 拾墨创作工坊模块：无限故事画布（JSON Canvas 1.0）、人物关系图、伏笔追踪、跨书共享世界观、卷章场景树。
window.InkStudio = (() => {
  let C = null;
  let treeMode = 'tree'; // 'tree' | 'flat'
  let scopeFilter = 'all'; // 'all' | 'book' | 'shared'
  let collapsedVols = new Set();
  let fsStatus = 'all', fsImp = 'all';
  // 人物关系图视口状态
  const gView = { x: 40, y: 40, z: 1, selectedRole: '', faction: 'all' };
  // 无限画布视口与交互状态
  const cView = { id: '', x: 40, y: 40, z: 1, connectFrom: '', selectedNode: '' };
  let drag = null;
  let edOutlineOpen = false;
  let edOutlineTab = 'read'; // 'read' | 'long' | 'beats'
  let edOutlineTall = false;
  let modalOutlineTab = 'long'; // 'long' | 'beats' (used on narrow screens)
  let modalMdPreview = false;
  let outlineModalChId = '';
  let outSaveTimer = null;
  let dirtyOutline = null;
  let updBusy = false;
  let updBusyTimer = null;
  let ghSyncBusy = '';
  let ghBusyTimer = null;
  let pickingRoleId = '';
  // 正文双版比对（左 GPT / 右 Gemini）状态
  const cmpState = {
    recId: '',
    tab: 'diff', // 'diff' | 'edit' | 'merged'
    onlyDiffs: false,
    mobileLayout: 'split', // 'split' | 'unified'
    picks: {},
    fallback: 'left',
    focusIdx: 0,
    saveTimer: null,
    dirtyRecId: '',
    importOpen: false,
  };

  function setUpdBusy(v) {
    updBusy = !!v;
    clearTimeout(updBusyTimer);
    if (updBusy) updBusyTimer = setTimeout(() => { updBusy = false; C?.drawSync?.(); }, 45000);
  }
  function setGhSyncBusy(mode) {
    ghSyncBusy = mode ? String(mode) : '';
    clearTimeout(ghBusyTimer);
    if (ghSyncBusy) ghBusyTimer = setTimeout(() => { ghSyncBusy = ''; C?.drawSync?.(); }, 60000);
  }

  const OUT_SNIPPETS = [
    ['起', '\n### 【起】开篇切入\n- '],
    ['承', '\n### 【承】推进铺垫\n- '],
    ['转', '\n### 【转】冲突转折\n- '],
    ['合', '\n### 【合】高潮落点\n- '],
    ['伏笔', '\n> 伏笔埋设/回收：'],
    ['钩子', '\n> 章末钩子：'],
  ];

  const IMG_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  const safeImg = u => (typeof u === 'string' && IMG_RE.test(u) && u.length <= 1100000) ? u : '';
  const roleAvatar = r => safeImg(r?.meta?.avatar) || safeImg(r?.meta?.images?.[0]?.dataUrl) || '';

  const PRESETS = {
    '1': { bg: '#fdf0ee', bd: '#d98a7c', tx: '#8f392a', name: '朱红' },
    '2': { bg: '#fdf4e8', bd: '#d9a466', tx: '#8a5520', name: '琥珀' },
    '3': { bg: '#fcf9e6', bd: '#cbb85a', tx: '#726218', name: '杏黄' },
    '4': { bg: '#eef6f0', bd: '#7aa98f', tx: '#1e5b44', name: '松绿' },
    '5': { bg: '#ecf6f7', bd: '#6fa8b0', tx: '#1f5a63', name: '青碧' },
    '6': { bg: '#f4f0fa', bd: '#a28bc4', tx: '#4f3b73', name: '藤紫' },
  };
  const FACTION_COLORS = ['#21644e', '#bf8542', '#3b6ea5', '#a64837', '#6c5295', '#2f7f85', '#7b8a3e', '#9c5273'];
  const FS_STATUS = { planted: ['未回收', 'amber'], hinting: ['推进中', 'teal'], resolved: ['已回收', 'green'], abandoned: ['已废弃', 'muted'] };
  const FS_IMP = { major: '核心主线', normal: '普通', minor: '细节' };
  const SCENE_STATUS = { outline: '大纲', draft: '草稿', revised: '精修', final: '定稿' };

  const safeColor = (v, fallback = '#21644e') => /^#[0-9a-fA-F]{3,8}$/.test(String(v || '').trim()) ? v.trim() : fallback;
  const preset = c => PRESETS[String(c || '4')] || (safeColor(c, '') ? { bg: '#ffffff', bd: safeColor(c), tx: '#202e2b', name: '自定义' } : PRESETS['4']);
  const factionColor = name => {
    if (!name) return FACTION_COLORS[0];
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return FACTION_COLORS[h % FACTION_COLORS.length];
  };

  function worlds() {
    return C.getItems().filter(r => r.type === 'world' && !r.deleted).sort((a, b) => a.created - b.created);
  }
  function activeWorld() {
    const b = C.active();
    if (!b || !b.meta?.worldId) return null;
    return worlds().find(w => w.id === b.meta.worldId) || null;
  }
  function boundBooksOf(worldId) {
    return C.books().filter(b => b.meta?.worldId === worldId);
  }
  function scopeOwnerIds() {
    const sel = C.getSelected();
    if (!sel) {
      const ok = new Set([...C.books().map(b => b.id), ...worlds().map(w => w.id), '']);
      return ok;
    }
    const w = activeWorld();
    if (scopeFilter === 'book' || !w) return new Set([sel]);
    if (scopeFilter === 'shared') return new Set([w.id]);
    return new Set([sel, w.id]);
  }
  function scopedRecords(type) {
    const ids = scopeOwnerIds();
    const sel = C.getSelected();
    return C.getItems().filter(r => !r.deleted && r.type === type && (
      ids.has(r.bookId) || (type === 'canvas' && !r.bookId && (!sel || scopeFilter !== 'book'))
    ));
  }
  function isSharedRecord(r) {
    return !!r.bookId && worlds().some(w => w.id === r.bookId);
  }
  function worldName(id) {
    return worlds().find(w => w.id === id)?.title || '共享世界观';
  }
  function chapterOrSceneLabel(id) {
    const r = C.find(id);
    if (!r || r.deleted) return '';
    if (r.type === 'scene') {
      const ch = C.find(r.meta?.chapterId);
      return (ch ? ch.title + ' / ' : '') + (r.title || '未命名场景');
    }
    return (r.tag ? r.tag + ' · ' : '') + (r.title || '未命名章节');
  }
  function bookTargets() {
    const sel = C.getSelected();
    const chs = C.getItems().filter(r => !r.deleted && r.type === 'chapter' && (!sel || r.bookId === sel)).sort((a, b) => a.order - b.order);
    const scs = C.getItems().filter(r => !r.deleted && r.type === 'scene' && (!sel || r.bookId === sel)).sort((a, b) => a.order - b.order);
    const byCh = new Map();
    for (const s of scs) {
      const k = s.meta?.chapterId || '';
      if (!byCh.has(k)) byCh.set(k, []);
      byCh.get(k).push(s);
    }
    const out = [];
    for (const ch of chs) {
      out.push({ id: ch.id, label: (ch.tag ? '[' + ch.tag + '] ' : '') + (ch.title || '未命名章节') });
      for (const s of (byCh.get(ch.id) || [])) {
        out.push({ id: s.id, label: '  └ 场景：' + (s.title || '未命名场景') });
      }
    }
    return out;
  }

  // ==================== 跨书共享世界观条与弹窗 ====================
  function universeBanner() {
    const b = C.active(), w = activeWorld(), allW = worlds();
    const esc = C.esc;
    if (b && w) {
      const linked = boundBooksOf(w.id).length;
      return `<section class="univ-bar">
        <div class="univ-info">${C.icon('Earth', 17)}<div><b>共享世界观：${esc(w.title)}</b><small>已联动 ${linked} 部作品${w.tag ? ' · ' + esc(w.tag) : ''}</small></div></div>
        <div class="row wrap univ-actions">
          <div class="seg">${[['all', '全部'], ['book', '仅本书'], ['shared', '共享']].map(([k, t]) =>
            `<button type="button" class="${scopeFilter === k ? 'on' : ''}" data-a="st_scope" data-id="${k}">${t}</button>`).join('')}</div>
          ${C.btn('edit', '世界观总纲', 'FileText', 'link', w.id)}
          ${C.btn('st_univs', '管理', 'Settings2', 'soft')}
        </div>
      </section>`;
    }
    return `<section class="univ-bar muted-bar">
      <div class="univ-info">${C.icon('Earth', 17)}<div><b>跨书共享世界观</b><small>${b ? '当前作品尚未绑定共享世界观' : '共 ' + allW.length + ' 个共享世界观，可被多部作品联动复用'}</small></div></div>
      ${C.btn('st_univs', b ? '绑定 / 管理世界观' : '管理共享世界观', 'Share2', 'soft')}
    </section>`;
  }

  function openUniverseManager() {
    const b = C.active(), w = activeWorld(), list = worlds(), esc = C.esc;
    const rows = list.map(u => {
      const linked = boundBooksOf(u.id);
      const isCur = w && w.id === u.id;
      return `<div class="univ-item ${isCur ? 'active' : ''}">
        <div class="grow">
          <b>${esc(u.title)}</b>${u.tag ? `<span class="tag">${esc(u.tag)}</span>` : ''}
          <small>联动作品：${linked.length ? linked.map(x => esc(x.title)).join('、') : '暂无'}</small>
        </div>
        <div class="row">
          ${b ? C.btn('st_bind_univ', isCur ? '解绑' : '绑定本书', isCur ? 'Unlink' : 'Link2', isCur ? 'plain' : 'soft', isCur ? '' : u.id) : ''}
          ${C.ib('edit', '编辑总纲', 'Pencil', u.id)}
          ${C.ib('delete', '移入回收站', 'Trash2', u.id)}
        </div>
      </div>`;
    }).join('');
    C.pop('跨书共享世界观', `
      <p>${b ? `当前作品「${esc(b.title)}」${w ? '已绑定「' + esc(w.title) + '」' : '暂未绑定共享世界观'}。绑定后，世界观下的设定、人物、关系图、时间线、伏笔与画布会跨书同步呈现。` : '创建共享世界观后，可在各部作品中绑定同一个宇宙，实现跨书设定与人物复用。'}</p>
      <div class="univ-list">${rows || '<div class="empty-mini">还没有共享世界观，在下方新建一个吧。</div>'}</div>
      <div class="univ-new">
        <label class="field">新建共享世界观<input id="univName" maxlength="120" placeholder="例如：九州纪元 / 旧城异闻宇宙"></label>
        <label class="field">题材标签（可选）<input id="univTag" maxlength="80" placeholder="例如：东方玄幻 / 都市奇幻"></label>
        ${C.btn('st_create_univ', b ? '创建并绑定到当前作品' : '创建共享世界观', 'Plus', 'solid wide')}
      </div>`, 'wide-modal');
  }

  // ==================== 1. 卷章场景树 ====================
  function renderStoryTree() {
    const esc = C.esc, sel = C.getSelected(), q = C.getQuery().trim().toLowerCase();
    const allChapters = C.getItems().filter(r => !r.deleted && r.type === 'chapter' && (!sel || r.bookId === sel) && (!r.bookId || !C.find(r.bookId)?.deleted))
      .sort((a, b) => a.order - b.order);
    const allVolumes = C.getItems().filter(r => !r.deleted && r.type === 'volume' && (!sel || r.bookId === sel) && (!r.bookId || !C.find(r.bookId)?.deleted))
      .sort((a, b) => a.order - b.order);
    const allScenes = C.getItems().filter(r => !r.deleted && r.type === 'scene' && (!sel || r.bookId === sel) && (!r.bookId || !C.find(r.bookId)?.deleted))
      .sort((a, b) => a.order - b.order);

    const scenesByCh = new Map();
    for (const s of allScenes) {
      const k = s.meta?.chapterId || '';
      if (!scenesByCh.has(k)) scenesByCh.set(k, []);
      scenesByCh.get(k).push(s);
    }

    const matchText = r => {
      if (!q) return true;
      const beatTxt = Array.isArray(r.meta?.beats) ? r.meta.beats.map(b => [b.title, b.summary, b.pov, b.location].join(' ')).join(' ') : '';
      return [r.title, r.body, r.tag, r.meta?.pov, r.meta?.location, r.meta?.goal, r.meta?.summary, r.meta?.hook, r.meta?.outlineMarkdown, beatTxt, C.find(r.bookId)?.title].join(' ').toLowerCase().includes(q);
    };

    // Build volume buckets
    const buckets = [];
    const byKey = new Map();
    for (const v of allVolumes) {
      const key = (sel ? '' : v.bookId + '|') + v.title;
      const bkt = { id: v.id, key: 'v:' + v.id, title: v.title, tag: v.tag, synopsis: v.body, explicit: v, chapters: [] };
      buckets.push(bkt);
      byKey.set(key, bkt);
    }
    const ungrouped = [];
    for (const ch of allChapters) {
      const chScenes = (scenesByCh.get(ch.id) || []).filter(matchText);
      if (!matchText(ch) && !chScenes.length) continue;
      const explicitById = ch.meta?.volumeId ? buckets.find(v => v.id === ch.meta.volumeId) : null;
      const item = { ch, scenes: q ? chScenes : (scenesByCh.get(ch.id) || []) };
      if (explicitById) explicitById.chapters.push(item);
      else if (ch.tag) {
        const key = (sel ? '' : ch.bookId + '|') + ch.tag;
        let bkt = byKey.get(key);
        if (!bkt) {
          bkt = { id: null, key: 't:' + key, title: ch.tag, tag: '', synopsis: '', explicit: null, chapters: [] };
          byKey.set(key, bkt);
          buckets.push(bkt);
        }
        bkt.chapters.push(item);
      } else {
        ungrouped.push(item);
      }
    }
    const visibleBuckets = q ? buckets.filter(b => b.chapters.length || (b.explicit && matchText(b.explicit))) : buckets;
    if (!visibleBuckets.length && !ungrouped.length) {
      return `<div class="empty">${C.icon(q ? 'Search' : 'FolderTree', 30)}<b>${q ? '没有找到匹配的卷、章或场景' : '还没有分卷和章节'}</b>
        <span>${q ? '换个关键词试试' : '点上方「新建分卷」规划卷纲，或「新建章节」直接动笔，每章下还可拆分为多个场景。'}</span></div>`;
    }

    const renderChapterNode = ({ ch, scenes }, seq) => {
      const ownW = C.words(ch.body), scW = scenes.reduce((n, s) => n + C.words(s.body), 0), totW = ownW + scW;
      const cm = ch.meta || {}, beats = Array.isArray(cm.beats) ? cm.beats : [];
      const doneBeats = beats.filter(b => b.done).length;
      const hasOutline = !!(cm.summary || cm.goal || cm.hook || cm.outlineMarkdown || beats.length || cm.targetWords);
      const outlineStrip = hasOutline ? `<button type="button" class="ch-outline-strip" data-a="st_ch_outline" data-id="${esc(ch.id)}">
        <span class="badge badge-teal">细纲${beats.length ? ` ${doneBeats}/${beats.length} 节拍` : ''}</span>
        ${cm.targetWords ? `<span class="pill">${totW.toLocaleString()} / ${Number(cm.targetWords).toLocaleString()} 字</span>` : ''}
        <span class="ch-outline-txt">${esc(cm.summary || cm.goal || cm.hook || (beats[0]?.title || '查看章节细纲'))}</span>
      </button>` : '';
      const sceneRows = scenes.map((s, si) => {
        const st = SCENE_STATUS[s.meta?.status || 'draft'] || '草稿';
        return `<div class="tree-scene" data-scene-id="${esc(s.id)}">
          <span class="scene-idx">${si + 1}</span>
          <button type="button" class="scene-main" data-a="edit" data-id="${esc(s.id)}">
            <b>${esc(s.title || '未命名场景')}</b>
            <span class="scene-pills">
              <em class="pill pill-st">${esc(st)}</em>
              ${s.meta?.pov ? `<em class="pill">POV · ${esc(s.meta.pov)}</em>` : ''}
              ${s.meta?.location ? `<em class="pill">${esc(s.meta.location)}</em>` : ''}
              <em class="scene-wc">${C.words(s.body)} 字</em>
            </span>
          </button>
          <div class="scene-ops">
            ${si > 0 ? C.ib('st_scene_up', '上移场景', 'ArrowUp', s.id) : ''}
            ${si < scenes.length - 1 ? C.ib('st_scene_down', '下移场景', 'ChevronDown', s.id) : ''}
            ${C.ib('delete', '删除场景', 'Trash2', s.id)}
          </div>
        </div>`;
      }).join('');
      return `<article class="entry tree-ch">
        <div class="meta">
          <b class="seq">${String(seq + 1).padStart(2, '0')}</b>
          ${ch.tag ? `<span class="tag">${esc(ch.tag)}</span>` : ''}
          ${C.when(ch.updated)}
          ${ch.bookId && !sel ? `<span class="owner">${esc(C.find(ch.bookId)?.title || '')}</span>` : ''}
          <div class="grow"></div>
          <div class="meta-ops">
            ${C.btn('st_ch_outline', '细纲', 'List', 'link', ch.id)}
            ${C.btn('st_new_scene', '加场景', 'Plus', 'link', ch.id)}
            ${C.ib('actions', '更多操作', 'Ellipsis', ch.id)}
          </div>
        </div>
        <button class="snippet" data-a="edit" data-id="${esc(ch.id)}">
          <b>${esc(ch.title || '未命名章节')}</b>
          ${ch.body ? `<div class="md-view md-card">${renderMarkdown(ch.body, { compact: true, maxLen: 260 })}</div>` : (scenes.length ? `<span>包含 ${scenes.length} 个场景</span>` : '<span></span>')}
        </button>
        ${outlineStrip}
        <div class="count">${totW.toLocaleString()} 字${scenes.length ? ` · ${scenes.length} 个场景` : ''}</div>
        ${scenes.length ? `<div class="tree-scenes">${sceneRows}</div>` : ''}
      </article>`;
    };

    let chIndex = 0;
    const parts = visibleBuckets.map(v => {
      const closed = collapsedVols.has(v.key);
      const volWords = v.chapters.reduce((n, x) => n + C.words(x.ch.body) + x.scenes.reduce((m, s) => m + C.words(s.body), 0), 0);
      const volScenes = v.chapters.reduce((n, x) => n + x.scenes.length, 0);
      const bodyHtml = closed ? '' : `<div class="tree-vol-body">
        ${v.synopsis ? `<div class="vol-synopsis md-view md-card">${renderMarkdown(v.synopsis, { compact: true, maxLen: 240 })}</div>` : ''}
        ${v.chapters.length ? v.chapters.map(item => renderChapterNode(item, chIndex++)).join('') : '<div class="empty-mini">本卷暂无章节，点右侧「+ 新章」开始写作。</div>'}
      </div>`;
      return `<section class="tree-vol ${closed ? 'closed' : ''}">
        <div class="tree-vol-head">
          <button type="button" class="vol-toggle" data-a="st_vol_toggle" data-id="${esc(v.key)}">
            ${C.icon(closed ? 'ChevronRight' : 'ChevronDown', 16)}
            ${C.icon('FolderOpen', 17)}
            <strong>${esc(v.title)}</strong>
            ${v.tag ? `<span class="tag">${esc(v.tag)}</span>` : ''}
          </button>
          <span class="vol-stat">${v.chapters.length} 章${volScenes ? ' · ' + volScenes + ' 场景' : ''} · ${volWords.toLocaleString()} 字</span>
          <div class="row vol-ops">
            ${C.btn('st_vol_add_ch', '新章', 'Plus', 'link', v.title)}
            ${v.id ? C.ib('edit', '编辑卷纲', 'Pencil', v.id) + C.ib('delete', '删除分卷', 'Trash2', v.id) : ''}
          </div>
        </div>
        ${bodyHtml}
      </section>`;
    });

    if (ungrouped.length) {
      const uWords = ungrouped.reduce((n, x) => n + C.words(x.ch.body) + x.scenes.reduce((m, s) => m + C.words(s.body), 0), 0);
      parts.push(`<section class="tree-vol">
        <div class="tree-vol-head">
          <div class="vol-toggle">${C.icon('BookOpen', 16)}<strong>未分卷章节</strong></div>
          <span class="vol-stat">${ungrouped.length} 章 · ${uWords.toLocaleString()} 字</span>
        </div>
        <div class="tree-vol-body">${ungrouped.map(item => renderChapterNode(item, chIndex++)).join('')}</div>
      </section>`);
    }
    return parts.join('');
  }

  function openVolumeModal() {
    if (!C.books().length) return C.toast('请先新建一部作品');
    C.pop('新建分卷', `
      <label class="field">所属作品<select id="volBook">${C.books().map(b => `<option value="${C.esc(b.id)}" ${b.id === C.getSelected() ? 'selected' : ''}>${C.esc(b.title)}</option>`).join('')}</select></label>
      <label class="field">分卷名称<input id="volTitle" maxlength="120" placeholder="例如：第一卷 · 雨夜起风"></label>
      <label class="field">状态/副标题（可选）<input id="volTag" maxlength="80" placeholder="例如：连载中 / 规划中"></label>
      <label class="field">本卷大纲（可选）<textarea id="volBody" class="boxarea" rows="4" placeholder="记下本卷核心主线、冲突与收束点…"></textarea></label>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_save_vol', '创建分卷', 'Check', 'solid')}</div>`);
    document.querySelector('#volTitle').focus();
  }

  function openSceneModal(chapterId) {
    const ch = C.find(chapterId);
    if (!ch || ch.type !== 'chapter') return;
    C.pop('新建场景', `
      <p>添加到章节：<strong>${C.esc(ch.title || '未命名章节')}</strong></p>
      <label class="field">场景标题<input id="scTitle" maxlength="200" placeholder="例如：旧城修车铺初遇"></label>
      <div class="grid2">
        <label class="field">视角人物 (POV)<input id="scPov" maxlength="80" placeholder="如：林北"></label>
        <label class="field">场景地点<input id="scLoc" maxlength="100" placeholder="如：旧城修车铺"></label>
      </div>
      <div class="grid2">
        <label class="field">状态<select id="scStatus">${Object.entries(SCENE_STATUS).map(([k, v]) => `<option value="${k}" ${k === 'draft' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="field">故事时间（可选）<input id="scTime" maxlength="80" placeholder="如：第一夜 23:00"></label>
      </div>
      <label class="field">目标与核心冲突（可选）<input id="scConflict" maxlength="300" placeholder="主角想得到什么，遇到什么阻力？"></label>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_save_scene', '创建并写作', 'Check', 'solid', ch.id)}</div>`);
    document.querySelector('#scTitle').focus();
  }

  // ==================== 2. 伏笔追踪 ====================
  function renderForeshadowList() {
    const esc = C.esc, q = C.getQuery().trim().toLowerCase();
    const all = scopedRecords('foreshadow');
    const list = all.filter(r => {
      const st = r.meta?.status || 'planted', imp = r.meta?.importance || 'normal';
      if (fsStatus !== 'all' && st !== fsStatus) return false;
      if (fsImp !== 'all' && imp !== fsImp) return false;
      if (!q) return true;
      const clueTxt = (r.meta?.clues || []).map(c => c.note).join(' ');
      return [r.title, r.body, r.tag, r.meta?.plantedNote, r.meta?.resolvedNote, clueTxt].join(' ').toLowerCase().includes(q);
    }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);

    return `<div id="list">${!list.length
      ? `<div class="empty">${C.icon('BookmarkCheck', 30)}<b>${q || fsStatus !== 'all' ? '没有匹配的伏笔' : '还没有伏笔记录'}</b>
        <span>记下埋设章节、推进线索与回收计划，防止长篇写作吃设定或遗忘伏笔。</span></div>`
      : list.map(r => {
        const m = r.meta || {}, st = m.status || 'planted', [stLabel, stTone] = FS_STATUS[st] || FS_STATUS.planted;
        const imp = m.importance || 'normal', clues = Array.isArray(m.clues) ? m.clues : [];
        const plantedLabel = m.plantedChapterId ? chapterOrSceneLabel(m.plantedChapterId) : '';
        const targetLabel = m.targetChapterId ? chapterOrSceneLabel(m.targetChapterId) : '';
        const resolvedLabel = m.resolvedChapterId ? chapterOrSceneLabel(m.resolvedChapterId) : '';
        const shared = isSharedRecord(r);
        return `<article class="entry fs-card fs-${stTone}">
          <div class="meta">
            <span class="badge badge-${stTone}">${stLabel}</span>
            <span class="badge badge-imp-${imp}">${FS_IMP[imp] || '普通'}</span>
            ${r.tag ? `<span class="tag">${esc(r.tag)}</span>` : ''}
            ${shared ? `<span class="badge badge-shared">跨书共享 · ${esc(worldName(r.bookId))}</span>` : ''}
            <div class="grow"></div>
            ${C.ib('st_fs_edit', '编辑伏笔', 'Pencil', r.id)}
            ${C.ib('actions', '更多操作', 'Ellipsis', r.id)}
          </div>
          <div class="fs-title"><b>${esc(r.title)}</b></div>
          ${r.body ? `<div class="fs-desc md-view md-card">${renderMarkdown(r.body, { compact: true, maxLen: 320 })}</div>` : ''}
          <div class="fs-links">
            ${plantedLabel ? `<button type="button" class="pill-link" data-a="edit" data-id="${esc(m.plantedChapterId)}">埋设：${esc(plantedLabel)}</button>` : ''}
            ${m.plantedNote ? `<span class="fs-note">「${esc(m.plantedNote)}」</span>` : ''}
            ${targetLabel && st !== 'resolved' ? `<button type="button" class="pill-link" data-a="edit" data-id="${esc(m.targetChapterId)}">计划回收：${esc(targetLabel)}</button>` : ''}
            ${resolvedLabel ? `<button type="button" class="pill-link ok" data-a="edit" data-id="${esc(m.resolvedChapterId)}">已回收于：${esc(resolvedLabel)}</button>` : ''}
            ${m.resolvedNote ? `<span class="fs-note">回收：${esc(m.resolvedNote)}</span>` : ''}
          </div>
          ${clues.length ? `<div class="fs-clues">${clues.map(c => {
            const cl = c.chapterId ? chapterOrSceneLabel(c.chapterId) : '';
            return `<div class="clue-row"><i>•</i><span>${cl ? `<b>[${esc(cl)}]</b> ` : ''}${esc(c.note)}</span></div>`;
          }).join('')}</div>` : ''}
          <div class="row wrap fs-bar">
            ${C.btn('st_fs_clue', '追加线索', 'Plus', 'soft', r.id)}
            ${st !== 'hinting' && st !== 'resolved' ? C.btn('st_fs_quick', '标为推进中', 'ArrowRight', 'plain', r.id + '|hinting') : ''}
            ${st !== 'resolved' ? C.btn('st_fs_quick', '标记已回收', 'Check', 'link', r.id + '|resolved') : C.btn('st_fs_quick', '重新打开', 'RotateCcw', 'plain', r.id + '|planted')}
          </div>
        </article>`;
      }).join('')}</div>`;
  }

  function renderForeshadow() {
    const esc = C.esc;
    const all = scopedRecords('foreshadow');
    const counts = { planted: 0, hinting: 0, resolved: 0, abandoned: 0, majorOpen: 0 };
    for (const r of all) {
      const st = r.meta?.status || 'planted';
      if (Object.hasOwn(counts, st)) counts[st]++;
      if ((st === 'planted' || st === 'hinting') && r.meta?.importance === 'major') counts.majorOpen++;
    }
    const kpi = `<section class="fs-kpis">
      <button type="button" class="kpi ${fsStatus === 'planted' ? 'on' : ''}" data-a="st_fs_st" data-id="${fsStatus === 'planted' ? 'all' : 'planted'}"><b>${counts.planted}</b><span>未回收</span></button>
      <button type="button" class="kpi ${fsStatus === 'hinting' ? 'on' : ''}" data-a="st_fs_st" data-id="${fsStatus === 'hinting' ? 'all' : 'hinting'}"><b>${counts.hinting}</b><span>推进中</span></button>
      <button type="button" class="kpi ${fsStatus === 'resolved' ? 'on' : ''}" data-a="st_fs_st" data-id="${fsStatus === 'resolved' ? 'all' : 'resolved'}"><b>${counts.resolved}</b><span>已回收</span></button>
      <button type="button" class="kpi alert ${fsImp === 'major' ? 'on' : ''}" data-a="st_fs_imp" data-id="${fsImp === 'major' ? 'all' : 'major'}"><b>${counts.majorOpen}</b><span>核心未填</span></button>
    </section>`;

    const filters = `<div class="tools">
      <div class="tags">${[['all', '全部'], ['planted', '未回收'], ['hinting', '推进中'], ['resolved', '已回收'], ['abandoned', '已废弃']].map(([k, t]) =>
        C.btn('st_fs_st', t, '', fsStatus === k ? 'chip chosen' : 'chip', k)).join('')}</div>
      <label class="search">${C.icon('Search', 16)}<input id="q" placeholder="搜索伏笔或线索" value="${esc(C.getQuery())}"></label>
    </div>`;

    return universeBanner() + kpi + filters + renderForeshadowList();
  }

  function openForeshadowModal(id = '') {
    const r = id ? C.find(id) : null;
    if (!r && !C.books().length && !worlds().length) return C.toast('请先创建作品或共享世界观');
    const m = r?.meta || {}, targets = bookTargets(), w = activeWorld(), b = C.active();
    const scopeOpts = [];
    if (b) scopeOpts.push({ id: b.id, label: '当前作品：' + b.title });
    else for (const bk of C.books()) scopeOpts.push({ id: bk.id, label: '作品：' + bk.title });
    if (w) scopeOpts.push({ id: w.id, label: '共享世界观：' + w.title });
    else for (const u of worlds()) scopeOpts.push({ id: u.id, label: '共享世界观：' + u.title });
    const curScope = r ? r.bookId : (b?.id || scopeOpts[0]?.id || '');
    const chSelect = (elId, val) => `<select id="${elId}"><option value="">未关联章节/场景</option>${targets.map(t => `<option value="${C.esc(t.id)}" ${val === t.id ? 'selected' : ''}>${C.esc(t.label)}</option>`).join('')}</select>`;
    C.pop(r ? '编辑伏笔' : '新建伏笔', `
      <label class="field">伏笔标题<input id="fsTitle" maxlength="200" placeholder="例如：老邮局慢了五分钟的挂钟" value="${C.esc(r?.title || '')}"></label>
      <div class="grid2">
        <label class="field">状态<select id="fsStatusIn">${Object.entries(FS_STATUS).map(([k, [v]]) => `<option value="${k}" ${(m.status || 'planted') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="field">重要度<select id="fsImpIn">${Object.entries(FS_IMP).map(([k, v]) => `<option value="${k}" ${(m.importance || 'normal') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="grid2">
        <label class="field">分类标签<input id="fsTag" maxlength="80" placeholder="主线/身世/道具/反转" value="${C.esc(r?.tag || '主线')}"></label>
        <label class="field">归属范围<select id="fsOwner">${scopeOpts.map(o => `<option value="${C.esc(o.id)}" ${curScope === o.id ? 'selected' : ''}>${C.esc(o.label)}</option>`).join('')}</select></label>
      </div>
      <label class="field">埋设章节 / 场景${chSelect('fsPlanted', m.plantedChapterId || '')}</label>
      <label class="field">埋设说明（可选）<input id="fsPlantedNote" maxlength="300" placeholder="怎么埋下的？" value="${C.esc(m.plantedNote || '')}"></label>
      <label class="field">计划 / 实际回收章节${chSelect('fsResolved', m.resolvedChapterId || m.targetChapterId || '')}</label>
      <label class="field">回收说明（可选）<input id="fsResolvedNote" maxlength="300" placeholder="预计或实际如何揭晓？" value="${C.esc(m.resolvedNote || '')}"></label>
      <label class="field">详细备忘<textarea id="fsBody" class="boxarea" rows="3" placeholder="完整伏笔脉络…">${C.esc(r?.body || '')}</textarea></label>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_fs_save', r ? '保存' : '创建伏笔', 'Check', 'solid', r?.id || '')}</div>`, 'wide-modal');
    document.querySelector('#fsTitle').focus();
  }

  function openClueModal(fsId) {
    const r = C.find(fsId);
    if (!r) return;
    const targets = bookTargets();
    C.pop('追加伏笔推进线索', `
      <p>伏笔：<strong>${C.esc(r.title)}</strong></p>
      <label class="field">关联章节 / 场景（可选）<select id="clueCh"><option value="">不关联</option>${targets.map(t => `<option value="${C.esc(t.id)}">${C.esc(t.label)}</option>`).join('')}</select></label>
      <label class="field">线索 / 呼应内容<textarea id="clueNote" class="boxarea" rows="3" placeholder="写下这次呼应或推进了什么信息…"></textarea></label>
      <label class="field">同时更新状态<select id="clueStatus"><option value="">保持当前状态</option><option value="hinting" selected>推进中</option><option value="resolved">已回收</option></select></label>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_fs_clue_save', '记录线索', 'Check', 'solid', r.id)}</div>`);
    document.querySelector('#clueNote').focus();
  }

  // ==================== 3. 人物关系图 ====================
  function graphRolesAndEdges() {
    const roles = scopedRecords('role').sort((a, b) => a.created - b.created);
    const idSet = new Set(roles.map(r => r.id));
    const edges = scopedRecords('relation').filter(e => idSet.has(e.meta?.fromRoleId) && idSet.has(e.meta?.toRoleId));
    return { roles, edges };
  }

  function rolePos(r, i, total) {
    if (Number.isFinite(r.meta?.x) && Number.isFinite(r.meta?.y)) return { x: r.meta.x, y: r.meta.y };
    const rad = Math.max(150, Math.min(340, total * 34));
    const angle = (Math.PI * 2 * i) / Math.max(1, total) - Math.PI / 2;
    return { x: Math.round(360 + Math.cos(angle) * rad), y: Math.round(250 + Math.sin(angle) * rad) };
  }

  function renderRelGraph() {
    const esc = C.esc;
    const { roles, edges } = graphRolesAndEdges();
    const factions = [...new Set(roles.map(r => r.meta?.faction || r.tag).filter(Boolean))];
    const toolbar = `<div class="studio-bar">
      <div class="row wrap">
        ${C.btn('st_rel_new', '添加关系', 'Link2', 'solid')}
        ${C.btn('new', '新建人物', 'Plus', 'soft', 'role')}
        ${C.btn('st_rel_layout', '自动排布', 'LayoutGrid', 'soft')}
        ${C.btn('st_rel_fit', '适应画面', 'Crosshair', 'plain')}
        ${C.btn('st_rel_svg', '导出 SVG', 'Download', 'plain')}
      </div>
      <div class="row zoom-ctl">
        ${C.ib('st_rel_zoom', '缩小', 'ZoomOut', '-')}
        <span class="zoom-val">${Math.round(gView.z * 100)}%</span>
        ${C.ib('st_rel_zoom', '放大', 'ZoomIn', '+')}
      </div>
    </div>`;

    const factionBar = factions.length ? `<div class="tags faction-bar">
      ${C.btn('st_rel_fac', '全部阵营', '', gView.faction === 'all' ? 'chip chosen' : 'chip', 'all')}
      ${factions.map(f => `<button type="button" class="${gView.faction === f ? 'chip chosen' : 'chip'}" data-a="st_rel_fac" data-id="${esc(f)}"><i class="fdot" style="background:${factionColor(f)}"></i>${esc(f)}</button>`).join('')}
    </div>` : '';

    if (!roles.length) {
      return universeBanner() + toolbar + `<div class="empty">${C.icon('GitFork', 30)}<b>还没有人物节点</b>
        <span>先新建 2 位以上人物，或绑定含人物的共享世界观，即可在画布上拖拽连线构建关系网。</span></div>`;
    }

    const posMap = new Map();
    roles.forEach((r, i) => posMap.set(r.id, rolePos(r, i, roles.length)));

    const selRole = gView.selectedRole && posMap.has(gView.selectedRole) ? gView.selectedRole : '';
    const connected = new Set(selRole ? [selRole] : []);
    if (selRole) for (const e of edges) {
      if (e.meta.fromRoleId === selRole) connected.add(e.meta.toRoleId);
      if (e.meta.toRoleId === selRole) connected.add(e.meta.fromRoleId);
    }

    // Group parallel edges between same unordered pair so curves separate cleanly
    const pairCount = new Map(), pairSeen = new Map();
    for (const e of edges) {
      const k = [e.meta.fromRoleId, e.meta.toRoleId].sort().join('|');
      pairCount.set(k, (pairCount.get(k) || 0) + 1);
    }

    const svgEdges = edges.map(e => {
      const a = posMap.get(e.meta.fromRoleId), b = posMap.get(e.meta.toRoleId);
      const k = [e.meta.fromRoleId, e.meta.toRoleId].sort().join('|');
      const total = pairCount.get(k) || 1, idx = pairSeen.get(k) || 0;
      pairSeen.set(k, idx + 1);
      const offset = total === 1 ? 0 : (idx - (total - 1) / 2) * 44;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
      const cx = mx - (dy / len) * offset, cy = my + (dx / len) * offset;
      const lx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x, ly = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
      const col = safeColor(e.meta.color, '#4c7a67');
      const dim = selRole && e.meta.fromRoleId !== selRole && e.meta.toRoleId !== selRole;
      const dir = e.meta.direction || 'forward';
      const dash = e.meta.style === 'dashed' ? 'stroke-dasharray="7 5"' : '';
      const sw = Math.max(1.5, Math.min(4, (e.meta.strength || 3) * 0.75));
      const mEnd = (dir === 'forward' || dir === 'both') ? 'marker-end="url(#rel-arrow)"' : '';
      const mStart = dir === 'both' ? 'marker-start="url(#rel-arrow-rev)"' : '';
      const txt = e.title + (e.meta.stage ? ' · ' + e.meta.stage : '');
      return `<g class="rel-edge ${dim ? 'dim' : ''}" data-edge-id="${esc(e.id)}">
        <path d="M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}" fill="none" stroke="transparent" stroke-width="18" class="edge-hit" data-a="st_rel_edit" data-id="${esc(e.id)}"/>
        <path d="M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}" fill="none" stroke="${col}" stroke-width="${sw}" ${dash} ${mEnd} ${mStart}/>
        <g transform="translate(${lx},${ly})" class="edge-label" data-a="st_rel_edit" data-id="${esc(e.id)}">
          <rect x="${-(Math.min(130, txt.length * 11 + 18) / 2)}" y="-12" width="${Math.min(130, txt.length * 11 + 18)}" height="24" rx="12" fill="#fffefb" stroke="${col}" stroke-width="1"/>
          <text text-anchor="middle" dominant-baseline="central" font-size="12" fill="#202e2b">${esc(txt.slice(0, 12))}</text>
        </g>
      </g>`;
    }).join('');

    const nodeCards = roles.map(r => {
      const p = posMap.get(r.id);
      const fac = r.meta?.faction || r.tag || '';
      const col = safeColor(r.meta?.color, factionColor(fac));
      const relCnt = edges.filter(e => e.meta.fromRoleId === r.id || e.meta.toRoleId === r.id).length;
      const dim = (selRole && !connected.has(r.id)) || (gView.faction !== 'all' && fac !== gView.faction);
      const shared = isSharedRecord(r);
      const av = roleAvatar(r);
      return `<div class="rel-node ${selRole === r.id ? 'selected' : ''} ${dim ? 'dim' : ''}" data-role-id="${esc(r.id)}" style="left:${p.x}px;top:${p.y}px;--nc:${col}">
        <div class="rel-avatar" style="background:${col}">${av ? `<img src="${av}" alt="">` : esc((r.title || '?').slice(0, 1))}</div>
        <div class="rel-meta">
          <b>${esc(r.title || '未命名人物')}</b>
          <small>${esc(fac || '未设阵营')}${shared ? ' · 共享' : ''} · ${relCnt} 关系</small>
        </div>
      </div>`;
    }).join('');

    let inspector = '';
    if (selRole) {
      const sr = C.find(selRole);
      const myEdges = edges.filter(e => e.meta.fromRoleId === selRole || e.meta.toRoleId === selRole);
      inspector = `<section class="graph-inspector">
        <div class="row between wrap">
          <div class="row"><strong>${esc(sr.title)}</strong>${sr.tag ? `<span class="tag">${esc(sr.tag)}</span>` : ''}</div>
          <div class="row wrap">
            ${C.btn('st_rel_new', '由此建关系', 'Link2', 'soft', sr.id)}
            ${C.btn('st_role_style', '阵营与颜色', 'SlidersHorizontal', 'plain', sr.id)}
            ${C.btn('edit', '打开档案', 'Pencil', 'link', sr.id)}
            ${C.ib('st_rel_clear', '取消选中', 'X')}
          </div>
        </div>
        <div class="insp-edges">${myEdges.length ? myEdges.map(e => {
          const otherId = e.meta.fromRoleId === selRole ? e.meta.toRoleId : e.meta.fromRoleId;
          const other = C.find(otherId);
          const arrow = e.meta.direction === 'both' ? '↔' : e.meta.direction === 'none' ? '—' : (e.meta.fromRoleId === selRole ? '→' : '←');
          return `<button type="button" class="chip" data-a="st_rel_edit" data-id="${esc(e.id)}">${arrow} ${esc(other?.title || '?')} · <b>${esc(e.title)}</b>${e.meta.stage ? ' (' + esc(e.meta.stage) + ')' : ''}</button>`;
        }).join('') : '<small>暂无关联人物，点「由此建关系」添加第一条羁绊。</small>'}</div>
      </section>`;
    }

    return universeBanner() + toolbar + factionBar + `
      <div id="relStage" class="stage" data-stage="rel">
        <div class="stage-grid" style="background-position:${gView.x}px ${gView.y}px;background-size:${24 * gView.z}px ${24 * gView.z}px"></div>
        <div class="stage-world" style="transform:translate(${gView.x}px,${gView.y}px) scale(${gView.z})">
          <svg class="stage-svg" width="4000" height="4000" viewBox="-1500 -1500 4000 4000" style="left:-1500px;top:-1500px">
            <defs>
              <marker id="rel-arrow" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#4c7a67"/></marker>
              <marker id="rel-arrow-rev" viewBox="0 0 10 10" refX="-16" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 10 1 L 0 5 L 10 9 z" fill="#4c7a67"/></marker>
            </defs>
            ${svgEdges}
          </svg>
          ${nodeCards}
        </div>
      </div>${inspector}`;
  }

  function openRelationModal(edgeId = '', defaultFrom = '') {
    const e = edgeId ? C.find(edgeId) : null;
    const { roles } = graphRolesAndEdges();
    if (roles.length < 2) return C.toast('至少需要 2 位人物才能建立关系');
    const m = e?.meta || {};
    const fromVal = m.fromRoleId || defaultFrom || roles[0].id;
    const toVal = m.toRoleId || (roles.find(r => r.id !== fromVal)?.id || roles[1].id);
    const opts = val => roles.map(r => `<option value="${C.esc(r.id)}" ${r.id === val ? 'selected' : ''}>${C.esc(r.title)}${isSharedRecord(r) ? '（共享）' : ''}</option>`).join('');
    C.pop(e ? '编辑人物关系' : '添加人物关系', `
      <div class="grid2">
        <label class="field">角色 A<select id="relFrom">${opts(fromVal)}</select></label>
        <label class="field">角色 B<select id="relTo">${opts(toVal)}</select></label>
      </div>
      <div class="grid2">
        <label class="field">关系名称<input id="relLabel" maxlength="80" placeholder="师徒 / 宿敌 / 同盟 / 暗恋" value="${C.esc(e?.title || '')}"></label>
        <label class="field">关系分类<input id="relTag" maxlength="60" placeholder="亲情 / 阵营 / 敌对 / 情感" value="${C.esc(e?.tag || '关系')}"></label>
      </div>
      <div class="grid3">
        <label class="field">方向<select id="relDir">
          <option value="forward" ${(m.direction || 'forward') === 'forward' ? 'selected' : ''}>A → B</option>
          <option value="both" ${m.direction === 'both' ? 'selected' : ''}>A ↔ B</option>
          <option value="none" ${m.direction === 'none' ? 'selected' : ''}>无箭头</option>
        </select></label>
        <label class="field">线型<select id="relStyle">
          <option value="solid" ${(m.style || 'solid') === 'solid' ? 'selected' : ''}>实线</option>
          <option value="dashed" ${m.style === 'dashed' ? 'selected' : ''}>虚线</option>
        </select></label>
        <label class="field">颜色<input id="relColor" type="color" value="${safeColor(m.color, '#21644e')}"></label>
      </div>
      <div class="grid2">
        <label class="field">生效阶段（可选）<input id="relStageIn" maxlength="60" placeholder="例如：第一卷 / 决裂后" value="${C.esc(m.stage || '')}"></label>
        <label class="field">羁绊强度 (1-5)<input id="relStr" type="number" min="1" max="5" value="${m.strength || 3}"></label>
      </div>
      <label class="field">关系说明<textarea id="relNote" class="boxarea" rows="3" placeholder="记录渊源、利益与转折…">${C.esc(e?.body || '')}</textarea></label>
      <div class="row end">${e ? C.btn('delete', '删除', 'Trash2', 'danger', e.id) : ''}${C.btn('close', '取消', '', 'plain')}${C.btn('st_rel_save', e ? '保存' : '创建关系', 'Check', 'solid', e?.id || '')}</div>`, 'wide-modal');
    document.querySelector('#relLabel').focus();
  }

  function openRoleStyleModal(roleId) {
    const r = C.find(roleId);
    if (!r) return;
    const fac = r.meta?.faction || r.tag || '';
    const col = safeColor(r.meta?.color, factionColor(fac));
    C.pop('人物阵营与颜色', `
      <p>人物：<strong>${C.esc(r.title)}</strong></p>
      <label class="field">阵营 / 分组名<input id="rsFaction" maxlength="80" placeholder="如：旧城巡夜人 / 银钟商会" value="${C.esc(fac)}"></label>
      <label class="field">节点颜色<input id="rsColor" type="color" value="${col}"></label>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_role_style_save', '保存', 'Check', 'solid', r.id)}</div>`);
  }

  function exportRelSvg() {
    const { roles, edges } = graphRolesAndEdges();
    if (!roles.length) return C.toast('暂无人物可导出');
    const esc = C.esc;
    const pts = roles.map((r, i) => ({ r, ...rolePos(r, i, roles.length) }));
    const minX = Math.min(...pts.map(p => p.x)) - 140, minY = Math.min(...pts.map(p => p.y)) - 100;
    const maxX = Math.max(...pts.map(p => p.x)) + 140, maxY = Math.max(...pts.map(p => p.y)) + 100;
    const pos = new Map(pts.map(p => [p.r.id, p]));
    const eSvg = edges.map(e => {
      const a = pos.get(e.meta.fromRoleId), b = pos.get(e.meta.toRoleId);
      const col = safeColor(e.meta.color, '#4c7a67');
      return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${col}" stroke-width="2" ${e.meta.style === 'dashed' ? 'stroke-dasharray="6 4"' : ''}/>` +
        `<text x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 6}" text-anchor="middle" font-size="12" fill="#202e2b">${esc(e.title)}</text>`;
    }).join('');
    const nSvg = pts.map(({ r, x, y }) => {
      const col = safeColor(r.meta?.color, factionColor(r.meta?.faction || r.tag));
      return `<g transform="translate(${x},${y})"><rect x="-72" y="-26" width="144" height="52" rx="14" fill="#ffffff" stroke="${col}" stroke-width="2"/>` +
        `<text y="-2" text-anchor="middle" font-size="14" font-weight="600" fill="#202e2b">${esc(r.title)}</text>` +
        `<text y="16" text-anchor="middle" font-size="11" fill="#657570">${esc(r.meta?.faction || r.tag || '')}</text></g>`;
    }).join('');
    const svg = `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${maxX - minX} ${maxY - minY}" style="background:#f7f8f4;font-family:sans-serif">${eSvg}${nSvg}</svg>`;
    C.output((C.active()?.title || '拾墨') + '-人物关系图.svg', svg);
  }

  // ==================== 4. 无限故事画布 (JSON Canvas 1.0) ====================
  function canvasList() {
    return scopedRecords('canvas').sort((a, b) => b.updated - a.updated);
  }
  function activeCanvas() {
    const list = canvasList();
    if (!list.length) return null;
    const found = list.find(c => c.id === cView.id);
    if (found) return found;
    cView.id = list[0].id;
    return list[0];
  }
  function getCanvasData(c) {
    const m = c?.meta && typeof c.meta === 'object' ? c.meta : {};
    return { version: '1.0', nodes: Array.isArray(m.nodes) ? m.nodes : [], edges: Array.isArray(m.edges) ? m.edges : [] };
  }
  function saveCanvasData(c, nodes, edges) {
    C.update([C.revise(c, { meta: { version: '1.0', nodes, edges } })]);
  }
  function anchorPt(n, side) {
    const x = n.x || 0, y = n.y || 0, w = n.width || 240, h = n.height || 130;
    if (side === 'top') return { x: x + w / 2, y };
    if (side === 'bottom') return { x: x + w / 2, y: y + h };
    if (side === 'left') return { x, y: y + h / 2 };
    return { x: x + w, y: y + h / 2 };
  }
  function autoSides(a, b) {
    const ax = a.x + a.width / 2, ay = a.y + a.height / 2, bx = b.x + b.width / 2, by = b.y + b.height / 2;
    const dx = bx - ax, dy = by - ay;
    if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
    return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
  }

  function renderCanvas() {
    const esc = C.esc, list = canvasList(), cur = activeCanvas();
    const topBar = `<div class="studio-bar">
      <div class="row wrap">
        ${list.length ? `<select id="canvasPick" class="pick-sel" aria-label="切换画布">${list.map(c =>
          `<option value="${esc(c.id)}" ${c.id === cur?.id ? 'selected' : ''}>${esc(c.title)}${isSharedRecord(c) ? '（共享）' : ''}</option>`).join('')}</select>` : ''}
        ${C.btn('st_cv_new', '新建画布', 'Plus', 'solid')}
        ${cur ? C.ib('st_cv_rename', '重命名画布', 'Pencil', cur.id) + C.ib('delete', '删除画布', 'Trash2', cur.id) : ''}
        ${cur ? C.btn('st_cv_export', '导出 .canvas', 'Download', 'plain') : ''}
        ${C.btn('import', '导入 .canvas', 'Upload', 'plain')}
      </div>
      ${cur ? `<div class="row zoom-ctl">
        ${C.ib('st_cv_zoom', '缩小', 'ZoomOut', '-')}
        <span class="zoom-val">${Math.round(cView.z * 100)}%</span>
        ${C.ib('st_cv_zoom', '放大', 'ZoomIn', '+')}
      </div>` : ''}
    </div>`;

    if (!cur) {
      return universeBanner() + topBar + `<div class="empty">${C.icon('LayoutGrid', 30)}<b>还没有无限故事画布</b>
        <span>新建一张故事画布，自由拖拽剧情便签、分组框、关联章节/角色/伏笔卡片并绘制因果连线，兼容 JSON Canvas 1.0。</span></div>`;
    }

    const { nodes, edges } = getCanvasData(cur);
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const actionBar = `<div class="studio-subbar">
      <div class="row wrap">
        ${C.btn('st_cv_add_text', '文本卡', 'Plus', 'soft')}
        ${C.btn('st_cv_add_group', '分组框', 'FolderPlus', 'soft')}
        ${C.btn('st_cv_add_ref', '引用书库', 'BookMarked', 'soft')}
        ${C.btn('st_cv_connect_mode', cView.connectFrom ? '取消连线' : '连线', 'Link2', cView.connectFrom ? 'solid' : 'plain')}
        ${C.btn('st_cv_layout', '自动整理', 'LayoutGrid', 'plain')}
        ${C.btn('st_cv_fit', '适应画面', 'Crosshair', 'plain')}
      </div>
      <small class="cv-hint">${cView.connectFrom ? (cView.connectFrom === '__pick__' ? '点击起点卡片，再点终点卡片连线' : '请点击终点卡片完成连线') : `${nodes.length} 节点 · ${edges.length} 连线 · 拖空白平移`}</small>
    </div>`;

    const svgEdges = edges.map(e => {
      const a = nodeMap.get(e.fromNode), b = nodeMap.get(e.toNode);
      if (!a || !b) return '';
      const [fs, ts] = [e.fromSide, e.toSide];
      const p1 = anchorPt(a, fs || autoSides(a, b)[0]), p2 = anchorPt(b, ts || autoSides(a, b)[1]);
      const d = Math.max(40, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.35);
      const cp = (p, side) => side === 'left' ? [p.x - d, p.y] : side === 'right' ? [p.x + d, p.y] : side === 'top' ? [p.x, p.y - d] : [p.x, p.y + d];
      const [c1x, c1y] = cp(p1, fs || 'right'), [c2x, c2y] = cp(p2, ts || 'left');
      const lx = (p1.x + c1x + c2x + p2.x) / 4, ly = (p1.y + c1y + c2y + p2.y) / 4;
      const col = preset(e.color).bd;
      const mEnd = e.toEnd !== 'none' ? 'marker-end="url(#cv-arrow)"' : '';
      const mStart = e.fromEnd === 'arrow' ? 'marker-start="url(#cv-arrow-rev)"' : '';
      return `<g class="cv-edge">
        <path d="M ${p1.x} ${p1.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}" fill="none" stroke="transparent" stroke-width="18" class="edge-hit" data-a="st_cv_edit_edge" data-id="${esc(e.id)}"/>
        <path d="M ${p1.x} ${p1.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}" fill="none" stroke="${col}" stroke-width="2.2" ${mEnd} ${mStart}/>
        ${e.label ? `<g transform="translate(${lx},${ly})" class="edge-label" data-a="st_cv_edit_edge" data-id="${esc(e.id)}">
          <rect x="${-(Math.min(140, e.label.length * 11 + 18) / 2)}" y="-12" width="${Math.min(140, e.label.length * 11 + 18)}" height="24" rx="12" fill="#fffefb" stroke="${col}" stroke-width="1"/>
          <text text-anchor="middle" dominant-baseline="central" font-size="12" fill="#202e2b">${esc(e.label.slice(0, 12))}</text>
        </g>` : ''}
      </g>`;
    }).join('');

    // Groups rendered first (lower z-index), then text/ref cards
    const ordered = [...nodes.filter(n => n.type === 'group'), ...nodes.filter(n => n.type !== 'group')];
    const nodeHtml = ordered.map(n => {
      const pal = preset(n.color);
      const isPick = cView.connectFrom === n.id;
      if (n.type === 'group') {
        return `<div class="cv-node cv-group ${isPick ? 'connecting' : ''}" data-node-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;width:${n.width}px;height:${n.height}px;background:${pal.bg}aa;border-color:${pal.bd}">
          <div class="cv-group-head" style="color:${pal.tx}">
            <span>${esc(n.label || '分组')}</span>
            <div class="cv-ops">${C.ib('st_cv_edit_node', '编辑分组', 'Pencil', n.id)}${C.ib('st_cv_del_node', '删除分组', 'X', n.id)}</div>
          </div>
          <div class="cv-resize" data-resize-id="${esc(n.id)}"></div>
        </div>`;
      }
      const refRec = n.type === 'ref' && n.refId ? C.find(n.refId) : null;
      const headTitle = n.type === 'ref' ? (refRec?.title || n.title || '关联记录') : (n.title || '未命名便签');
      const bodyText = n.type === 'ref' ? (refRec?.body || n.text || '') : (n.text || '');
      const refBadge = n.type === 'ref' ? (C.kinds[refRec?.type || n.refType]?.[2] || '引用') : '';
      const refAv = refRec?.type === 'role' ? roleAvatar(refRec) : '';
      return `<div class="cv-node cv-card ${isPick ? 'connecting' : ''}" data-node-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;width:${n.width}px;height:${n.height}px;background:${pal.bg};border-color:${pal.bd}">
        <div class="cv-head" style="color:${pal.tx}">
          ${refAv ? `<img class="cv-mini-av" src="${refAv}" alt="">` : ''}
          ${refBadge ? `<span class="cv-badge" style="background:${pal.bd}">${esc(refBadge)}</span>` : ''}
          <b>${esc(headTitle)}</b>
          <div class="cv-ops">
            ${refRec && !refRec.deleted ? C.ib('edit', '打开原记录', 'ArrowUpRight', refRec.id) : ''}
            ${C.ib('st_cv_link_from', '从此处连线', 'Link2', n.id)}
            ${C.ib('st_cv_edit_node', '编辑卡片', 'Pencil', n.id)}
            ${C.ib('st_cv_del_node', '删除卡片', 'X', n.id)}
          </div>
        </div>
        <div class="cv-body md-view md-card">${renderMarkdown(bodyText, { compact: true, maxLen: 360 })}</div>
        <div class="cv-resize" data-resize-id="${esc(n.id)}"></div>
      </div>`;
    }).join('');

    return universeBanner() + topBar + actionBar + `
      <div id="cvStage" class="stage" data-stage="canvas">
        <div class="stage-grid" style="background-position:${cView.x}px ${cView.y}px;background-size:${24 * cView.z}px ${24 * cView.z}px"></div>
        <div class="stage-world" style="transform:translate(${cView.x}px,${cView.y}px) scale(${cView.z})">
          <svg class="stage-svg" width="6000" height="6000" viewBox="-2000 -2000 6000 6000" style="left:-2000px;top:-2000px">
            <defs>
              <marker id="cv-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#5b786c"/></marker>
              <marker id="cv-arrow-rev" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 10 1 L 0 5 L 10 9 z" fill="#5b786c"/></marker>
            </defs>
            ${svgEdges}
          </svg>
          ${nodeHtml}
        </div>
      </div>`;
  }

  function colorPickerHtml(selected = '4', id = 'cvColor') {
    return `<div class="color-picks">${Object.entries(PRESETS).map(([k, p]) =>
      `<label class="cpick"><input type="radio" name="${id}" value="${k}" ${String(selected || '4') === k ? 'checked' : ''}><span style="background:${p.bg};border-color:${p.bd};color:${p.tx}">${p.name}</span></label>`).join('')}</div>`;
  }

  function openCanvasModal(editId = '') {
    const c = editId ? C.find(editId) : null;
    const b = C.active(), w = activeWorld();
    const owners = [{ id: '', label: '全局画布（跨作品）' }];
    if (b) owners.unshift({ id: b.id, label: '当前作品：' + b.title });
    else for (const bk of C.books()) owners.push({ id: bk.id, label: '作品：' + bk.title });
    if (w) owners.splice(1, 0, { id: w.id, label: '共享世界观：' + w.title });
    else for (const u of worlds()) owners.push({ id: u.id, label: '共享世界观：' + u.title });
    C.pop(c ? '重命名画布' : '新建无限故事画布', `
      <label class="field">画布名称<input id="cvName" maxlength="120" placeholder="例如：第一卷主线情节画布" value="${C.esc(c?.title || '')}"></label>
      <label class="field">分类标签<input id="cvTag" maxlength="60" placeholder="剧情 / 群像 / 分镜" value="${C.esc(c?.tag || '剧情')}"></label>
      ${!c ? `<label class="field">归属<select id="cvOwner">${owners.map(o => `<option value="${C.esc(o.id)}">${C.esc(o.label)}</option>`).join('')}</select></label>` : ''}
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_cv_save_meta', c ? '保存' : '创建画布', 'Check', 'solid', c?.id || '')}</div>`);
    document.querySelector('#cvName').focus();
  }

  function openNodeModal(mode, nodeId = '') {
    const cur = activeCanvas();
    if (!cur) return;
    const { nodes } = getCanvasData(cur);
    const n = nodeId ? nodes.find(x => x.id === nodeId) : null;
    const type = n ? n.type : mode;
    if (type === 'ref' && !n) {
      const sel = C.getSelected(), ids = scopeOwnerIds();
      const pool = C.getItems().filter(r => !r.deleted && ['chapter', 'scene', 'role', 'lore', 'foreshadow', 'event', 'idea'].includes(r.type) && (ids.has(r.bookId) || (!sel && !r.bookId)))
        .sort((a, b) => b.updated - a.updated).slice(0, 120);
      if (!pool.length) return C.toast('当前范围暂无可引用的章节、人物、设定或伏笔');
      C.pop('引用书库记录到画布', `
        <label class="field">选择记录<select id="cvRefPick">${pool.map(r =>
          `<option value="${C.esc(r.id)}">[${C.esc(C.kinds[r.type]?.[2] || r.type)}] ${C.esc(r.title || r.body.slice(0, 24) || '未命名')}</option>`).join('')}</select></label>
        <div class="field">卡片配色${colorPickerHtml('4')}</div>
        <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_cv_node_save', '添加到画布', 'Check', 'solid', 'ref')}</div>`);
      return;
    }
    if (type === 'group') {
      C.pop(n ? '编辑分组框' : '新建分组框', `
        <label class="field">分组名称<input id="cvNodeTitle" maxlength="120" placeholder="例如：第一幕 · 潜伏" value="${C.esc(n?.label || '')}"></label>
        <div class="field">配色${colorPickerHtml(n?.color || '3')}</div>
        <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_cv_node_save', '保存', 'Check', 'solid', n ? 'edit|' + n.id : 'group')}</div>`);
      document.querySelector('#cvNodeTitle').focus();
      return;
    }
    C.pop(n ? '编辑画布卡片' : '新建文本卡', `
      <label class="field">卡片标题<input id="cvNodeTitle" maxlength="200" placeholder="事件 / 伏笔 / 冲突要点" value="${C.esc(n?.title || '')}"></label>
      <label class="field">内容<textarea id="cvNodeText" class="boxarea" rows="4" placeholder="写下剧情节点、因果或备注…">${C.esc(n?.text || '')}</textarea></label>
      <div class="field">配色${colorPickerHtml(n?.color || '4')}</div>
      <div class="row end">${C.btn('close', '取消', '', 'plain')}${C.btn('st_cv_node_save', '保存', 'Check', 'solid', n ? 'edit|' + n.id : 'text')}</div>`);
    document.querySelector('#cvNodeTitle').focus();
  }

  function openEdgeModal(edgeId) {
    const cur = activeCanvas();
    if (!cur) return;
    const { edges } = getCanvasData(cur);
    const e = edges.find(x => x.id === edgeId);
    if (!e) return;
    C.pop('编辑连线', `
      <label class="field">连线标注<input id="cvEdgeLabel" maxlength="80" placeholder="例如：导致 / 反转 / 伏笔回收" value="${C.esc(e.label || '')}"></label>
      <label class="field">箭头方向<select id="cvEdgeDir">
        <option value="forward" ${e.fromEnd !== 'arrow' && e.toEnd !== 'none' ? 'selected' : ''}>单向箭头 →</option>
        <option value="both" ${e.fromEnd === 'arrow' && e.toEnd !== 'none' ? 'selected' : ''}>双向箭头 ↔</option>
        <option value="none" ${e.fromEnd !== 'arrow' && e.toEnd === 'none' ? 'selected' : ''}>无箭头 —</option>
      </select></label>
      <div class="field">颜色${colorPickerHtml(e.color || '4')}</div>
      <div class="row end">${C.btn('st_cv_del_edge', '删除连线', 'Trash2', 'danger', e.id)}${C.btn('close', '取消', '', 'plain')}${C.btn('st_cv_edge_save', '保存', 'Check', 'solid', e.id)}</div>`);
    document.querySelector('#cvEdgeLabel').focus();
  }

  function importCanvasFile(text, name = '') {
    try {
      const data = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!data || (!Array.isArray(data.nodes) && !Array.isArray(data.edges))) throw Error('不是有效的 JSON Canvas 文件');
      const nodes = (data.nodes || []).slice(0, 500).map(n => ({
        id: String(n.id || 'n_' + C.uuid()),
        type: n.type === 'group' ? 'group' : (n.type === 'ref' && n.refId ? 'ref' : 'text'),
        x: Math.round(Number(n.x) || 0), y: Math.round(Number(n.y) || 0),
        width: Math.max(80, Math.round(Number(n.width) || (n.type === 'group' ? 400 : 240))),
        height: Math.max(56, Math.round(Number(n.height) || (n.type === 'group' ? 260 : 130))),
        color: String(n.color || '4'),
        ...(n.type === 'group' ? { label: String(n.label || '分组') }
          : n.type === 'ref' && n.refId ? { refId: String(n.refId), refType: String(n.refType || ''), title: String(n.title || ''), text: String(n.text || '') }
          : { title: String(n.title || (n.file ? n.file : '') || ''), text: String(n.text || n.url || '') }),
      }));
      const idSet = new Set(nodes.map(n => n.id));
      const edges = (data.edges || []).slice(0, 1000).filter(e => idSet.has(e.fromNode) && idSet.has(e.toNode) && e.fromNode !== e.toNode).map(e => ({
        id: String(e.id || 'e_' + C.uuid()), fromNode: e.fromNode, toNode: e.toNode,
        fromSide: e.fromSide || 'right', toSide: e.toSide || 'left',
        fromEnd: e.fromEnd || 'none', toEnd: e.toEnd || 'arrow',
        color: String(e.color || '4'), label: String(e.label || ''),
      }));
      const row = C.newRow('canvas', {
        title: name.replace(/\.canvas$/i, '') || '导入画布',
        bookId: C.getSelected() || '', tag: '导入',
        meta: { version: '1.0', nodes, edges },
      });
      C.update([row]);
      cView.id = row.id;
      C.go('canvas');
      fitViewport('canvas');
      C.toast(`已导入画布（${nodes.length} 节点，${edges.length} 连线）`);
      return true;
    } catch (e) {
      C.toast('导入 .canvas 失败：' + e.message);
      return false;
    }
  }

  // ==================== 视口平移、缩放、拖拽交互 ====================
  function fitViewport(kind) {
    const stage = document.querySelector(kind === 'rel' ? '#relStage' : '#cvStage');
    const W = stage?.clientWidth || 860, H = stage?.clientHeight || 540;
    let pts = [];
    if (kind === 'rel') {
      const { roles } = graphRolesAndEdges();
      pts = roles.map((r, i) => { const p = rolePos(r, i, roles.length); return { x1: p.x - 90, y1: p.y - 36, x2: p.x + 90, y2: p.y + 36 }; });
    } else {
      const cur = activeCanvas();
      if (cur) pts = getCanvasData(cur).nodes.map(n => ({ x1: n.x, y1: n.y, x2: n.x + n.width, y2: n.y + n.height }));
    }
    const v = kind === 'rel' ? gView : cView;
    if (!pts.length) { v.x = 40; v.y = 40; v.z = 1; C.render(); return; }
    const minX = Math.min(...pts.map(p => p.x1)) - 40, minY = Math.min(...pts.map(p => p.y1)) - 40;
    const maxX = Math.max(...pts.map(p => p.x2)) + 40, maxY = Math.max(...pts.map(p => p.y2)) + 40;
    const z = Math.max(0.35, Math.min(1.25, Math.min(W / Math.max(200, maxX - minX), H / Math.max(200, maxY - minY))));
    v.z = Math.round(z * 100) / 100;
    v.x = Math.round((W - (maxX - minX) * v.z) / 2 - minX * v.z);
    v.y = Math.round((H - (maxY - minY) * v.z) / 2 - minY * v.z);
    C.render();
  }

  function applyTransform(stage, v) {
    const world = stage.querySelector('.stage-world'), grid = stage.querySelector('.stage-grid');
    if (world) world.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.z})`;
    if (grid) { grid.style.backgroundPosition = `${v.x}px ${v.y}px`; grid.style.backgroundSize = `${24 * v.z}px ${24 * v.z}px`; }
    const zv = document.querySelector('.zoom-val');
    if (zv) zv.textContent = Math.round(v.z * 100) + '%';
  }

  function bindGlobalPointers() {
    document.addEventListener('pointerdown', e => {
      // Desktop editor outline resizer drag
      const edRsz = e.target.closest?.('.ed-resizer');
      if (edRsz && e.button !== 2) {
        const panel = document.querySelector('#edOutline');
        if (!panel) return;
        e.preventDefault();
        drag = { mode: 'edresize', el: panel, sx: e.clientX, sw: panel.getBoundingClientRect().width, moved: false };
        document.body.classList.add('resizing-out');
        return;
      }

      const stage = e.target.closest?.('.stage');
      if (!stage || e.button === 2) return;
      if (e.target.closest('button, select, input, .edge-hit, .edge-label')) return;
      const kind = stage.dataset.stage;
      const v = kind === 'rel' ? gView : cView;

      // Resize canvas node
      const rsz = e.target.closest('.cv-resize');
      if (rsz && kind === 'canvas') {
        const cur = activeCanvas(), nodeId = rsz.dataset.resizeId;
        const n = cur && getCanvasData(cur).nodes.find(x => x.id === nodeId);
        if (!n) return;
        e.preventDefault();
        drag = { mode: 'resize', kind, stage, nodeId, el: rsz.closest('.cv-node'), sx: e.clientX, sy: e.clientY, sw: n.width, sh: n.height, moved: false };
        return;
      }

      // Drag canvas node
      const cvNode = e.target.closest('.cv-node');
      if (cvNode && kind === 'canvas') {
        const cur = activeCanvas(), nodeId = cvNode.dataset.nodeId;
        if (cView.connectFrom) {
          if (cView.connectFrom === '__pick__') { cView.connectFrom = nodeId; C.render(); return; }
          if (cView.connectFrom !== nodeId) {
            const { nodes, edges } = getCanvasData(cur);
            const a = nodes.find(x => x.id === cView.connectFrom), b = nodes.find(x => x.id === nodeId);
            if (a && b) {
              const [fromSide, toSide] = autoSides(a, b);
              edges.push({ id: 'e_' + C.uuid(), fromNode: a.id, toNode: b.id, fromSide, toSide, fromEnd: 'none', toEnd: 'arrow', color: '4', label: '' });
              saveCanvasData(cur, nodes, edges);
              C.toast('已创建连线，点连线可加标注');
            }
          }
          cView.connectFrom = '';
          C.render();
          return;
        }
        const n = cur && getCanvasData(cur).nodes.find(x => x.id === nodeId);
        if (!n) return;
        e.preventDefault();
        drag = { mode: 'cvnode', kind, stage, nodeId, el: cvNode, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y, moved: false };
        return;
      }

      // Drag role node
      const relNode = e.target.closest('.rel-node');
      if (relNode && kind === 'rel') {
        const roleId = relNode.dataset.roleId;
        const { roles } = graphRolesAndEdges();
        const idx = roles.findIndex(r => r.id === roleId);
        if (idx < 0) return;
        const p = rolePos(roles[idx], idx, roles.length);
        e.preventDefault();
        drag = { mode: 'relnode', kind, stage, roleId, el: relNode, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
        return;
      }

      // Pan viewport
      e.preventDefault();
      drag = { mode: 'pan', kind, stage, sx: e.clientX, sy: e.clientY, ox: v.x, oy: v.y, moved: false };
    });

    document.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.hypot(dx, dy) > 4) drag.moved = true;
      if (drag.mode === 'edresize') {
        const maxW = Math.min(720, Math.round(window.innerWidth * 0.6));
        const nw = Math.max(300, Math.min(maxW, Math.round(drag.sw - dx)));
        drag.nw = nw;
        drag.el.style.width = nw + 'px';
        return;
      }
      const v = drag.kind === 'rel' ? gView : cView;
      if (drag.mode === 'pan') {
        v.x = Math.round(drag.ox + dx); v.y = Math.round(drag.oy + dy);
        applyTransform(drag.stage, v);
      } else if (drag.mode === 'cvnode') {
        drag.nx = Math.round(drag.ox + dx / v.z); drag.ny = Math.round(drag.oy + dy / v.z);
        drag.el.style.left = drag.nx + 'px'; drag.el.style.top = drag.ny + 'px';
      } else if (drag.mode === 'resize') {
        drag.nw = Math.max(120, Math.round(drag.sw + dx / v.z)); drag.nh = Math.max(70, Math.round(drag.sh + dy / v.z));
        drag.el.style.width = drag.nw + 'px'; drag.el.style.height = drag.nh + 'px';
      } else if (drag.mode === 'relnode') {
        drag.nx = Math.round(drag.ox + dx / v.z); drag.ny = Math.round(drag.oy + dy / v.z);
        drag.el.style.left = drag.nx + 'px'; drag.el.style.top = drag.ny + 'px';
      }
    });

    document.addEventListener('pointerup', () => {
      if (!drag) return;
      const d = drag; drag = null;
      if (d.mode === 'edresize') {
        document.body.classList.remove('resizing-out');
        if (d.nw) { try { localStorage.outlineWidth = String(d.nw); } catch {} }
        return;
      }
      if (d.mode === 'relnode') {
        if (!d.moved) {
          gView.selectedRole = gView.selectedRole === d.roleId ? '' : d.roleId;
          C.render();
          return;
        }
        const r = C.find(d.roleId);
        if (r) { C.update([C.revise(r, { meta: { ...(r.meta || {}), x: d.nx, y: d.ny } })]); C.render(); }
      } else if (d.mode === 'cvnode' && d.moved) {
        const cur = activeCanvas();
        if (cur) {
          const { nodes, edges } = getCanvasData(cur);
          const next = nodes.map(n => n.id === d.nodeId ? { ...n, x: d.nx, y: d.ny } : n);
          saveCanvasData(cur, next, edges);
          C.render();
        }
      } else if (d.mode === 'resize' && d.moved) {
        const cur = activeCanvas();
        if (cur) {
          const { nodes, edges } = getCanvasData(cur);
          const next = nodes.map(n => n.id === d.nodeId ? { ...n, width: d.nw, height: d.nh } : n);
          saveCanvasData(cur, next, edges);
          C.render();
        }
      }
    });

    document.addEventListener('wheel', e => {
      const stage = e.target.closest?.('.stage');
      if (!stage) return;
      e.preventDefault();
      const v = stage.dataset.stage === 'rel' ? gView : cView;
      const rect = stage.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const nz = Math.max(0.3, Math.min(2.2, Math.round(v.z * factor * 100) / 100));
      v.x = Math.round(mx - ((mx - v.x) / v.z) * nz);
      v.y = Math.round(my - ((my - v.y) / v.z) * nz);
      v.z = nz;
      applyTransform(stage, v);
    }, { passive: false });

    document.addEventListener('change', e => {
      if (e.target.id === 'canvasPick') {
        cView.id = e.target.value; cView.connectFrom = '';
        C.render(); fitViewport('canvas');
      }
      if (e.target.dataset?.outCh) {
        scheduleOutlineSave(e.target.dataset.outCh, e.target.dataset.outPrefix || 'moOut');
      }
    });

    document.addEventListener('input', e => {
      const cmpRec = e.target.dataset?.cmpRec;
      if (cmpRec) {
        if (e.target.id === 'cmpLeftText') {
          const el = document.querySelector('#cmpLeftWc');
          if (el) el.textContent = C.words(e.target.value).toLocaleString() + ' 字';
        } else if (e.target.id === 'cmpRightText') {
          const el = document.querySelector('#cmpRightWc');
          if (el) el.textContent = C.words(e.target.value).toLocaleString() + ' 字';
        }
        scheduleCompareSave(cmpRec);
        return;
      }
      const chId = e.target.dataset?.outCh;
      if (!chId) return;
      const prefix = e.target.dataset.outPrefix || 'moOut';
      if (e.target.id === prefix + 'Md') {
        const wcEl = document.querySelector('#' + prefix + 'Wc');
        if (wcEl) wcEl.textContent = C.words(e.target.value).toLocaleString() + ' 字';
      }
      scheduleOutlineSave(chId, prefix);
    });
  }

  // ==================== 5. 章节细纲工作台（宽屏长细纲 + 编辑器对照分栏） ====================
  function chapterWords(ch, overrideBodyWords = null) {
    const scenes = C.getItems().filter(r => !r.deleted && r.type === 'scene' && r.bookId === ch.bookId && r.meta?.chapterId === ch.id);
    const chW = overrideBodyWords !== null ? overrideBodyWords : C.words(ch.body);
    return chW + scenes.reduce((n, s) => n + C.words(s.body), 0);
  }

  function chapterHasOutline(ch) {
    if (!ch || ch.type !== 'chapter') return false;
    const m = ch.meta || {};
    return !!(String(m.summary || '').trim() || String(m.goal || '').trim() || String(m.hook || '').trim() ||
      String(m.outlineMarkdown || '').trim() || (Array.isArray(m.beats) && m.beats.length > 0));
  }

  function outlineChapterFor(r) {
    if (!r) return null;
    if (r.type === 'chapter') return r;
    if (r.type === 'scene' && r.meta?.chapterId) {
      const p = C.find(r.meta.chapterId);
      if (p && !p.deleted && p.type === 'chapter') return p;
    }
    return null;
  }

  function syncOutlineForEditor(r) {
    const ch = outlineChapterFor(r);
    if (!ch) { edOutlineOpen = false; return false; }
    let pref = '';
    try { pref = localStorage.edOutline || ''; } catch {}
    if (pref === 'closed') edOutlineOpen = false;
    else if (pref === 'open') edOutlineOpen = true;
    else edOutlineOpen = chapterHasOutline(ch);
    if (edOutlineOpen && !chapterHasOutline(ch) && edOutlineTab === 'read') edOutlineTab = 'long';
    else if (edOutlineOpen && chapterHasOutline(ch)) edOutlineTab = 'read';
    return edOutlineOpen;
  }

  function setOutlineSaveHint(text, prefix = '') {
    for (const id of prefix ? [prefix + 'SaveHint'] : ['moOutSaveHint', 'edOutSaveHint']) {
      const el = document.querySelector('#' + id);
      if (el) el.textContent = text;
    }
  }

  function scheduleOutlineSave(chId, prefix) {
    dirtyOutline = { chId, prefix };
    setOutlineSaveHint('正在保存…', prefix);
    clearTimeout(outSaveTimer);
    outSaveTimer = setTimeout(() => flushOutlineSave(chId, prefix), 380);
  }

  function flushOutlineSave(forceChId = '', forcePrefix = '', notify = false) {
    clearTimeout(outSaveTimer);
    outSaveTimer = null;
    const chId = forceChId || dirtyOutline?.chId || '';
    const prefix = forcePrefix || dirtyOutline?.prefix || '';
    dirtyOutline = null;
    if (!chId || !prefix) return false;

    const sumEl = document.querySelector('#' + prefix + 'Summary');
    const goalEl = document.querySelector('#' + prefix + 'Goal');
    const hookEl = document.querySelector('#' + prefix + 'Hook');
    const stEl = document.querySelector('#' + prefix + 'Status');
    const tgtEl = document.querySelector('#' + prefix + 'Target');
    const mdEl = document.querySelector('#' + prefix + 'Md');
    if (!sumEl && !goalEl && !hookEl && !stEl && !tgtEl && !mdEl) return false;

    if (C.getEditing?.() === chId) C.saveEdit?.();
    const ch = C.find(chId);
    if (!ch || ch.type !== 'chapter') return false;

    const prev = ch.meta || {};
    const next = { ...prev };
    if (sumEl) next.summary = sumEl.value.trim();
    if (goalEl) next.goal = goalEl.value.trim();
    if (hookEl) next.hook = hookEl.value.trim();
    if (stEl) next.status = stEl.value || 'draft';
    if (tgtEl) {
      const raw = tgtEl.value;
      next.targetWords = raw ? Math.max(0, Math.min(500000, Math.round(Number(raw)) || 0)) : 0;
    }
    if (mdEl) next.outlineMarkdown = mdEl.value;

    const same = (prev.summary || '') === (next.summary || '') &&
      (prev.goal || '') === (next.goal || '') &&
      (prev.hook || '') === (next.hook || '') &&
      (prev.status || 'draft') === (next.status || 'draft') &&
      (Number(prev.targetWords) || 0) === (Number(next.targetWords) || 0) &&
      (prev.outlineMarkdown || '') === (next.outlineMarkdown || '');

    if (!same) {
      const updated = C.revise(ch, { meta: next });
      C.update([updated]);
      if (C.syncEditorOld) C.syncEditorOld(updated);
    }
    setOutlineSaveHint('已自动保存', prefix);
    if (notify) C.toast('已保存章节细纲');
    return !same;
  }

  function renderInlineMd(rawLine, compact = false) {
    const codeSlots = [];
    const withCodeSlots = String(rawLine || '').replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeSlots.length;
      codeSlots.push(`<code>${C.esc(code)}</code>`);
      return `\u0000MDCD${idx}\u0000`;
    });
    let s = C.esc(withCodeSlots);
    // Safe inline raster data-URL images (strictly data:image/png|jpeg|webp|gif)
    s = s.replace(/!\[([^\]]*)\]\((data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+)\)/g, (_, alt, url) => {
      const safe = safeImg(url);
      if (!safe) return alt;
      return compact ? `<span class="md-link-txt">[图片：${alt || '配图'}]</span>` : `<img class="md-img" src="${safe}" alt="${alt}">`;
    });
    // Safe http/https links only (blocks javascript:, data:, etc.)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => (
      compact ? `<span class="md-link-txt">${label}</span>` : `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
    ));
    s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    return s.replace(/\u0000MDCD(\d+)\u0000/g, (_, i) => codeSlots[Number(i)] || '');
  }

  function splitTableCells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  }

  function isTableSep(line) {
    const trimmed = line.trim();
    if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
    const cells = splitTableCells(trimmed);
    return cells.length >= 1 && cells.every(c => /^:?-{3,}:?$/.test(c));
  }

  function renderMarkdown(raw, opts = {}) {
    const compact = !!opts.compact;
    const maxLen = Number(opts.maxLen) || 0;
    let src = String(raw || '').replace(/\r\n?/g, '\n');
    let truncated = false;
    if (maxLen > 0 && src.length > maxLen) {
      src = src.slice(0, maxLen);
      const cut = Math.max(src.lastIndexOf('\n'), src.lastIndexOf('。'), src.lastIndexOf(' '));
      if (cut > maxLen * 0.65) src = src.slice(0, cut);
      truncated = true;
    }
    src = src.trim();
    if (!src) return '';

    const lines = src.split('\n');
    let out = '', listTag = '', para = [], quote = [];
    const flushPara = () => {
      if (!para.length) return;
      out += `<p>${para.map(l => renderInlineMd(l, compact)).join('<br>')}</p>`;
      para = [];
    };
    const flushQuote = () => {
      if (!quote.length) return;
      out += `<blockquote>${quote.map(l => renderInlineMd(l, compact)).join('<br>')}</blockquote>`;
      quote = [];
    };
    const closeList = () => {
      if (!listTag) return;
      out += `</${listTag}>`;
      listTag = '';
    };

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();

      // Fenced code block ```
      if (/^```/.test(trimmed)) {
        flushPara(); flushQuote(); closeList();
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        out += `<pre class="md-code"><code>${C.esc(codeLines.join('\n'))}</code></pre>`;
        continue;
      }

      if (!trimmed) { flushPara(); flushQuote(); closeList(); continue; }

      // Horizontal rule
      if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
        flushPara(); flushQuote(); closeList();
        out += '<hr>';
        continue;
      }

      // Headings # ~ ######
      const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (hm) {
        flushPara(); flushQuote(); closeList();
        const lvl = compact ? Math.min(4, Math.max(3, hm[1].length + 1)) : Math.min(4, hm[1].length);
        out += `<h${lvl}>${renderInlineMd(hm[2], compact)}</h${lvl}>`;
        continue;
      }

      // Blockquote >
      const bm = /^>\s?(.*)$/.exec(trimmed);
      if (bm) {
        flushPara(); closeList();
        quote.push(bm[1]);
        continue;
      }
      flushQuote();

      // GFM Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushPara(); closeList();
        const headers = splitTableCells(trimmed);
        const aligns = splitTableCells(lines[i + 1]).map(c =>
          c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'
        );
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableCells(lines[i]));
          i++;
        }
        i--;
        const ths = headers.map((h, ci) => `<th style="text-align:${aligns[ci] || 'left'}">${renderInlineMd(h, compact)}</th>`).join('');
        const trs = rows.map(r => `<tr>${headers.map((_, ci) => `<td style="text-align:${aligns[ci] || 'left'}">${renderInlineMd(r[ci] || '', compact)}</td>`).join('')}</tr>`).join('');
        out += `<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`;
        continue;
      }

      // Task list - [ ] / - [x]
      const tm = /^[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(trimmed);
      if (tm) {
        flushPara();
        if (listTag !== 'ul-task') {
          if (listTag) out += listTag === 'ul-task' ? '</ul>' : `</${listTag}>`;
          listTag = 'ul-task';
          out += '<ul class="md-tasks">';
        }
        const checked = tm[1].toLowerCase() === 'x';
        out += `<li class="${checked ? 'done' : ''}"><span class="md-tbox">${checked ? '✓' : ''}</span><span>${renderInlineMd(tm[2], compact)}</span></li>`;
        continue;
      }

      // Unordered list
      const ul = /^[-*+•]\s+(.+)$/.exec(trimmed);
      if (ul) {
        flushPara();
        if (listTag !== 'ul') {
          if (listTag) out += listTag === 'ul-task' ? '</ul>' : `</${listTag}>`;
          listTag = 'ul';
          out += '<ul>';
        }
        out += `<li>${renderInlineMd(ul[1], compact)}</li>`;
        continue;
      }

      // Ordered list
      const ol = /^\d+\.\s+(.+)$/.exec(trimmed);
      if (ol) {
        flushPara();
        if (listTag !== 'ol') {
          if (listTag) out += listTag === 'ul-task' ? '</ul>' : `</${listTag}>`;
          listTag = 'ol';
          out += '<ol>';
        }
        out += `<li>${renderInlineMd(ol[1], compact)}</li>`;
        continue;
      }

      if (listTag) { out += listTag === 'ul-task' ? '</ul>' : `</${listTag}>`; listTag = ''; }
      para.push(trimmed);
    }

    flushPara();
    flushQuote();
    if (listTag) out += listTag === 'ul-task' ? '</ul>' : `</${listTag}>`;
    if (truncated) out += '<span class="md-more">…</span>';
    return out;
  }

  function stripMarkdown(raw) {
    return String(raw || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/^[-*+•]\s+(\[[ xX]\]\s+)?/gm, '')
      .replace(/(\*\*|__|~~|\*|`)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function renderOutlineMarkdown(raw) {
    return renderMarkdown(raw, { compact: false });
  }

  function renderOutlineProgress(ch, liveBodyWords = null) {
    const m = ch.meta || {}, beats = Array.isArray(m.beats) ? m.beats : [];
    const done = beats.filter(b => b.done).length;
    const totalW = chapterWords(ch, liveBodyWords), targetW = Number(m.targetWords) || 0;
    const pct = targetW > 0 ? Math.min(100, Math.round((totalW / targetW) * 100)) : 0;
    return `<div class="outline-prog" id="outProgBox">
      <div class="row between"><small>节拍进度：<b>${done} / ${beats.length}</b></small><small>正文字数：<b id="outLiveWords">${totalW.toLocaleString()}</b>${targetW ? ` / ${targetW.toLocaleString()} (<span id="outLivePct">${pct}</span>%)` : ''}</small></div>
      ${targetW ? `<div class="prog-bar"><i id="outLiveBar" style="width:${pct}%"></i></div>` : ''}
    </div>`;
  }

  function updateOutlineLiveWords(r, liveBodyWords) {
    const ch = outlineChapterFor(r);
    if (!ch || !document.querySelector('#outLiveWords')) return;
    const scenes = C.getItems().filter(x => !x.deleted && x.type === 'scene' && x.bookId === ch.bookId && x.meta?.chapterId === ch.id);
    let totalW = 0;
    if (r.type === 'chapter') totalW = liveBodyWords + scenes.reduce((n, s) => n + C.words(s.body), 0);
    else totalW = C.words(ch.body) + scenes.reduce((n, s) => n + (s.id === r.id ? liveBodyWords : C.words(s.body)), 0);
    const targetW = Number(ch.meta?.targetWords) || 0;
    const pct = targetW > 0 ? Math.min(100, Math.round((totalW / targetW) * 100)) : 0;
    const wEl = document.querySelector('#outLiveWords');
    if (wEl) wEl.textContent = totalW.toLocaleString();
    const pEl = document.querySelector('#outLivePct');
    if (pEl) pEl.textContent = String(pct);
    const bEl = document.querySelector('#outLiveBar');
    if (bEl) bEl.style.width = pct + '%';
  }

  function renderBeatItems(ch, activeSceneId = '') {
    const esc = C.esc, beats = Array.isArray(ch.meta?.beats) ? ch.meta.beats : [];
    if (!beats.length) return '<div class="empty-mini">还没有细纲节拍，点「添加节拍」拆解本章的起承转合。</div>';
    return beats.map((b, i) => {
      const isCurScene = activeSceneId && b.sceneId === activeSceneId;
      return `<div class="beat-item ${b.done ? 'done' : ''} ${isCurScene ? 'current-scene' : ''}" data-beat-id="${esc(b.id)}">
        <button type="button" class="beat-chk ${b.done ? 'checked' : ''}" data-a="st_beat_toggle" data-id="${esc(ch.id + '|' + b.id)}" title="${b.done ? '标记未完成' : '标记已完成'}" aria-label="切换节拍完成状态">${b.done ? C.icon('Check', 14) : ''}</button>
        <div class="beat-main">
          <b>${i + 1}. ${esc(b.title)}${isCurScene ? '<span class="badge badge-green" style="margin-left:6px">当前场景</span>' : ''}</b>
          ${b.summary ? `<p>${esc(b.summary)}</p>` : ''}
          <div class="scene-pills">
            ${b.pov ? `<em class="pill">POV · ${esc(b.pov)}</em>` : ''}
            ${b.location ? `<em class="pill">${esc(b.location)}</em>` : ''}
            ${b.sceneId && !isCurScene && C.find(b.sceneId) && !C.find(b.sceneId).deleted ? `<button type="button" class="pill-link" data-a="edit" data-id="${esc(b.sceneId)}">打开关联场景</button>` : ''}
          </div>
        </div>
        <div class="scene-ops">
          ${i > 0 ? C.ib('st_beat_up', '上移节拍', 'ArrowUp', ch.id + '|' + b.id) : ''}
          ${i < beats.length - 1 ? C.ib('st_beat_down', '下移节拍', 'ChevronDown', ch.id + '|' + b.id) : ''}
          ${C.ib('st_beat_edit', '编辑节拍', 'Pencil', ch.id + '|' + b.id)}
          ${C.ib('st_beat_del', '删除节拍', 'Trash2', ch.id + '|' + b.id)}
        </div>
      </div>`;
    }).join('');
  }

  function renderOutlineFieldsAndBeats(ch, prefix, activeSceneId = '') {
    const esc = C.esc, m = ch.meta || {}, beats = Array.isArray(m.beats) ? m.beats : [];
    const targetW = Number(m.targetWords) || 0;
    const da = `data-out-ch="${esc(ch.id)}" data-out-prefix="${esc(prefix)}"`;
    return `
      <div class="outline-fields">
        <label class="ofield">本章梗概<input id="${prefix}Summary" ${da} maxlength="2000" placeholder="一句话概括本章核心推进与爽点…" value="${esc(m.summary || '')}"></label>
        <div class="grid2">
          <label class="ofield">主角目标 / 冲突<input id="${prefix}Goal" ${da} maxlength="1000" placeholder="主角想达成什么？阻力是什么？" value="${esc(m.goal || '')}"></label>
          <label class="ofield">章末悬念 / 钩子<input id="${prefix}Hook" ${da} maxlength="1000" placeholder="结尾留下什么悬念吸引下一章？" value="${esc(m.hook || '')}"></label>
        </div>
        <div class="grid2">
          <label class="ofield">写作状态<select id="${prefix}Status" ${da}>${Object.entries(SCENE_STATUS).map(([k, v]) => `<option value="${k}" ${(m.status || 'draft') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="ofield">目标字数<input id="${prefix}Target" ${da} type="number" min="0" max="500000" step="500" placeholder="如 3000" value="${targetW || ''}"></label>
        </div>
        <div class="row between wrap">
          ${C.btn('st_outline_save', '立即保存', 'Save', 'soft', ch.id + '|' + prefix)}
          ${beats.length ? C.btn('st_outline_to_scenes', '细纲一键转场景', 'FolderTree', 'plain', ch.id) : ''}
        </div>
      </div>
      <div class="outline-beats-head row between">
        <strong>细纲节拍 (${beats.length})</strong>
        ${C.btn('st_beat_add', '添加节拍', 'Plus', 'soft', ch.id)}
      </div>
      <div class="beat-list">${renderBeatItems(ch, activeSceneId)}</div>`;
  }

  function renderLongOutlinePane(ch, prefix, previewOn = false) {
    const esc = C.esc, md = ch.meta?.outlineMarkdown || '';
    const da = `data-out-ch="${esc(ch.id)}" data-out-prefix="${esc(prefix)}"`;
    const chips = OUT_SNIPPETS.map(([lbl], idx) =>
      `<button type="button" class="out-chip" data-a="st_out_ins" data-id="${esc(ch.id + '|' + prefix + '|' + idx)}">+ ${lbl}</button>`
    ).join('');
    return `<div class="out-long-wrap">
      <div class="out-quickbar row between wrap">
        <div class="row wrap" style="gap:5px">${chips}</div>
        <div class="row" style="gap:8px">
          <small id="${prefix}Wc" class="out-wc">${C.words(md).toLocaleString()} 字</small>
          ${prefix === 'moOut' ? C.btn('st_out_md_prev', previewOn ? '返回编辑' : '预览排版', previewOn ? 'PenLine' : 'BookOpen', 'plain', ch.id) : ''}
        </div>
      </div>
      ${previewOn
        ? `<div class="out-md-view out-md-preview-box">${renderOutlineMarkdown(md) || '<div class="empty-mini">长细纲还是空的，点击「返回编辑」开始编写。</div>'}</div>`
        : `<textarea id="${prefix}Md" ${da} class="out-long-area" spellcheck="false" placeholder="在这里畅快编写本章长细纲（支持 Markdown 标题 ###、列表 -、引用 >、加粗 **重点**），输入后实时自动保存…">${esc(md)}</textarea>`}
    </div>`;
  }

  function renderOutlineReadView(ch, activeSceneId = '') {
    const esc = C.esc, m = ch.meta || {}, beats = Array.isArray(m.beats) ? m.beats : [];
    const mdHtml = renderOutlineMarkdown(m.outlineMarkdown || '');
    const cards = [
      m.summary ? `<div class="out-meta-card"><em>本章梗概</em><p>${esc(m.summary)}</p></div>` : '',
      m.goal ? `<div class="out-meta-card"><em>目标 / 冲突</em><p>${esc(m.goal)}</p></div>` : '',
      m.hook ? `<div class="out-meta-card hook"><em>章末钩子</em><p>${esc(m.hook)}</p></div>` : '',
    ].filter(Boolean).join('');

    if (!chapterHasOutline(ch)) {
      return `${renderOutlineProgress(ch)}
        <div class="empty-mini out-empty-guide">
          <p>本章还没有编写细纲。</p>
          <div class="row wrap" style="justify-content:center;gap:8px;margin-top:10px">
            ${C.btn('st_ed_out_tab', '立即写长细纲', 'ScrollText', 'solid', 'long')}
            ${C.btn('st_beat_add', '添加节拍', 'Plus', 'soft', ch.id)}
          </div>
        </div>`;
    }

    return `${renderOutlineProgress(ch)}
      ${cards ? `<div class="out-meta-cards">${cards}</div>` : ''}
      ${mdHtml ? `<section class="out-read-sec">
        <div class="row between out-read-head"><strong>${C.icon('ScrollText', 15)}长细纲</strong>${C.btn('st_ed_out_tab', '编辑长细纲', 'PenLine', 'plain', 'long')}</div>
        <div class="out-md-view">${mdHtml}</div>
      </section>` : ''}
      <section class="out-read-sec">
        <div class="row between out-read-head"><strong>${C.icon('List', 15)}细纲节拍 (${beats.length})</strong>${C.btn('st_beat_add', '添加节拍', 'Plus', 'plain', ch.id)}</div>
        <div class="beat-list">${renderBeatItems(ch, activeSceneId)}</div>
      </section>`;
  }

  function renderEditorOutlineBody(ch, activeSceneId = '') {
    if (edOutlineTab === 'long') return renderLongOutlinePane(ch, 'edOut', false);
    if (edOutlineTab === 'beats') return renderOutlineProgress(ch) + renderOutlineFieldsAndBeats(ch, 'edOut', activeSceneId);
    return renderOutlineReadView(ch, activeSceneId);
  }

  function renderEditorOutline(r) {
    const ch = outlineChapterFor(r);
    if (!ch || !edOutlineOpen) return '';
    const activeSceneId = r.type === 'scene' ? r.id : '';
    let savedW = 440;
    try { const n = Number(localStorage.outlineWidth); if (n >= 300 && n <= 720) savedW = n; } catch {}
    const tabBtn = (k, lbl) => `<button type="button" class="${edOutlineTab === k ? 'on' : ''}" data-a="st_ed_out_tab" data-id="${k}">${lbl}</button>`;
    return `<aside class="ed-outline ${edOutlineTall ? 'tall' : ''}" id="edOutline" data-ch-id="${C.esc(ch.id)}" data-scene-id="${C.esc(activeSceneId)}" style="--out-w:${savedW}px">
      <div class="ed-resizer" title="拖拽调整细纲宽度" aria-hidden="true"></div>
      <div class="ed-outline-head">
        <div class="row between" style="gap:6px">
          <div class="row" style="gap:6px;min-width:0">
            <strong>${C.icon('ScrollText', 16)}<span>${r.type === 'scene' ? '所属章细纲' : '章节细纲'}</span></strong>
            <small id="edOutSaveHint" class="out-save-hint">已自动保存</small>
          </div>
          <div class="row" style="gap:2px">
            ${C.ib('st_ed_outline_tall', edOutlineTall ? '降低高度' : '增高细纲', edOutlineTall ? 'ChevronUp' : 'ChevronDown', '')}
            ${C.ib('st_ch_outline', '全屏/宽屏编写细纲', 'Maximize2', ch.id)}
            ${C.ib('st_ed_outline', '收起细纲', 'X')}
          </div>
        </div>
        <div class="row between wrap" style="margin-top:8px;gap:6px">
          <div class="seg ed-out-seg">${tabBtn('read', '对照')}${tabBtn('long', '长细纲')}${tabBtn('beats', '节拍与抬头')}</div>
          ${r.type === 'scene' ? `<small class="out-ch-badge" title="${C.esc(ch.title || '')}">${C.esc((ch.title || '所属章节').slice(0, 14))}</small>` : ''}
        </div>
      </div>
      <div class="ed-outline-body ${edOutlineTab === 'long' ? 'is-long' : ''}">${renderEditorOutlineBody(ch, activeSceneId)}</div>
    </aside>`;
  }

  function openChapterOutlineModal(chId) {
    flushOutlineSave();
    const ch = C.find(chId);
    if (!ch || ch.type !== 'chapter') return;
    outlineModalChId = ch.id;
    const inEditorNow = !!C.getEditing?.();
    const mobTab = (k, lbl) => `<button type="button" class="${modalOutlineTab === k ? 'on' : ''}" data-a="st_mo_out_tab" data-id="${C.esc(ch.id + '|' + k)}">${lbl}</button>`;
    C.pop('章节细纲 · ' + C.esc(ch.title || '未命名章节'), `
      <div class="outline-modal-top row between wrap">
        ${renderOutlineProgress(ch)}
        <div class="row" style="gap:10px">
          <small id="moOutSaveHint" class="out-save-hint">输入即自动保存</small>
          <div class="seg mo-out-tabs">${mobTab('long', '长细纲')}${mobTab('beats', '节拍与抬头')}</div>
        </div>
      </div>
      <div class="outline-modal-grid mob-${modalOutlineTab}">
        <section class="out-col-long">
          <div class="out-col-title"><strong>${C.icon('ScrollText', 16)}自由长细纲（Markdown）</strong></div>
          ${renderLongOutlinePane(ch, 'moOut', modalMdPreview)}
        </section>
        <section class="out-col-meta">
          ${renderOutlineFieldsAndBeats(ch, 'moOut')}
        </section>
      </div>
      <div class="row between outline-modal-foot">
        ${inEditorNow
          ? C.btn('close', '返回正文对照', 'Columns2', 'soft')
          : C.btn('st_out_write', '打开正文对照写作', 'Columns2', 'soft', ch.id)}
        ${C.btn('close', '完成关闭', 'Check', 'solid')}
      </div>`, 'outline-modal');
  }

  function openBeatModal(chId, beatId = '') {
    flushOutlineSave();
    const ch = C.find(chId);
    if (!ch || ch.type !== 'chapter') return;
    const beats = Array.isArray(ch.meta?.beats) ? ch.meta.beats : [];
    const b = beatId ? beats.find(x => x.id === beatId) : null;
    C.pop(b ? '编辑细纲节拍' : '添加细纲节拍', `
      <label class="field">节拍标题<input id="btTitle" maxlength="200" placeholder="例如：起 · 雨夜修车铺异响" value="${C.esc(b?.title || '')}"></label>
      <div class="grid2">
        <label class="field">视角人物 (POV)<input id="btPov" maxlength="80" placeholder="如：林北" value="${C.esc(b?.pov || '')}"></label>
        <label class="field">场景地点<input id="btLoc" maxlength="100" placeholder="如：旧城修车铺" value="${C.esc(b?.location || '')}"></label>
      </div>
      <label class="field">节拍细纲内容<textarea id="btSummary" class="boxarea" rows="4" placeholder="写下这一段的事件推进、冲突转折与要埋的伏笔…">${C.esc(b?.summary || '')}</textarea></label>
      <div class="row end">${C.btn('st_beat_cancel', '返回', '', 'plain', ch.id)}${C.btn('st_beat_save', b ? '保存节拍' : '添加节拍', 'Check', 'solid', ch.id + '|' + (b?.id || ''))}</div>`);
    document.querySelector('#btTitle').focus();
  }

  function refreshOutlineUi(chId) {
    const ch = C.find(chId);
    if (!ch) return;
    const edPanel = document.querySelector('#edOutline');
    const edBox = edPanel?.querySelector('.ed-outline-body');
    if (edPanel && edBox && edPanel.dataset.chId === chId) {
      edBox.className = 'ed-outline-body' + (edOutlineTab === 'long' ? ' is-long' : '');
      edBox.innerHTML = renderEditorOutlineBody(ch, edPanel.dataset.sceneId || '');
      const seg = edPanel.querySelector('.ed-out-seg');
      if (seg) {
        seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.id === edOutlineTab));
      }
    }
    if (outlineModalChId === chId && !document.querySelector('#overlay')?.hidden && document.querySelector('#modal.outline-modal')) {
      openChapterOutlineModal(chId);
    } else if (!edPanel) {
      C.render();
    }
  }

  function refreshOpenOutline(editingId) {
    const r = editingId ? C.find(editingId) : null;
    const ch = outlineChapterFor(r);
    if (!ch) return;
    const edPanel = document.querySelector('#edOutline');
    if (edPanel && edPanel.dataset.chId === ch.id) {
      refreshOutlineUi(ch.id);
    }
  }

  // ==================== 6. GitHub 自动更新 UI ====================
  function updateBanner(upd) {
    if (!upd || !upd.hasUpdate) return '';
    const esc = C.esc;
    return `<section class="upd-banner">
      <div class="row">${C.icon('Sparkles', 17)}<span>发现 GitHub 新版本 <strong>${esc(upd.tagName || 'v' + upd.latestVersion)}</strong>（当前 v${esc(upd.currentVersion)}）</span></div>
      <div class="row">
        ${C.btn('nav', '查看更新', 'ArrowRight', 'soft', 'sync')}
        ${C.ib('st_upd_ignore', '忽略此版本', 'X', upd.tagName || '')}
      </div>
    </section>`;
  }

  function renderUpdateCard(upd, isPhone) {
    const esc = C.esc;
    const u = upd || { currentVersion: '1.5.0', repo: 'Jius99/InkDesk', autoCheck: true, checkedAt: 0, latestVersion: '', tagName: '', hasUpdate: false, updateAvailable: false, assets: [], error: '' };
    const statusText = updBusy ? '正在检查…' : u.updateAvailable ? ('有新版本 ' + (u.tagName || 'v' + u.latestVersion)) : u.latestVersion ? '已是最新版本' : '待检查';
    const checkedLabel = u.checkedAt ? C.when(u.checkedAt) : '尚未检查';
    const winAsset = (u.assets || []).find(a => a.target === 'windows');
    const apkAsset = (u.assets || []).find(a => a.target === 'android');
    const notesShort = u.notes ? (u.notes.length > 600 ? u.notes.slice(0, 600) + '…' : u.notes) : '';
    const actions = [];
    actions.push(`<button type="button" class="solid ${updBusy ? 'is-busy' : ''}" data-a="st_upd_check" ${updBusy ? 'disabled' : ''}>${C.icon('RefreshCw')}${updBusy ? '检查中…' : '立即检查更新'}</button>`);
    actions.push(C.btn('st_upd_auto', u.autoCheck ? '自动检查：开' : '自动检查：关', 'CheckCircle2', 'soft', u.autoCheck ? '0' : '1'));
    if (!isPhone && u.updateAvailable && winAsset) actions.push(C.btn('st_upd_dl', '下载 Windows 新版', 'Download', 'soft', 'windows'));
    if (!isPhone && u.updateAvailable && apkAsset) actions.push(C.btn('st_upd_dl', '下载安卓 APK', 'Smartphone', 'soft', 'android'));
    if (isPhone && u.updateAvailable && u.apkUrl) actions.push(C.btn('st_upd_open', '下载新版 APK', 'Download', 'soft', u.apkUrl));
    if (u.releaseUrl) {
      if (isPhone) actions.push(C.btn('st_upd_open', '打开 GitHub 发布页', 'ArrowUpRight', 'plain', u.releaseUrl));
      else actions.push(`<a class="plain link-btn" href="${esc(u.releaseUrl)}" target="_blank" rel="noopener noreferrer">${C.icon('ArrowUpRight', 16)}GitHub 发布页</a>`);
    }
    return `<section class="card upd-card">
      <h2>${C.icon('CloudCheck', 21)}软件更新 · GitHub<span class="dot">${esc(statusText)}</span></h2>
      <p>当前版本 <strong>v${esc(u.currentVersion)}</strong> · 仓库 <code>${esc(u.repo)}</code> · 最近检查：${esc(checkedLabel)}${u.latestVersion ? ` · 最新版本 <strong>${esc(u.tagName || 'v' + u.latestVersion)}</strong>` : ''}</p>
      ${notesShort ? `<div class="upd-notes md-view md-card">${renderMarkdown(notesShort)}</div>` : ''}
      <div class="row wrap">${actions.join('')}</div>
      ${u.error ? `<p class="warn">${esc(u.error)}</p>` : ''}
      <p><small>仅向 GitHub Releases 读取版本元数据，不上传任何本地书稿；Windows 下载后会自动校验 SHA-256 哈希。</small></p>
    </section>`;
  }

  // ==================== 6.5 GitHub 私有仓库云同步 UI ====================
  function renderGitHubSyncCard(gh, isPhone) {
    const esc = C.esc;
    const g = gh || { enabled: false, configured: false, repo: '', branch: 'main', filePath: 'inkdesk/library.json', hasToken: false, tokenMask: '', autoSync: false, syncing: false, lastSyncAt: 0, lastStatus: '', lastError: '', lastCommitSha: '', lastSummary: null, repoUrl: '' };
    const runBusy = ghSyncBusy === 'run' || g.syncing;
    const testBusy = ghSyncBusy === 'test';
    const histBusy = ghSyncBusy === 'hist';
    const anyBusy = runBusy || testBusy || histBusy;
    const statusText = runBusy ? '正在同步…'
      : testBusy ? '正在检测…'
      : g.lastStatus === 'error' ? '同步失败'
      : g.lastStatus === 'conflict' ? '已合并（含冲突副本）'
      : g.lastSyncAt && g.configured ? '已同步'
      : g.configured ? '已配置' : '未配置';
    const sum = g.lastSummary;
    const pills = sum ? `<div class="ghs-pills">
      <em class="pill">拉取 ${Number(sum.pulled) || 0}</em>
      <em class="pill">推送 ${Number(sum.pushed) || 0}</em>
      ${sum.conflicts ? `<em class="pill badge-amber">冲突副本 ${sum.conflicts}</em>` : ''}
      <em class="pill">共 ${Number(sum.totalRecords) || 0} 条</em>
      ${g.lastCommitSha ? `<em class="pill">提交 ${esc(g.lastCommitSha.slice(0, 7))}</em>` : ''}
    </div>` : '';
    const actions = [];
    if (g.configured) {
      actions.push(`<button type="button" class="solid ${runBusy ? 'is-busy' : ''}" data-a="st_ghs_run" data-id="sync" ${anyBusy ? 'disabled' : ''}>${C.icon('RefreshCw')}${runBusy ? '同步中…' : '立即同步'}</button>`);
      actions.push(`<button type="button" class="soft ${testBusy ? 'is-busy' : ''}" data-a="st_ghs_test" ${anyBusy ? 'disabled' : ''}>${C.icon(testBusy ? 'RefreshCw' : 'ShieldCheck')}${testBusy ? '检测中…' : '测试连接'}</button>`);
      actions.push(C.btn('st_ghs_auto', g.autoSync ? '自动同步：开' : '自动同步：关', 'CheckCircle2', 'soft', g.autoSync ? '0' : '1'));
      actions.push(`<button type="button" class="plain ${histBusy ? 'is-busy' : ''}" data-a="st_ghs_hist" ${anyBusy ? 'disabled' : ''}>${C.icon(histBusy ? 'RefreshCw' : 'History')}${histBusy ? '读取中…' : '云端记录'}</button>`);
      actions.push(C.btn('st_ghs_cfg_open', '修改配置', 'Settings2', 'plain'));
    } else {
      actions.push(C.btn('st_ghs_cfg_open', '配置私有仓库与 Token', 'Settings2', 'solid'));
    }
    return `<section class="card ghs-card">
      <h2>${C.icon('CloudCheck', 21)}GitHub 私有仓库云同步<span class="dot">${esc(statusText)}</span></h2>
      ${g.configured
        ? `<p>私有仓库 <code>${esc(g.repo)}</code> · 分支 <code>${esc(g.branch || 'main')}</code> · 路径 <code>${esc(g.filePath || 'inkdesk/library.json')}</code> · Token <code>${esc(g.tokenMask || '已配置')}</code>${g.lastSyncAt ? ` · 最近同步：${esc(C.when(g.lastSyncAt))}` : ''}</p>`
        : `<p>通过你自己的 GitHub <strong>私有（Private）仓库</strong>（如 <code>owner/my-private-notes</code>）在电脑与手机间跨网双向同步书库，支持离线三方合并与冲突副本保留。</p>`}
      ${pills}
      <div class="row wrap">${actions.join('')}</div>
      ${g.lastError ? `<p class="warn">${esc(g.lastError)}</p>` : ''}
      <p><small>强制校验目标仓库为 Private（拒绝向公开仓库推送）；Token 仅保存在本机配置中，不会随书稿上传。</small></p>
    </section>`;
  }

  function openGitHubSyncModal() {
    const esc = C.esc;
    const g = C.getState?.()?.githubSync || {};
    C.pop('配置 GitHub 私有仓库云同步', `
      <label class="field">GitHub 私有仓库（owner/repo）<input id="ghsRepo" maxlength="201" placeholder="例如：owner/my-private-notes" value="${esc(g.repo || '')}" autocomplete="off"></label>
      <div class="grid2">
        <label class="field">分支名称<input id="ghsBranch" maxlength="100" placeholder="main" value="${esc(g.branch || 'main')}" autocomplete="off"></label>
        <label class="field">远端同步文件路径<input id="ghsPath" maxlength="200" placeholder="inkdesk/library.json" value="${esc(g.filePath || 'inkdesk/library.json')}" autocomplete="off"></label>
      </div>
      <label class="field">Personal Access Token（细粒度令牌）
        <input id="ghsToken" type="password" maxlength="300" autocomplete="off" placeholder="${g.hasToken ? '已保存 ' + esc(g.tokenMask) + '，留空保持不变' : '粘贴 github_pat_... 或 ghp_...'}">
      </label>
      <p class="ghs-hint">推荐在 GitHub → Settings → Developer settings → Fine-grained tokens 中创建令牌，<strong>Repository access 仅选择该私有仓库</strong>，并在 Permissions 中开启 <code>Contents: Read and write</code>。</p>
      <label class="row ghs-chk"><input id="ghsAuto" type="checkbox" ${g.autoSync ? 'checked' : ''}><span>开启自动云同步（启动及修改后自动节流合并）</span></label>
      <div class="row between wrap" style="margin-top:16px">
        ${g.hasToken ? C.btn('st_ghs_clear_tok', '清除 Token', 'Trash2', 'danger') : '<span></span>'}
        <div class="row">${C.btn('close', '取消', '', 'plain')}${C.btn('st_ghs_save_cfg', '保存配置', 'Check', 'solid')}</div>
      </div>`, 'wide-modal');
    document.querySelector('#ghsRepo')?.focus();
  }

  function openGitHubSyncHistoryModal(data) {
    const esc = C.esc;
    const list = Array.isArray(data?.commits) ? data.commits : [];
    const rows = list.length ? list.map(c => `
      <div class="ghs-commit-row">
        <div class="row between"><code>${esc(c.shortSha || '')}</code><small>${esc(c.date ? c.date.replace('T', ' ').replace('Z', ' UTC') : '')}</small></div>
        <b>${esc(c.message || '同步提交')}</b>
        ${c.author ? `<small>提交者：${esc(c.author)}</small>` : ''}
      </div>`).join('') : '<div class="empty-mini">该私有仓库目前尚无同步提交记录。</div>';
    C.pop('GitHub 云同步提交历史', `
      <p><small>仓库 <code>${esc(data?.repo || '')}</code> · 分支 <code>${esc(data?.branch || 'main')}</code> · 文件 <code>${esc(data?.filePath || '')}</code></small></p>
      <div class="ghs-commits">${rows}</div>
      <div class="row end" style="margin-top:14px">${C.btn('close', '关闭', 'Check', 'solid')}</div>`, 'wide-modal');
  }

  // ==================== 7.5 正文双版比对（左版 GPT / 右版 Gemini） ====================
  const cmpZhSeg = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
    : null;

  function cmpTokenize(str) {
    const s = String(str || '');
    if (!s) return [];
    let tokens;
    if (cmpZhSeg) {
      tokens = [];
      for (const part of cmpZhSeg.segment(s)) tokens.push(part.segment);
    } else {
      tokens = Array.from(s);
    }
    if (tokens.length > 900) {
      const clauses = s.match(/[^，。！？；：、\n]+[，。！？；：、\n]*/g);
      if (clauses && clauses.length <= 900) return clauses;
      const step = Math.ceil(tokens.length / 600);
      const chunked = [];
      for (let i = 0; i < tokens.length; i += step) chunked.push(tokens.slice(i, i + step).join(''));
      return chunked;
    }
    return tokens;
  }

  function cmpLcsDiff(a, b, eqFn = (x, y) => x === y) {
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && eqFn(a[start], b[start])) start++;
    while (endA > start && endB > start && eqFn(a[endA - 1], b[endB - 1])) { endA--; endB--; }
    const out = [];
    if (start > 0) out.push({ op: 'eq', a: a.slice(0, start), b: b.slice(0, start) });
    const midA = a.slice(start, endA), midB = b.slice(start, endB);
    const n = midA.length, m = midB.length;
    if (n === 0 && m > 0) out.push({ op: 'ins', a: [], b: midB });
    else if (m === 0 && n > 0) out.push({ op: 'del', a: midA, b: [] });
    else if (n > 0 && m > 0) {
      if (n * m > 450000) {
        out.push({ op: 'del', a: midA, b: [] });
        out.push({ op: 'ins', a: [], b: midB });
      } else {
        const cols = m + 1;
        const dp = new Int32Array((n + 1) * cols);
        for (let i = n - 1; i >= 0; i--) {
          const rowOff = i * cols, nextOff = (i + 1) * cols;
          for (let j = m - 1; j >= 0; j--) {
            if (eqFn(midA[i], midB[j])) dp[rowOff + j] = dp[nextOff + j + 1] + 1;
            else {
              const down = dp[nextOff + j], right = dp[rowOff + j + 1];
              dp[rowOff + j] = down >= right ? down : right;
            }
          }
        }
        let i = 0, j = 0;
        const pushOp = (op, itemA, itemB) => {
          const last = out[out.length - 1];
          if (last && last.op === op) {
            if (itemA !== undefined) last.a.push(itemA);
            if (itemB !== undefined) last.b.push(itemB);
          } else {
            out.push({ op, a: itemA !== undefined ? [itemA] : [], b: itemB !== undefined ? [itemB] : [] });
          }
        };
        while (i < n && j < m) {
          if (eqFn(midA[i], midB[j])) { pushOp('eq', midA[i], midB[j]); i++; j++; }
          else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) { pushOp('del', midA[i], undefined); i++; }
          else { pushOp('ins', undefined, midB[j]); j++; }
        }
        while (i < n) { pushOp('del', midA[i], undefined); i++; }
        while (j < m) { pushOp('ins', undefined, midB[j]); j++; }
      }
    }
    if (endA < a.length) {
      const tailA = a.slice(endA), tailB = b.slice(endB);
      const last = out[out.length - 1];
      if (last && last.op === 'eq') { last.a.push(...tailA); last.b.push(...tailB); }
      else out.push({ op: 'eq', a: tailA, b: tailB });
    }
    return out;
  }

  function cmpCleanupSegments(segs) {
    const merged = [];
    for (const s of segs) {
      if (!s.text) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev.op === s.op) prev.text += s.text;
      else merged.push({ op: s.op, text: s.text });
    }
    const out = [];
    for (let i = 0; i < merged.length; i++) {
      const cur = merged[i];
      if (cur.op === 'eq' && Array.from(cur.text).length <= 1 && i > 0 && i < merged.length - 1) {
        const prev = out[out.length - 1], next = merged[i + 1];
        if (prev && prev.op !== 'eq' && next && next.op !== 'eq') {
          out.push({ op: 'del', text: cur.text });
          out.push({ op: 'ins', text: cur.text });
          continue;
        }
      }
      out.push(cur);
    }
    const final = [];
    let delBuf = '', insBuf = '';
    const flushChg = () => {
      if (delBuf) final.push({ op: 'del', text: delBuf });
      if (insBuf) final.push({ op: 'ins', text: insBuf });
      delBuf = ''; insBuf = '';
    };
    for (const s of out) {
      if (s.op === 'eq') {
        flushChg();
        const prev = final[final.length - 1];
        if (prev && prev.op === 'eq') prev.text += s.text;
        else final.push({ op: 'eq', text: s.text });
      } else if (s.op === 'del') delBuf += s.text;
      else insBuf += s.text;
    }
    flushChg();
    return final;
  }

  function cmpDiffInline(leftStr, rightStr) {
    const raw = cmpLcsDiff(cmpTokenize(leftStr), cmpTokenize(rightStr));
    const segs = [];
    for (const h of raw) {
      if (h.op === 'eq') segs.push({ op: 'eq', text: h.a.join('') });
      else if (h.op === 'del') segs.push({ op: 'del', text: h.a.join('') });
      else segs.push({ op: 'ins', text: h.b.join('') });
    }
    return cmpCleanupSegments(segs);
  }

  function cmpSimilarity(a, b) {
    const sa = String(a || '').trim(), sb = String(b || '').trim();
    if (!sa && !sb) return 1;
    if (!sa || !sb) return 0;
    if (sa === sb) return 1;
    const toBg = s => {
      const ch = Array.from(s.replace(/\s+/g, '')), set = new Set();
      if (ch.length === 1) { set.add(ch[0]); return set; }
      for (let i = 0; i < ch.length - 1; i++) set.add(ch[i] + ch[i + 1]);
      return set;
    };
    const ba = toBg(sa), bb = toBg(sb);
    let inter = 0;
    for (const g of ba) if (bb.has(g)) inter++;
    return (2 * inter) / (ba.size + bb.size || 1);
  }

  function compareTexts(leftText, rightText) {
    const norm = s => String(s || '').replace(/\r\n?/g, '\n');
    const lNorm = norm(leftText), rNorm = norm(rightText);
    const leftParas = lNorm ? lNorm.split('\n') : [];
    const rightParas = rNorm ? rNorm.split('\n') : [];
    const rawBlocks = cmpLcsDiff(leftParas, rightParas, (x, y) => x.trim() === y.trim());
    const rows = [];
    let idx = 0, diffSeq = 0, equalCount = 0, changedCount = 0, leftOnlyCount = 0, rightOnlyCount = 0;
    for (let bi = 0; bi < rawBlocks.length; bi++) {
      const blk = rawBlocks[bi];
      if (blk.op === 'eq') {
        for (let k = 0; k < blk.a.length; k++) {
          const l = blk.a[k], r = blk.b[k];
          if (!l.trim() && !r.trim()) { rows.push({ index: idx++, type: 'blank', left: '', right: '', diffIndex: 0 }); continue; }
          equalCount++;
          rows.push({ index: idx++, type: 'equal', left: l, right: r, diffIndex: 0 });
        }
        continue;
      }
      let delList = [], insList = [];
      if (blk.op === 'del') {
        delList = blk.a.filter(s => s.trim() !== '');
        if (bi + 1 < rawBlocks.length && rawBlocks[bi + 1].op === 'ins') {
          insList = rawBlocks[bi + 1].b.filter(s => s.trim() !== '');
          bi++;
        }
      } else if (blk.op === 'ins') {
        insList = blk.b.filter(s => s.trim() !== '');
      }
      let li = 0, ri = 0;
      while (li < delList.length || ri < insList.length) {
        if (li < delList.length && ri < insList.length) {
          const lStr = delList[li], rStr = insList[ri];
          const simCur = cmpSimilarity(lStr, rStr);
          const simNextR = ri + 1 < insList.length ? cmpSimilarity(lStr, insList[ri + 1]) : 0;
          const simNextL = li + 1 < delList.length ? cmpSimilarity(delList[li + 1], rStr) : 0;
          if (simCur < 0.14 && simNextR >= 0.32 && simNextR > simCur + 0.18) {
            rightOnlyCount++;
            rows.push({ index: idx++, type: 'right_only', left: '', right: rStr, diffIndex: ++diffSeq, segments: [{ op: 'ins', text: rStr }] });
            ri++;
          } else if (simCur < 0.14 && simNextL >= 0.32 && simNextL > simCur + 0.18) {
            leftOnlyCount++;
            rows.push({ index: idx++, type: 'left_only', left: lStr, right: '', diffIndex: ++diffSeq, segments: [{ op: 'del', text: lStr }] });
            li++;
          } else {
            changedCount++;
            rows.push({ index: idx++, type: 'changed', left: lStr, right: rStr, diffIndex: ++diffSeq, similarity: Math.round(simCur * 100), segments: cmpDiffInline(lStr, rStr) });
            li++; ri++;
          }
        } else if (li < delList.length) {
          const lStr = delList[li++];
          leftOnlyCount++;
          rows.push({ index: idx++, type: 'left_only', left: lStr, right: '', diffIndex: ++diffSeq, segments: [{ op: 'del', text: lStr }] });
        } else {
          const rStr = insList[ri++];
          rightOnlyCount++;
          rows.push({ index: idx++, type: 'right_only', left: '', right: rStr, diffIndex: ++diffSeq, segments: [{ op: 'ins', text: rStr }] });
        }
      }
    }
    const separator = (/\n[ \t]*\n/.test(lNorm) || /\n[ \t]*\n/.test(rNorm)) ? '\n\n' : '\n';
    return {
      rows,
      separator,
      stats: {
        leftWords: C ? C.words(lNorm) : lNorm.replace(/\s/g, '').length,
        rightWords: C ? C.words(rNorm) : rNorm.replace(/\s/g, '').length,
        equal: equalCount,
        changed: changedCount,
        leftOnly: leftOnlyCount,
        rightOnly: rightOnlyCount,
        totalDiffs: changedCount + leftOnlyCount + rightOnlyCount,
        similarity: Math.round(cmpSimilarity(lNorm, rNorm) * 100),
      },
    };
  }

  function cmpBuildMerged(rows, picks, fallback, separator) {
    const sep = separator || (rows.some(r => r.type === 'blank') ? '\n\n' : '\n');
    const paras = [];
    for (const row of rows) {
      if (row.type === 'blank') continue;
      if (row.type === 'equal') { paras.push(row.left); continue; }
      const p = picks[row.index] || picks[String(row.index)] || fallback;
      if (p === 'skip') continue;
      if (p === 'left') { if (row.left) paras.push(row.left); }
      else if (p === 'right') { if (row.right) paras.push(row.right); }
      else if (p === 'both') { if (row.left) paras.push(row.left); if (row.right) paras.push(row.right); }
    }
    return paras.join(sep);
  }

  function readCompareMeta(r) {
    const c = r?.meta?.compare && typeof r.meta.compare === 'object' ? r.meta.compare : {};
    return {
      leftLabel: typeof c.leftLabel === 'string' && c.leftLabel.trim() ? c.leftLabel.trim() : 'GPT 版',
      rightLabel: typeof c.rightLabel === 'string' && c.rightLabel.trim() ? c.rightLabel.trim() : 'Gemini 版',
      leftText: typeof c.leftText === 'string' ? c.leftText : '',
      rightText: typeof c.rightText === 'string' ? c.rightText : '',
      updated: Number.isFinite(c.updated) ? c.updated : 0,
    };
  }

  function hasCompareData(r) {
    const c = r?.meta?.compare;
    return !!(c && typeof c === 'object' && (String(c.leftText || '').trim() || String(c.rightText || '').trim()));
  }

  function syncCompareButton(recId) {
    const r = recId ? C.find(recId) : null;
    const el = document.querySelector('.ed-cmp-btn');
    if (!el || !r) return;
    const has = hasCompareData(r);
    el.className = (has ? 'soft out-has-btn' : 'plain') + ' ed-out-btn ed-cmp-btn';
    el.innerHTML = `${C.icon('Columns2')}<span>比对</span>${has ? '<i class="out-dot" aria-label="已有比对内容"></i>' : ''}`;
  }

  function setCompareSaveHint(text) {
    const el = document.querySelector('#cmpSaveHint');
    if (el) el.textContent = text;
  }

  function scheduleCompareSave(recId) {
    cmpState.dirtyRecId = recId;
    setCompareSaveHint('正在保存…');
    clearTimeout(cmpState.saveTimer);
    cmpState.saveTimer = setTimeout(() => flushCompareSave(recId), 380);
  }

  function saveCompareFields(recId, nextCmp) {
    if (C.getEditing?.() === recId) C.saveEdit?.();
    const r = C.find(recId);
    if (!r) return null;
    const nextMeta = { ...(r.meta || {}) };
    if (nextCmp) nextMeta.compare = nextCmp;
    else delete nextMeta.compare;
    if (JSON.stringify(nextMeta).length > 1900000) {
      C.toast('双版比对文本过大，超出单条记录上限');
      return null;
    }
    const updated = C.revise(r, { meta: nextMeta });
    C.update([updated]);
    if (C.syncEditorOld) C.syncEditorOld(updated);
    syncCompareButton(recId);
    return updated;
  }

  function flushCompareSave(forceRecId = '') {
    clearTimeout(cmpState.saveTimer);
    cmpState.saveTimer = null;
    const recId = forceRecId || cmpState.dirtyRecId || '';
    cmpState.dirtyRecId = '';
    if (!recId) return false;
    const lTa = document.querySelector('#cmpLeftText');
    const rTa = document.querySelector('#cmpRightText');
    if (!lTa && !rTa) return false;
    const r = C.find(recId);
    if (!r) return false;
    const prev = readCompareMeta(r);
    const lLbl = (document.querySelector('#cmpLeftLabel')?.value || '').trim() || 'GPT 版';
    const rLbl = (document.querySelector('#cmpRightLabel')?.value || '').trim() || 'Gemini 版';
    const lTxt = lTa ? lTa.value : prev.leftText;
    const rTxt = rTa ? rTa.value : prev.rightText;
    if (prev.leftLabel === lLbl && prev.rightLabel === rLbl && prev.leftText === lTxt && prev.rightText === rTxt) {
      setCompareSaveHint('已自动保存');
      return false;
    }
    const ok = saveCompareFields(recId, { leftLabel: lLbl, rightLabel: rLbl, leftText: lTxt, rightText: rTxt, updated: Date.now() });
    if (ok) setCompareSaveHint('已自动保存');
    return !!ok;
  }

  function renderSegSide(segments, side) {
    const esc = C.esc;
    return (segments || []).map(s => {
      if (s.op === 'eq') return esc(s.text);
      if (side === 'left' && s.op === 'del') return `<del class="diff-del">${esc(s.text)}</del>`;
      if (side === 'right' && s.op === 'ins') return `<ins class="diff-ins">${esc(s.text)}</ins>`;
      return '';
    }).join('');
  }

  function renderSegUnified(segments) {
    const esc = C.esc;
    return (segments || []).map(s => {
      if (s.op === 'eq') return esc(s.text);
      if (s.op === 'del') return `<del class="diff-del">${esc(s.text)}</del>`;
      return `<ins class="diff-ins">${esc(s.text)}</ins>`;
    }).join('');
  }

  function effectivePick(row) {
    return cmpState.picks[row.index] || cmpState.fallback;
  }

  function renderRowPicks(row, data) {
    const esc = C.esc;
    const cur = effectivePick(row);
    const mk = (choiceKey, label) => `<button type="button" class="cmp-pick-btn ${cur === choiceKey ? 'on' : ''}" data-a="st_cmp_pick" data-id="${row.index}|${choiceKey}">${label}</button>`;
    if (row.type === 'changed') {
      return `${mk('left', '用左版')}${mk('right', '用右版')}${mk('both', '双留')}`;
    }
    if (row.type === 'left_only') {
      return `${mk('left', '保留左版')}${mk('skip', '舍弃')}`;
    }
    return `${mk('right', '采纳右版')}${mk('skip', '舍弃')}`;
  }

  function openCompareModal(recId, opts = {}) {
    flushCompareSave();
    if (!C.find(recId) && C.getEditing?.() === recId) C.saveEdit?.(true);
    else if (C.getEditing?.() === recId) C.saveEdit?.();
    const r = C.find(recId);
    if (!r) return;
    const data = readCompareMeta(r);
    const freshRecord = cmpState.recId !== r.id;
    if (freshRecord) {
      cmpState.recId = r.id;
      cmpState.picks = {};
      cmpState.onlyDiffs = false;
      cmpState.focusIdx = 0;
      cmpState.fallback = 'left';
      cmpState.importOpen = false;
      cmpState.tab = (data.leftText.trim() && data.rightText.trim()) ? 'diff' : 'edit';
    } else if (opts.fromOpen) {
      cmpState.importOpen = false;
      cmpState.tab = (data.leftText.trim() && data.rightText.trim()) ? 'diff' : 'edit';
    }
    if (opts.tab) cmpState.tab = opts.tab;

    const esc = C.esc;
    const cmp = compareTexts(data.leftText, data.rightText);
    const st = cmp.stats;
    const hasAny = !!(data.leftText.trim() || data.rightText.trim());
    const tabBtn = (k, label) => `<button type="button" class="${cmpState.tab === k ? 'on' : ''}" data-a="st_cmp_tab" data-id="${k}">${label}</button>`;

    let mainHtml = '';
    if (cmpState.tab === 'edit') {
      const importList = C.getItems()
        .filter(x => !x.deleted && ['chapter', 'scene', 'idea', 'role', 'lore', 'event'].includes(x.type) && x.body.trim())
        .sort((a, b) => b.updated - a.updated)
        .slice(0, 60);
      const importBar = cmpState.importOpen ? `<div class="cmp-import-bar row wrap">
        <select id="cmpImportRec" aria-label="选择要导入的记录">
          ${importList.length
            ? importList.map(x => `<option value="${esc(x.id)}">[${esc(C.kinds[x.type]?.[2] || x.type)}] ${esc(x.title || x.body.slice(0, 22) || '未命名')} (${C.words(x.body)}字)</option>`).join('')
            : '<option value="">当前书库暂无带正文的记录</option>'}
        </select>
        ${C.btn('st_cmp_import', '填入左版', 'ArrowLeft', 'soft', 'left')}
        ${C.btn('st_cmp_import', '填入右版', 'ArrowRight', 'soft', 'right')}
      </div>` : '';

      mainHtml = `<div class="cmp-edit-wrap">
        <div class="row between wrap cmp-edit-bar">
          <div class="row wrap" style="gap:6px">
            ${C.btn('st_cmp_swap', '交换左右', 'RefreshCw', 'soft')}
            ${C.btn('st_cmp_import_toggle', cmpState.importOpen ? '收起导入' : '从章节/副本导入', 'FolderOpen', 'soft')}
            ${hasAny ? C.btn('st_cmp_clear', '清空两版', 'Trash2', 'plain') : ''}
          </div>
          ${C.btn('st_cmp_tab', '开始比对差异', 'Columns2', 'solid', 'diff')}
        </div>
        ${importBar}
        <div class="cmp-inputs">
          <section class="cmp-pane cmp-pane-left">
            <div class="cmp-pane-head">
              <span class="cmp-dot-l"></span>
              <input id="cmpLeftLabel" class="cmp-label-in" maxlength="60" data-cmp-rec="${esc(r.id)}" aria-label="左侧版本名称" value="${esc(data.leftLabel)}">
              <small id="cmpLeftWc" class="cmp-wc">${st.leftWords.toLocaleString()} 字</small>
              ${C.btn('st_cmp_load_cur', '载入当前正文', 'FileText', 'link', 'left')}
            </div>
            <textarea id="cmpLeftText" class="cmp-area" data-cmp-rec="${esc(r.id)}" spellcheck="false" placeholder="在此粘贴左侧版本正文（默认 GPT 写的版本）…">${esc(data.leftText)}</textarea>
          </section>
          <section class="cmp-pane cmp-pane-right">
            <div class="cmp-pane-head">
              <span class="cmp-dot-r"></span>
              <input id="cmpRightLabel" class="cmp-label-in" maxlength="60" data-cmp-rec="${esc(r.id)}" aria-label="右侧版本名称" value="${esc(data.rightLabel)}">
              <small id="cmpRightWc" class="cmp-wc">${st.rightWords.toLocaleString()} 字</small>
              ${C.btn('st_cmp_load_cur', '载入当前正文', 'FileText', 'link', 'right')}
            </div>
            <textarea id="cmpRightText" class="cmp-area" data-cmp-rec="${esc(r.id)}" spellcheck="false" placeholder="在此粘贴右侧版本正文（默认 Gemini 写的版本）…">${esc(data.rightText)}</textarea>
          </section>
        </div>
      </div>`;
    } else if (cmpState.tab === 'merged') {
      const mergedText = cmpBuildMerged(cmp.rows, cmpState.picks, cmpState.fallback, cmp.separator);
      mainHtml = `<div class="cmp-merged-wrap">
        <div class="row between wrap cmp-merged-bar">
          <small>已按你在比对页逐段点选的采纳规则合成（共 <strong>${C.words(mergedText).toLocaleString()}</strong> 字）</small>
          ${C.btn('st_cmp_tab', '返回逐段微调', 'Columns2', 'soft', 'diff')}
        </div>
        <div class="cmp-merged-box md-view">${mergedText.trim() ? renderMarkdown(mergedText) : '<div class="md-empty">当前合并结果为空，请先在「填入两版」或「并排比对」中选择保留内容。</div>'}</div>
      </div>`;
    } else {
      const diffRows = cmp.rows.filter(row => row.type !== 'equal' && row.type !== 'blank');
      const visibleRows = cmp.rows.filter(row => row.type !== 'blank' && (!cmpState.onlyDiffs || row.type !== 'equal'));
      if (cmpState.focusIdx > diffRows.length) cmpState.focusIdx = diffRows.length;
      const focusLabel = diffRows.length ? `${cmpState.focusIdx || 1} / ${diffRows.length}` : '0 / 0';
      const layoutCls = cmpState.mobileLayout === 'unified' ? 'is-unified' : 'is-split';

      let bodyHtml = '';
      if (!hasAny) {
        bodyHtml = `<div class="cmp-empty">
          <p>还没有填入左右两版正文。左边放 <strong>GPT</strong> 写的版本，右边放 <strong>Gemini</strong> 写的版本，系统会自动标出所有不同的词句。</p>
          ${C.btn('st_cmp_tab', '立即填入两版正文', 'Pencil', 'solid', 'edit')}
        </div>`;
      } else if (st.totalDiffs === 0 && cmpState.onlyDiffs) {
        bodyHtml = `<div class="cmp-same-box">${C.icon('CheckCircle2', 20)}<span>左右两版正文完全一致，没有任何差异。</span></div>`;
      } else {
        const sameNote = st.totalDiffs === 0
          ? `<div class="cmp-same-box">${C.icon('CheckCircle2', 18)}<span>左右两版正文完全一致，没有任何差异。</span></div>` : '';

        if (cmpState.mobileLayout === 'unified') {
          const rowsHtml = visibleRows.map(row => {
            if (row.type === 'equal') {
              return `<div class="cmp-u-row cmp-row-equal"><div class="cmp-u-text">${esc(row.left)}</div></div>`;
            }
            const tag = row.type === 'changed' ? `差异 #${row.diffIndex} · 改写` : row.type === 'left_only' ? `差异 #${row.diffIndex} · 仅${esc(data.leftLabel)}` : `差异 #${row.diffIndex} · 仅${esc(data.rightLabel)}`;
            const isFocus = cmpState.focusIdx === row.diffIndex;
            return `<div class="cmp-u-row cmp-row-${row.type} ${isFocus ? 'is-focus' : ''}" data-diff-seq="${row.diffIndex}">
              <div class="cmp-row-bar">
                <span class="cmp-diff-tag">${tag}</span>
                <div class="cmp-picks">${renderRowPicks(row, data)}</div>
              </div>
              <div class="cmp-u-text">${renderSegUnified(row.segments)}</div>
            </div>`;
          }).join('');
          bodyHtml = `${sameNote}<div class="cmp-unified">${rowsHtml}</div>`;
        } else {
          const rowsHtml = visibleRows.map(row => {
            if (row.type === 'equal') {
              return `<div class="cmp-row cmp-row-equal">
                <div class="cmp-cell cmp-cell-eq">${esc(row.left)}</div>
                <div class="cmp-cell cmp-cell-eq">${esc(row.right)}</div>
              </div>`;
            }
            const curPick = effectivePick(row);
            const leftChosen = curPick === 'left' || curPick === 'both';
            const rightChosen = curPick === 'right' || curPick === 'both';
            const tag = row.type === 'changed'
              ? `差异 #${row.diffIndex} · 改写（相似度 ${row.similarity}%）`
              : row.type === 'left_only'
                ? `差异 #${row.diffIndex} · 仅左版有`
                : `差异 #${row.diffIndex} · 仅右版有`;
            const isFocus = cmpState.focusIdx === row.diffIndex;
            const leftHtml = row.type === 'right_only'
              ? '<span class="cmp-empty-slot">（左版无此段）</span>'
              : renderSegSide(row.segments, 'left');
            const rightHtml = row.type === 'left_only'
              ? '<span class="cmp-empty-slot">（右版无此段）</span>'
              : renderSegSide(row.segments, 'right');
            return `<div class="cmp-diff-block cmp-row-${row.type} ${isFocus ? 'is-focus' : ''}" data-diff-seq="${row.diffIndex}">
              <div class="cmp-row-bar">
                <span class="cmp-diff-tag">${tag}</span>
                <div class="cmp-picks">${renderRowPicks(row, data)}</div>
              </div>
              <div class="cmp-row">
                <div class="cmp-cell cmp-cell-l ${row.type === 'right_only' ? 'cmp-cell-empty' : ''} ${leftChosen && row.left ? 'is-chosen' : ''} ${curPick === 'skip' ? 'is-skipped' : ''}">${leftHtml}</div>
                <div class="cmp-cell cmp-cell-r ${row.type === 'left_only' ? 'cmp-cell-empty' : ''} ${rightChosen && row.right ? 'is-chosen' : ''} ${curPick === 'skip' ? 'is-skipped' : ''}">${rightHtml}</div>
              </div>
            </div>`;
          }).join('');
          bodyHtml = `${sameNote}<div class="cmp-grid">
            <div class="cmp-col-heads">
              <div class="cmp-col-head cmp-head-l"><span class="cmp-dot-l"></span><strong>${esc(data.leftLabel)}</strong><small>${st.leftWords.toLocaleString()} 字</small></div>
              <div class="cmp-col-head cmp-head-r"><span class="cmp-dot-r"></span><strong>${esc(data.rightLabel)}</strong><small>${st.rightWords.toLocaleString()} 字</small></div>
            </div>
            <div class="cmp-rows">${rowsHtml}</div>
          </div>`;
        }
      }

      mainHtml = `<div class="cmp-diff-wrap ${layoutCls}">
        <div class="cmp-toolbar row between wrap">
          <div class="row wrap cmp-tb-grp">
            <button type="button" class="${cmpState.onlyDiffs ? 'solid' : 'soft'} cmp-sm-btn" data-a="st_cmp_only">${cmpState.onlyDiffs ? '仅看差异：开' : '只看差异'}</button>
            <div class="cmp-nav-grp">
              <button type="button" class="soft cmp-sm-btn" data-a="st_cmp_nav" data-id="prev" ${diffRows.length ? '' : 'disabled'}>上一处</button>
              <span class="cmp-nav-cnt">${focusLabel}</span>
              <button type="button" class="soft cmp-sm-btn" data-a="st_cmp_nav" data-id="next" ${diffRows.length ? '' : 'disabled'}>下一处</button>
            </div>
            <button type="button" class="soft cmp-sm-btn cmp-layout-btn" data-a="st_cmp_layout">${cmpState.mobileLayout === 'unified' ? '切换左右并排' : '切换上下整合'}</button>
          </div>
          <div class="row wrap cmp-tb-grp">
            <button type="button" class="plain cmp-sm-btn" data-a="st_cmp_pick_all" data-id="left">全选左版</button>
            <button type="button" class="plain cmp-sm-btn" data-a="st_cmp_pick_all" data-id="right">全选右版</button>
          </div>
        </div>
        <div class="cmp-legend">
          <span><del class="diff-del">红底标记</del> 左版（${esc(data.leftLabel)}）不同/删去内容</span>
          <span><ins class="diff-ins">绿底标记</ins> 右版（${esc(data.rightLabel)}）不同/新增内容</span>
        </div>
        <div class="cmp-scroll" id="cmpScroll">${bodyHtml}</div>
      </div>`;
    }

    const statsHtml = `<div class="cmp-stats">
      <span class="cmp-pill cmp-pill-l">左 · ${esc(data.leftLabel)} ${st.leftWords}字</span>
      <span class="cmp-pill cmp-pill-r">右 · ${esc(data.rightLabel)} ${st.rightWords}字</span>
      <span class="cmp-pill cmp-pill-chg">差异 ${st.totalDiffs} 处${st.changed ? `（改写 ${st.changed}）` : ''}</span>
      ${st.leftOnly ? `<span class="cmp-pill cmp-pill-del">仅左 ${st.leftOnly}</span>` : ''}
      ${st.rightOnly ? `<span class="cmp-pill cmp-pill-ins">仅右 ${st.rightOnly}</span>` : ''}
      ${hasAny ? `<span class="cmp-pill">相似度 ${st.similarity}%</span>` : ''}
    </div>`;

    C.pop('正文双版比对 · ' + esc(r.title || C.kinds[r.type]?.[2] || '未命名'), `
      <div class="cmp-top row between wrap">
        <div class="seg cmp-tabs">${tabBtn('diff', '并排比对')}${tabBtn('edit', '填入两版')}${tabBtn('merged', '合并预览')}</div>
        <small id="cmpSaveHint" class="out-save-hint">${cmpState.tab === 'edit' ? '输入即自动保存' : '双版已保存，可跨端同步'}</small>
      </div>
      ${statsHtml}
      <div class="cmp-body">${mainHtml}</div>
      <div class="cmp-foot row between wrap">
        <div class="row wrap cmp-apply-grp">
          ${data.leftText.trim() ? `<button type="button" class="soft cmp-sm-btn" data-a="st_cmp_apply" data-id="left">全用${esc(data.leftLabel)}写入正文</button>` : ''}
          ${data.rightText.trim() ? `<button type="button" class="soft cmp-sm-btn" data-a="st_cmp_apply" data-id="right">全用${esc(data.rightLabel)}写入正文</button>` : ''}
          ${hasAny ? `<button type="button" class="solid cmp-sm-btn" data-a="st_cmp_apply" data-id="merge">${C.icon('Check', 16)}采纳合并结果写入正文</button>` : ''}
        </div>
        ${C.btn('close', '关闭', '', 'plain')}
      </div>`, 'cmp-modal');

    if (cmpState.tab === 'diff' && cmpState.focusIdx > 0) {
      const target = document.querySelector(`#cmpScroll [data-diff-seq="${cmpState.focusIdx}"]`);
      if (target) target.scrollIntoView({ block: 'nearest' });
    }
  }

  // ==================== 7. 角色卡图片（头像与图集） ====================
  function renderRoleMediaBar(r) {
    if (!r || r.type !== 'role') return '';
    const esc = C.esc;
    const av = roleAvatar(r);
    const images = Array.isArray(r.meta?.images) ? r.meta.images.filter(x => safeImg(x.dataUrl)) : [];
    const col = safeColor(r.meta?.color, factionColor(r.meta?.faction || r.tag));
    const thumbs = images.map(img => {
      const isMain = av && img.dataUrl === av;
      return `<button type="button" class="role-gal-item ${isMain ? 'main' : ''}" data-a="st_role_img_view" data-id="${esc(r.id + '|' + img.id)}" title="${esc(img.caption || '点击查看大图')}">
        <img src="${safeImg(img.dataUrl)}" alt="${esc(img.caption || '角色图片')}">
        ${isMain ? '<em>头像</em>' : ''}
      </button>`;
    }).join('');
    return `<section class="role-media-bar" id="roleMediaBar">
      <div class="role-avatar-lg" style="background:${col}">${av ? `<img src="${av}" alt="${esc(r.title || '角色头像')}">` : esc((r.title || '角').slice(0, 1))}</div>
      <div class="role-media-main">
        <div class="row between wrap">
          <div class="row"><strong>角色形象与图集</strong><small>${images.length} / 8 张</small></div>
          ${images.length < 8 ? C.btn('st_role_img_pick', '添加图片', 'Upload', 'soft', r.id) : '<small>已达 8 张上限</small>'}
        </div>
        ${images.length ? `<div class="role-gallery">${thumbs}</div>` : '<small class="role-media-hint">支持 PNG / JPG / WebP / GIF，自动压缩体积并随书库离线同步到手机。</small>'}
      </div>
    </section>`;
  }

  function openRoleImageModal(roleId, imgId) {
    const r = C.find(roleId);
    const img = r && Array.isArray(r.meta?.images) ? r.meta.images.find(x => x.id === imgId) : null;
    if (!r || !img || !safeImg(img.dataUrl)) return;
    const isMain = roleAvatar(r) === img.dataUrl;
    C.pop(C.esc(img.caption || '角色配图'), `
      <div class="role-lightbox"><img class="role-lightbox-img" src="${safeImg(img.dataUrl)}" alt="${C.esc(img.caption || '角色图片')}"></div>
      <label class="field">图片说明（可选）<input id="roleImgCap" maxlength="120" placeholder="如：正装立绘 / 战斗造型 / 武器设定" value="${C.esc(img.caption || '')}"></label>
      <div class="row between wrap">
        ${C.btn('st_role_img_del', '删除图片', 'Trash2', 'danger', r.id + '|' + img.id)}
        <div class="row">
          ${!isMain ? C.btn('st_role_img_avatar', '设为主头像', 'Check', 'soft', r.id + '|' + img.id) : '<span class="badge badge-green">当前头像</span>'}
          ${C.btn('st_role_img_cap', '保存说明', 'Save', 'solid', r.id + '|' + img.id)}
        </div>
      </div>`, 'wide-modal');
  }

  function compressImage(rawUrl) {
    return new Promise((resolve, reject) => {
      if (!IMG_RE.test(rawUrl)) return reject(Error('仅支持 PNG / JPG / WebP / GIF 图片'));
      // GIF 保留原图（不超过上限）以免丢失动效
      if (rawUrl.startsWith('data:image/gif;')) {
        if (rawUrl.length > 1050000) return reject(Error('GIF 图片过大，请控制在 750 KB 以内'));
        return resolve(rawUrl);
      }
      const img = new Image();
      img.onload = () => {
        try {
          const maxSide = 960;
          let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          if (!w || !h) return resolve(rawUrl);
          if (w <= maxSide && h <= maxSide && rawUrl.length <= 280000) return resolve(rawUrl);
          const scale = Math.min(1, maxSide / Math.max(w, h));
          w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          let out = cv.toDataURL('image/webp', 0.82);
          if (!out.startsWith('data:image/webp;') || out.length > 720000) out = cv.toDataURL('image/jpeg', 0.82);
          if (out.length > 980000) out = cv.toDataURL('image/jpeg', 0.65);
          if (out.length > 1050000) return reject(Error('图片压缩后仍超过 750 KB，请换一张较小图片'));
          resolve(out);
        } catch { resolve(rawUrl); }
      };
      img.onerror = () => reject(Error('无法读取图片，请确认文件未损坏'));
      img.src = rawUrl;
    });
  }

  async function handlePickedImage(rawUrl, fileName = '') {
    const roleId = pickingRoleId || C.getEditing?.() || '';
    pickingRoleId = '';
    let r = C.find(roleId);
    if (!r && C.getEditing && C.getEditing() === roleId) {
      C.saveEdit?.(true);
      r = C.find(roleId);
    }
    if (!r || r.type !== 'role') return C.toast('请先打开或保存角色卡');
    try {
      const dataUrl = await compressImage(rawUrl);
      const m = { ...(r.meta || {}) };
      const images = Array.isArray(m.images) ? m.images.map(x => ({ ...x })) : [];
      if (images.length >= 8) return C.toast('单个角色卡最多保存 8 张图片');
      const caption = fileName ? fileName.replace(/\.[^.]+$/, '').slice(0, 60) : '';
      images.push({ id: 'img_' + C.uuid(), caption, dataUrl, created: Date.now() });
      m.images = images;
      if (!safeImg(m.avatar)) m.avatar = dataUrl;
      const updated = C.revise(r, { meta: m });
      C.update([updated]);
      if (C.syncEditorOld) C.syncEditorOld(updated);
      const bar = document.querySelector('#roleMediaBar');
      if (bar) bar.outerHTML = renderRoleMediaBar(updated);
      else C.render();
      C.toast('已添加到角色卡图集');
    } catch (e) {
      C.toast(e.message || '图片处理失败');
    }
  }

  // ==================== Action 分发 ====================
  function handleAction(a, d) {
    switch (a) {
      // 正文双版比对（左 GPT / 右 Gemini）
      case 'st_cmp_open': {
        const targetId = d || C.getEditing?.() || '';
        if (targetId) openCompareModal(targetId, { fromOpen: true });
        return true;
      }
      case 'st_cmp_tab': {
        flushCompareSave();
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: d || 'diff' });
        return true;
      }
      case 'st_cmp_only': {
        cmpState.onlyDiffs = !cmpState.onlyDiffs;
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: 'diff' });
        return true;
      }
      case 'st_cmp_layout': {
        cmpState.mobileLayout = cmpState.mobileLayout === 'unified' ? 'split' : 'unified';
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: 'diff' });
        return true;
      }
      case 'st_cmp_nav': {
        const r = C.find(cmpState.recId);
        if (!r) return true;
        const data = readCompareMeta(r);
        const total = compareTexts(data.leftText, data.rightText).stats.totalDiffs;
        if (!total) return true;
        if (d === 'prev') cmpState.focusIdx = cmpState.focusIdx <= 1 ? total : cmpState.focusIdx - 1;
        else cmpState.focusIdx = cmpState.focusIdx >= total ? 1 : cmpState.focusIdx + 1;
        openCompareModal(cmpState.recId, { tab: 'diff' });
        return true;
      }
      case 'st_cmp_pick': {
        const [idxStr, pickVal] = d.split('|');
        cmpState.picks[idxStr] = pickVal;
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: 'diff' });
        return true;
      }
      case 'st_cmp_pick_all': {
        cmpState.fallback = d === 'right' ? 'right' : 'left';
        cmpState.picks = {};
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: 'diff' });
        C.toast(cmpState.fallback === 'right' ? '已全部默认采纳右版' : '已全部默认采纳左版');
        return true;
      }
      case 'st_cmp_swap': {
        flushCompareSave();
        const r = C.find(cmpState.recId);
        if (!r) return true;
        const cur = readCompareMeta(r);
        saveCompareFields(r.id, {
          leftLabel: cur.rightLabel,
          rightLabel: cur.leftLabel,
          leftText: cur.rightText,
          rightText: cur.leftText,
          updated: Date.now(),
        });
        cmpState.picks = {};
        openCompareModal(r.id, { tab: 'edit' });
        C.toast('已交换左右两版');
        return true;
      }
      case 'st_cmp_load_cur': {
        flushCompareSave();
        const r = C.find(cmpState.recId);
        if (!r) return true;
        const bodyNow = C.getEditing?.() === r.id ? (document.querySelector('#body')?.value ?? r.body) : r.body;
        if (!bodyNow.trim()) { C.toast('当前正文为空'); return true; }
        const cur = readCompareMeta(r);
        const next = { ...cur, updated: Date.now() };
        if (d === 'right') next.rightText = bodyNow;
        else next.leftText = bodyNow;
        saveCompareFields(r.id, next);
        openCompareModal(r.id, { tab: 'edit' });
        C.toast(d === 'right' ? '已载入当前正文到右版' : '已载入当前正文到左版');
        return true;
      }
      case 'st_cmp_import_toggle': {
        flushCompareSave();
        cmpState.importOpen = !cmpState.importOpen;
        if (cmpState.recId) openCompareModal(cmpState.recId, { tab: 'edit' });
        return true;
      }
      case 'st_cmp_import': {
        flushCompareSave();
        const srcId = document.querySelector('#cmpImportRec')?.value || '';
        const src = C.find(srcId), r = C.find(cmpState.recId);
        if (!src || !r) { C.toast('请先选择要导入的记录'); return true; }
        const cur = readCompareMeta(r);
        const next = { ...cur, updated: Date.now() };
        if (d === 'right') next.rightText = src.body;
        else next.leftText = src.body;
        saveCompareFields(r.id, next);
        cmpState.importOpen = false;
        openCompareModal(r.id, { tab: 'edit' });
        C.toast(`已将「${src.title || '选中记录'}」导入${d === 'right' ? '右版' : '左版'}`);
        return true;
      }
      case 'st_cmp_clear': {
        flushCompareSave();
        const r = C.find(cmpState.recId);
        if (!r) return true;
        saveCompareFields(r.id, null);
        cmpState.picks = {};
        cmpState.focusIdx = 0;
        openCompareModal(r.id, { tab: 'edit' });
        C.toast('已清空双版比对内容');
        return true;
      }
      case 'st_cmp_apply': {
        flushCompareSave();
        const r = C.find(cmpState.recId);
        if (!r) return true;
        const data = readCompareMeta(r);
        let nextBody = '';
        let label = '';
        if (d === 'left') {
          if (!data.leftText.trim()) { C.toast('左版内容为空'); return true; }
          nextBody = data.leftText;
          label = data.leftLabel;
        } else if (d === 'right') {
          if (!data.rightText.trim()) { C.toast('右版内容为空'); return true; }
          nextBody = data.rightText;
          label = data.rightLabel;
        } else {
          const cmp = compareTexts(data.leftText, data.rightText);
          nextBody = cmpBuildMerged(cmp.rows, cmpState.picks, cmpState.fallback, cmp.separator);
          label = '合并结果';
        }
        const updated = C.revise(r, { body: nextBody });
        C.update([updated]);
        if (C.getEditing?.() === r.id && C.setEditorBody) C.setEditorBody(updated);
        else if (!C.getEditing?.()) C.render();
        C.closePop(true);
        C.toast(`已将「${label}」写入正文（${C.words(nextBody)} 字）`);
        return true;
      }

      // 角色卡图片
      case 'st_role_img_pick': {
        if (!C.find(d) && C.saveEdit) C.saveEdit(true);
        pickingRoleId = d;
        if (window.InkDeskBridge?.pickImage) window.InkDeskBridge.pickImage();
        else document.querySelector('#imgPicker')?.click();
        return true;
      }
      case 'st_role_img_view': { const [rid, iid] = d.split('|'); openRoleImageModal(rid, iid); return true; }
      case 'st_role_img_avatar': {
        const [rid, iid] = d.split('|'), r = C.find(rid);
        const img = r && (r.meta?.images || []).find(x => x.id === iid);
        if (!r || !img) return true;
        const updated = C.revise(r, { meta: { ...(r.meta || {}), avatar: img.dataUrl } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        const bar = document.querySelector('#roleMediaBar');
        if (bar) bar.outerHTML = renderRoleMediaBar(updated);
        openRoleImageModal(rid, iid);
        C.toast('已设为角色主头像');
        return true;
      }
      case 'st_role_img_cap': {
        const [rid, iid] = d.split('|'), r = C.find(rid);
        if (!r) return true;
        const cap = document.querySelector('#roleImgCap')?.value.trim() || '';
        const images = (r.meta?.images || []).map(x => x.id === iid ? { ...x, caption: cap } : x);
        const updated = C.revise(r, { meta: { ...(r.meta || {}), images } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        const bar = document.querySelector('#roleMediaBar');
        if (bar) bar.outerHTML = renderRoleMediaBar(updated);
        C.closePop();
        C.toast('已保存图片说明');
        return true;
      }
      case 'st_role_img_del': {
        const [rid, iid] = d.split('|'), r = C.find(rid);
        if (!r) return true;
        const prev = r.meta || {};
        const removed = (prev.images || []).find(x => x.id === iid);
        const images = (prev.images || []).filter(x => x.id !== iid);
        const nextMeta = { ...prev, images };
        if (removed && nextMeta.avatar === removed.dataUrl) {
          if (images[0]?.dataUrl) nextMeta.avatar = images[0].dataUrl;
          else delete nextMeta.avatar;
        }
        const updated = C.revise(r, { meta: nextMeta });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        const bar = document.querySelector('#roleMediaBar');
        if (bar) bar.outerHTML = renderRoleMediaBar(updated);
        C.closePop();
        C.toast('已删除角色图片');
        return true;
      }
      // 章节细纲
      case 'st_ch_outline': {
        if (C.getEditing?.()) C.saveEdit?.();
        modalMdPreview = false;
        openChapterOutlineModal(d);
        return true;
      }
      case 'st_out_write': {
        flushOutlineSave();
        const ch = C.find(d);
        if (!ch) return true;
        edOutlineOpen = true;
        edOutlineTab = 'read';
        try { localStorage.edOutline = 'open'; } catch {}
        C.openEditor(ch, { keepOutlineState: true });
        return true;
      }
      case 'st_ed_outline': {
        flushOutlineSave();
        edOutlineOpen = !edOutlineOpen;
        try { localStorage.edOutline = edOutlineOpen ? 'open' : 'closed'; } catch {}
        const cur = C.getEditing ? C.find(C.getEditing()) : null;
        const ch = outlineChapterFor(cur);
        if (cur && ch) {
          if (edOutlineOpen && !chapterHasOutline(ch)) edOutlineTab = 'long';
          else if (edOutlineOpen) edOutlineTab = 'read';
          C.saveEdit?.();
          C.openEditor(C.find(cur.id) || cur, { keepOutlineState: true });
        }
        return true;
      }
      case 'st_ed_outline_tall': {
        edOutlineTall = !edOutlineTall;
        const panel = document.querySelector('#edOutline');
        if (panel) panel.classList.toggle('tall', edOutlineTall);
        const cur = C.getEditing ? C.find(C.getEditing()) : null;
        const ch = outlineChapterFor(cur);
        if (cur && ch) {
          const headBtn = panel?.querySelector('[data-a="st_ed_outline_tall"]');
          if (headBtn) {
            headBtn.title = edOutlineTall ? '降低高度' : '增高细纲';
            headBtn.setAttribute('aria-label', headBtn.title);
            headBtn.innerHTML = C.icon(edOutlineTall ? 'ChevronUp' : 'ChevronDown');
          }
        }
        return true;
      }
      case 'st_ed_out_tab': {
        flushOutlineSave();
        edOutlineTab = d || 'read';
        const edPanel = document.querySelector('#edOutline');
        if (edPanel?.dataset.chId) refreshOutlineUi(edPanel.dataset.chId);
        return true;
      }
      case 'st_mo_out_tab': {
        flushOutlineSave();
        const [chId, tab] = d.split('|');
        modalOutlineTab = tab || 'long';
        if (chId) openChapterOutlineModal(chId);
        return true;
      }
      case 'st_out_md_prev': {
        flushOutlineSave();
        modalMdPreview = !modalMdPreview;
        if (d) openChapterOutlineModal(d);
        return true;
      }
      case 'st_out_ins': {
        const [chId, prefix, idxRaw] = d.split('|');
        const snip = OUT_SNIPPETS[Number(idxRaw)]?.[1];
        const ta = document.querySelector('#' + prefix + 'Md');
        if (!snip || !ta) return true;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? ta.value.length;
        const ins = (start === 0 && snip.startsWith('\n')) ? snip.slice(1) : snip;
        ta.value = ta.value.slice(0, start) + ins + ta.value.slice(end);
        ta.focus();
        const pos = start + ins.length;
        ta.setSelectionRange(pos, pos);
        const wcEl = document.querySelector('#' + prefix + 'Wc');
        if (wcEl) wcEl.textContent = C.words(ta.value).toLocaleString() + ' 字';
        scheduleOutlineSave(chId, prefix);
        return true;
      }
      case 'st_outline_save': {
        const [chId, prefix] = d.split('|');
        flushOutlineSave(chId, prefix, true);
        return true;
      }
      case 'st_beat_add': openBeatModal(d); return true;
      case 'st_beat_edit': { const [chId, bid] = d.split('|'); openBeatModal(chId, bid); return true; }
      case 'st_beat_cancel':
        if (document.querySelector('#edOutline')) C.closePop();
        else openChapterOutlineModal(d);
        return true;
      case 'st_beat_save': {
        const [chId, bid] = d.split('|');
        const ch = C.find(chId);
        const title = document.querySelector('#btTitle')?.value.trim();
        if (!ch || !title) { C.toast('请填写节拍标题'); return true; }
        const beats = Array.isArray(ch.meta?.beats) ? ch.meta.beats.map(x => ({ ...x })) : [];
        const pov = document.querySelector('#btPov')?.value.trim() || '';
        const location = document.querySelector('#btLoc')?.value.trim() || '';
        const summary = document.querySelector('#btSummary')?.value.trim() || '';
        if (bid) {
          const i = beats.findIndex(x => x.id === bid);
          if (i >= 0) beats[i] = { ...beats[i], title, summary, ...(pov ? { pov } : { pov: '' }), ...(location ? { location } : { location: '' }) };
        } else {
          beats.push({ id: 'bt_' + C.uuid(), title, summary, ...(pov ? { pov } : {}), ...(location ? { location } : {}), done: false });
        }
        const updated = C.revise(ch, { meta: { ...(ch.meta || {}), beats } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        if (document.querySelector('#edOutline') && outlineModalChId !== chId) { C.closePop(); refreshOutlineUi(chId); }
        else if (document.querySelector('#edOutline')) { C.closePop(); refreshOutlineUi(chId); }
        else openChapterOutlineModal(chId);
        C.toast(bid ? '已更新细纲节拍' : '已添加细纲节拍');
        return true;
      }
      case 'st_beat_toggle': {
        const [chId, bid] = d.split('|');
        const ch = C.find(chId);
        if (!ch) return true;
        const beats = (ch.meta?.beats || []).map(b => b.id === bid ? { ...b, done: !b.done } : b);
        const updated = C.revise(ch, { meta: { ...(ch.meta || {}), beats } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        refreshOutlineUi(chId);
        return true;
      }
      case 'st_beat_del': {
        const [chId, bid] = d.split('|');
        const ch = C.find(chId);
        if (!ch) return true;
        const beats = (ch.meta?.beats || []).filter(b => b.id !== bid);
        const updated = C.revise(ch, { meta: { ...(ch.meta || {}), beats } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        refreshOutlineUi(chId);
        return true;
      }
      case 'st_beat_up': case 'st_beat_down': {
        const [chId, bid] = d.split('|');
        const ch = C.find(chId);
        if (!ch) return true;
        const beats = [...(ch.meta?.beats || [])];
        const i = beats.findIndex(b => b.id === bid), j = i + (a === 'st_beat_up' ? -1 : 1);
        if (i < 0 || !beats[j]) return true;
        [beats[i], beats[j]] = [beats[j], beats[i]];
        const updated = C.revise(ch, { meta: { ...(ch.meta || {}), beats } });
        C.update([updated]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        refreshOutlineUi(chId);
        return true;
      }
      case 'st_outline_to_scenes': {
        const ch = C.find(d);
        if (!ch) return true;
        const beats = (ch.meta?.beats || []).map(b => ({ ...b }));
        if (!beats.length) { C.toast('请先添加细纲节拍'); return true; }
        const existing = C.getItems().filter(r => !r.deleted && r.type === 'scene' && r.bookId === ch.bookId && r.meta?.chapterId === ch.id);
        const existingIds = new Set(existing.map(s => s.id));
        let nextOrder = existing.reduce((m, s) => Math.max(m, s.order), 0);
        const newScenes = [];
        for (const b of beats) {
          if (b.sceneId && existingIds.has(b.sceneId)) continue;
          nextOrder++;
          const row = C.newRow('scene', {
            bookId: ch.bookId, title: b.title, tag: b.pov || '', order: nextOrder,
            meta: { chapterId: ch.id, status: b.done ? 'draft' : 'outline', ...(b.pov ? { pov: b.pov } : {}), ...(b.location ? { location: b.location } : {}), ...(b.summary ? { goal: b.summary.slice(0, 500) } : {}) },
          });
          b.sceneId = row.id;
          newScenes.push(row);
        }
        if (!newScenes.length) { C.toast('全部细纲节拍均已生成对应场景'); return true; }
        const updated = C.revise(ch, { meta: { ...(ch.meta || {}), beats } });
        C.update([updated, ...newScenes]);
        if (C.syncEditorOld) C.syncEditorOld(updated);
        C.toast(`已由细纲生成 ${newScenes.length} 个场景`);
        refreshOutlineUi(ch.id);
        return true;
      }

      // GitHub 自动更新
      case 'st_upd_check': {
        if (updBusy) return true;
        setUpdBusy(true); C.drawSync?.();
        C.toast('正在检查 GitHub 最新版本…');
        const p = Promise.resolve(C.checkUpdate?.(true));
        if (!C.isPhone) p.finally(() => { setUpdBusy(false); C.drawSync?.(); });
        return true;
      }
      case 'st_upd_auto': {
        C.setUpdateConfig?.({ autoCheck: d === '1' });
        return true;
      }
      case 'st_upd_ignore': {
        C.setUpdateConfig?.({ ignoredTag: d });
        return true;
      }
      case 'st_upd_dl': {
        C.downloadUpdate?.(d);
        return true;
      }
      case 'st_upd_open': {
        if (window.InkDeskBridge?.openReleaseUrl) window.InkDeskBridge.openReleaseUrl(d);
        return true;
      }
      // GitHub 私有仓库云同步
      case 'st_ghs_cfg_open': openGitHubSyncModal(); return true;
      case 'st_ghs_save_cfg': {
        const repo = document.querySelector('#ghsRepo')?.value.trim() || '';
        const branch = document.querySelector('#ghsBranch')?.value.trim() || 'main';
        const filePath = document.querySelector('#ghsPath')?.value.trim() || 'inkdesk/library.json';
        const token = document.querySelector('#ghsToken')?.value.trim() || '';
        const autoSync = !!document.querySelector('#ghsAuto')?.checked;
        const patch = { repo, branch, filePath, autoSync };
        if (token) patch.token = token;
        Promise.resolve(C.ghSyncConfig?.(patch)).then(ok => { if (ok !== false) C.closePop(); });
        return true;
      }
      case 'st_ghs_clear_tok': {
        Promise.resolve(C.ghSyncConfig?.({ clearToken: true })).then(ok => { if (ok !== false) C.closePop(); });
        return true;
      }
      case 'st_ghs_auto': {
        C.ghSyncConfig?.({ autoSync: d === '1' });
        return true;
      }
      case 'st_ghs_test': {
        if (ghSyncBusy) return true;
        setGhSyncBusy('test'); C.drawSync?.();
        C.toast('正在检测私有仓库连接…');
        const p = Promise.resolve(C.ghSyncTest?.());
        if (!C.isPhone) p.finally(() => { setGhSyncBusy(''); C.drawSync?.(); });
        return true;
      }
      case 'st_ghs_run': {
        if (ghSyncBusy) return true;
        setGhSyncBusy('run'); C.drawSync?.();
        C.toast('正在与 GitHub 私有仓库同步…');
        const p = Promise.resolve(C.ghSyncRun?.(d || 'sync', false));
        if (!C.isPhone) p.finally(() => { setGhSyncBusy(''); C.drawSync?.(); });
        return true;
      }
      case 'st_ghs_hist': {
        if (ghSyncBusy) return true;
        setGhSyncBusy('hist'); C.drawSync?.();
        C.toast('正在读取云端提交历史…');
        const p = Promise.resolve(C.ghSyncHistory?.(15));
        if (!C.isPhone) p.finally(() => { setGhSyncBusy(''); C.drawSync?.(); });
        return true;
      }
      // 跨书共享世界观
      case 'st_scope': scopeFilter = d; C.render(); return true;
      case 'st_univs': openUniverseManager(); return true;
      case 'st_create_univ': {
        const title = document.querySelector('#univName')?.value.trim();
        if (!title) { C.toast('请输入世界观名称'); return true; }
        const tag = document.querySelector('#univTag')?.value.trim() || '';
        const u = C.newRow('world', { title, tag, bookId: '' });
        const changes = [u];
        const b = C.active();
        if (b) changes.push(C.revise(b, { meta: { ...(b.meta || {}), worldId: u.id } }));
        C.update(changes);
        C.toast(b ? '已创建并绑定到当前作品' : '已创建共享世界观');
        openUniverseManager();
        C.render();
        return true;
      }
      case 'st_bind_univ': {
        const b = C.active();
        if (!b) return true;
        const m = { ...(b.meta || {}) };
        if (d) m.worldId = d; else delete m.worldId;
        const next = C.revise(b, {});
        if (Object.keys(m).length) next.meta = m; else delete next.meta;
        C.update([next]);
        C.toast(d ? '已绑定共享世界观' : '已解除共享世界观绑定');
        openUniverseManager();
        C.render();
        return true;
      }
      case 'st_share_rec': {
        const [recId, targetId] = d.split('|');
        const r = C.find(recId);
        if (!r || !targetId) return true;
        C.update([C.revise(r, { bookId: targetId })]);
        C.closePop();
        C.render();
        C.toast(isSharedRecord({ bookId: targetId }) ? '已共享到世界观' : '已迁回当前作品');
        return true;
      }

      // 卷章场景树
      case 'st_tree_mode': treeMode = d; C.render(); return true;
      case 'st_vol_toggle':
        if (collapsedVols.has(d)) collapsedVols.delete(d); else collapsedVols.add(d);
        C.render(); return true;
      case 'st_new_vol': openVolumeModal(); return true;
      case 'st_save_vol': {
        const title = document.querySelector('#volTitle')?.value.trim();
        const bookId = document.querySelector('#volBook')?.value || C.getSelected() || C.books()[0]?.id || '';
        if (!title || !bookId) { C.toast('请填写分卷名称'); return true; }
        const count = C.getItems().filter(r => !r.deleted && r.type === 'volume' && r.bookId === bookId).length;
        const row = C.newRow('volume', {
          bookId, title, tag: document.querySelector('#volTag')?.value.trim() || '',
          body: document.querySelector('#volBody')?.value || '', order: count + 1,
        });
        C.update([row]);
        C.closePop(); C.render(); C.toast('已创建分卷');
        return true;
      }
      case 'st_vol_add_ch': {
        const b = C.active() || C.books()[0];
        if (!b) { C.toast('请先新建作品'); return true; }
        const ch = C.newRow('chapter', {
          bookId: b.id, tag: d,
          title: '第' + (C.getItems().filter(x => !x.deleted && x.type === 'chapter' && x.bookId === b.id).length + 1) + '章',
        });
        C.openEditor(ch);
        return true;
      }
      case 'st_new_scene': openSceneModal(d); return true;
      case 'st_save_scene': {
        const ch = C.find(d), title = document.querySelector('#scTitle')?.value.trim();
        if (!ch || !title) { C.toast('请填写场景标题'); return true; }
        const siblings = C.getItems().filter(r => !r.deleted && r.type === 'scene' && r.bookId === ch.bookId && r.meta?.chapterId === ch.id);
        const pov = document.querySelector('#scPov')?.value.trim() || '';
        const meta = {
          chapterId: ch.id, status: document.querySelector('#scStatus')?.value || 'draft',
          ...(pov ? { pov } : {}),
          ...(document.querySelector('#scLoc')?.value.trim() ? { location: document.querySelector('#scLoc').value.trim() } : {}),
          ...(document.querySelector('#scTime')?.value.trim() ? { time: document.querySelector('#scTime').value.trim() } : {}),
          ...(document.querySelector('#scConflict')?.value.trim() ? { conflict: document.querySelector('#scConflict').value.trim() } : {}),
        };
        const row = C.newRow('scene', { bookId: ch.bookId, title, tag: pov, order: siblings.length + 1, meta });
        C.update([row]);
        C.openEditor(row);
        return true;
      }
      case 'st_scene_up': case 'st_scene_down': {
        const s = C.find(d);
        if (!s) return true;
        const sibs = C.getItems().filter(r => !r.deleted && r.type === 'scene' && r.bookId === s.bookId && r.meta?.chapterId === s.meta?.chapterId)
          .sort((x, y) => x.order - y.order);
        const i = sibs.indexOf(s), j = i + (a === 'st_scene_up' ? -1 : 1);
        if (!sibs[j]) return true;
        [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
        C.update(sibs.map((x, n) => C.revise(x, { order: n + 1 })));
        C.render();
        return true;
      }

      // 伏笔追踪
      case 'st_fs_st': fsStatus = d; C.render(); return true;
      case 'st_fs_imp': fsImp = d; C.render(); return true;
      case 'st_fs_new': openForeshadowModal(); return true;
      case 'st_fs_edit': openForeshadowModal(d); return true;
      case 'st_fs_save': {
        const title = document.querySelector('#fsTitle')?.value.trim();
        const owner = document.querySelector('#fsOwner')?.value;
        if (!title || !owner) { C.toast('请填写伏笔标题与归属'); return true; }
        const existing = d ? C.find(d) : null;
        const st = document.querySelector('#fsStatusIn')?.value || 'planted';
        const resId = document.querySelector('#fsResolved')?.value || '';
        const meta = {
          ...(existing?.meta || {}),
          status: st,
          importance: document.querySelector('#fsImpIn')?.value || 'normal',
          plantedChapterId: document.querySelector('#fsPlanted')?.value || '',
          plantedNote: document.querySelector('#fsPlantedNote')?.value.trim() || '',
          resolvedChapterId: st === 'resolved' ? resId : '',
          targetChapterId: st === 'resolved' ? (existing?.meta?.targetChapterId || '') : resId,
          resolvedNote: document.querySelector('#fsResolvedNote')?.value.trim() || '',
          clues: Array.isArray(existing?.meta?.clues) ? existing.meta.clues : [],
        };
        const fields = {
          bookId: owner, title, tag: document.querySelector('#fsTag')?.value.trim() || '主线',
          body: document.querySelector('#fsBody')?.value || '', meta,
        };
        C.update([existing ? C.revise(existing, fields) : C.newRow('foreshadow', fields)]);
        C.closePop(); C.render(); C.toast(existing ? '已更新伏笔' : '已添加伏笔');
        return true;
      }
      case 'st_fs_quick': {
        const [id, status] = d.split('|');
        const r = C.find(id);
        if (!r) return true;
        C.update([C.revise(r, { meta: { ...(r.meta || {}), status } })]);
        C.render(); C.toast('状态已更新为「' + (FS_STATUS[status]?.[0] || status) + '」');
        return true;
      }
      case 'st_fs_clue': openClueModal(d); return true;
      case 'st_fs_clue_save': {
        const r = C.find(d), note = document.querySelector('#clueNote')?.value.trim();
        if (!r || !note) { C.toast('请输入线索内容'); return true; }
        const st = document.querySelector('#clueStatus')?.value || '';
        const chId = document.querySelector('#clueCh')?.value || '';
        const prev = r.meta || {};
        const clues = [...(Array.isArray(prev.clues) ? prev.clues : []), { id: C.uuid(), chapterId: chId, note, created: Date.now() }];
        const nextMeta = { status: 'planted', importance: 'normal', ...prev, clues };
        if (st) nextMeta.status = st;
        if (st === 'resolved' && chId && !nextMeta.resolvedChapterId) nextMeta.resolvedChapterId = chId;
        C.update([C.revise(r, { meta: nextMeta })]);
        C.closePop(); C.render(); C.toast('已记录推进线索');
        return true;
      }

      // 人物关系图
      case 'st_rel_new': openRelationModal('', d); return true;
      case 'st_rel_edit': openRelationModal(d); return true;
      case 'st_rel_clear': gView.selectedRole = ''; C.render(); return true;
      case 'st_rel_fac': gView.faction = d; C.render(); return true;
      case 'st_rel_zoom':
        gView.z = Math.max(0.35, Math.min(2, Math.round((gView.z + (d === '+' ? 0.15 : -0.15)) * 100) / 100));
        C.render(); return true;
      case 'st_rel_fit': fitViewport('rel'); return true;
      case 'st_rel_svg': exportRelSvg(); return true;
      case 'st_rel_layout': {
        const { roles } = graphRolesAndEdges();
        if (!roles.length) return true;
        // Group by faction so same-faction roles sit near each other on the ring
        const sorted = [...roles].sort((a, b) => (a.meta?.faction || a.tag || '').localeCompare(b.meta?.faction || b.tag || '') || a.created - b.created);
        const rad = Math.max(170, Math.min(380, sorted.length * 42));
        const changes = sorted.map((r, i) => {
          const ang = (Math.PI * 2 * i) / sorted.length - Math.PI / 2;
          return C.revise(r, { meta: { ...(r.meta || {}), x: Math.round(420 + Math.cos(ang) * rad), y: Math.round(280 + Math.sin(ang) * rad) } });
        });
        C.update(changes);
        fitViewport('rel');
        C.toast('已按阵营自动排布人物关系图');
        return true;
      }
      case 'st_rel_save': {
        const fromRoleId = document.querySelector('#relFrom')?.value;
        const toRoleId = document.querySelector('#relTo')?.value;
        const title = document.querySelector('#relLabel')?.value.trim();
        if (!fromRoleId || !toRoleId || fromRoleId === toRoleId) { C.toast('请选择两个不同的人物'); return true; }
        if (!title) { C.toast('请输入关系名称'); return true; }
        const existing = d ? C.find(d) : null;
        const fromRole = C.find(fromRoleId);
        const bookId = existing?.bookId || C.getSelected() || fromRole?.bookId || C.books()[0]?.id || '';
        const meta = {
          fromRoleId, toRoleId,
          direction: document.querySelector('#relDir')?.value || 'forward',
          style: document.querySelector('#relStyle')?.value || 'solid',
          color: document.querySelector('#relColor')?.value || '#21644e',
          strength: Math.max(1, Math.min(5, Number(document.querySelector('#relStr')?.value) || 3)),
          stage: document.querySelector('#relStageIn')?.value.trim() || '',
        };
        const patch = { bookId, title, tag: document.querySelector('#relTag')?.value.trim() || '关系', body: document.querySelector('#relNote')?.value || '', meta };
        C.update([existing ? C.revise(existing, patch) : C.newRow('relation', patch)]);
        C.closePop(); C.render(); C.toast(existing ? '已更新人物关系' : '已添加人物关系');
        return true;
      }
      case 'st_role_style': openRoleStyleModal(d); return true;
      case 'st_role_style_save': {
        const r = C.find(d);
        if (!r) return true;
        const faction = document.querySelector('#rsFaction')?.value.trim() || '';
        const color = document.querySelector('#rsColor')?.value || '#21644e';
        C.update([C.revise(r, { tag: faction || r.tag, meta: { ...(r.meta || {}), faction, color } })]);
        C.closePop(); C.render(); C.toast('已更新人物阵营与颜色');
        return true;
      }

      // 无限故事画布
      case 'st_cv_new': openCanvasModal(); return true;
      case 'st_cv_rename': openCanvasModal(d); return true;
      case 'st_cv_save_meta': {
        const title = document.querySelector('#cvName')?.value.trim();
        if (!title) { C.toast('请输入画布名称'); return true; }
        const tag = document.querySelector('#cvTag')?.value.trim() || '剧情';
        const existing = d ? C.find(d) : null;
        if (existing) {
          C.update([C.revise(existing, { title, tag })]);
        } else {
          const bookId = document.querySelector('#cvOwner')?.value ?? (C.getSelected() || '');
          const row = C.newRow('canvas', { bookId, title, tag, meta: { version: '1.0', nodes: [], edges: [] } });
          C.update([row]);
          cView.id = row.id; cView.x = 40; cView.y = 40; cView.z = 1;
        }
        C.closePop(); C.render(); C.toast(existing ? '已更新画布信息' : '已创建故事画布');
        return true;
      }
      case 'st_cv_add_text': openNodeModal('text'); return true;
      case 'st_cv_add_group': openNodeModal('group'); return true;
      case 'st_cv_add_ref': openNodeModal('ref'); return true;
      case 'st_cv_edit_node': openNodeModal('text', d); return true;
      case 'st_cv_node_save': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        const color = document.querySelector('input[name="cvColor"]:checked')?.value || '4';
        const stage = document.querySelector('#cvStage');
        const cx = Math.round(((stage?.clientWidth || 720) / 2 - cView.x) / cView.z - 120 + (nodes.length % 5) * 24);
        const cy = Math.round(((stage?.clientHeight || 480) / 2 - cView.y) / cView.z - 65 + (nodes.length % 4) * 24);
        if (d === 'ref') {
          const refId = document.querySelector('#cvRefPick')?.value;
          const refRec = C.find(refId);
          if (!refRec) return true;
          nodes.push({ id: 'n_' + C.uuid(), type: 'ref', refId: refRec.id, refType: refRec.type, title: refRec.title || '未命名', text: refRec.body.slice(0, 200), x: cx, y: cy, width: 250, height: 135, color });
        } else if (d.startsWith('edit|')) {
          const nid = d.slice(5), idx = nodes.findIndex(x => x.id === nid);
          if (idx < 0) return true;
          const orig = nodes[idx];
          if (orig.type === 'group') nodes[idx] = { ...orig, label: document.querySelector('#cvNodeTitle')?.value.trim() || '分组', color };
          else nodes[idx] = { ...orig, title: document.querySelector('#cvNodeTitle')?.value.trim() || '', text: document.querySelector('#cvNodeText')?.value || '', color };
        } else if (d === 'group') {
          const label = document.querySelector('#cvNodeTitle')?.value.trim() || '新分组';
          nodes.push({ id: 'n_' + C.uuid(), type: 'group', label, x: cx - 60, y: cy - 40, width: 420, height: 270, color });
        } else {
          const title = document.querySelector('#cvNodeTitle')?.value.trim() || '新节点';
          const text = document.querySelector('#cvNodeText')?.value || '';
          nodes.push({ id: 'n_' + C.uuid(), type: 'text', title, text, x: cx, y: cy, width: 240, height: 135, color });
        }
        saveCanvasData(cur, nodes, edges);
        C.closePop(); C.render();
        return true;
      }
      case 'st_cv_del_node': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        saveCanvasData(cur, nodes.filter(n => n.id !== d), edges.filter(e => e.fromNode !== d && e.toNode !== d));
        C.render();
        return true;
      }
      case 'st_cv_connect_mode':
        cView.connectFrom = cView.connectFrom ? '' : '__pick__';
        C.render(); return true;
      case 'st_cv_link_from':
        cView.connectFrom = d;
        C.render(); C.toast('请点击目标卡片完成连线');
        return true;
      case 'st_cv_edit_edge': openEdgeModal(d); return true;
      case 'st_cv_edge_save': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        const dir = document.querySelector('#cvEdgeDir')?.value || 'forward';
        const color = document.querySelector('input[name="cvColor"]:checked')?.value || '4';
        const label = document.querySelector('#cvEdgeLabel')?.value.trim() || '';
        const next = edges.map(e => e.id === d ? {
          ...e, label, color,
          fromEnd: dir === 'both' ? 'arrow' : 'none',
          toEnd: dir === 'none' ? 'none' : 'arrow',
        } : e);
        saveCanvasData(cur, nodes, next);
        C.closePop(); C.render();
        return true;
      }
      case 'st_cv_del_edge': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        saveCanvasData(cur, nodes, edges.filter(e => e.id !== d));
        C.closePop(); C.render();
        return true;
      }
      case 'st_cv_zoom':
        cView.z = Math.max(0.3, Math.min(2.2, Math.round((cView.z + (d === '+' ? 0.15 : -0.15)) * 100) / 100));
        C.render(); return true;
      case 'st_cv_fit': fitViewport('canvas'); return true;
      case 'st_cv_layout': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        const cards = nodes.filter(n => n.type !== 'group');
        const cols = Math.max(2, Math.ceil(Math.sqrt(cards.length)));
        const next = nodes.map(n => {
          if (n.type === 'group') return n;
          const idx = cards.findIndex(x => x.id === n.id);
          return { ...n, x: (idx % cols) * 290 + 40, y: Math.floor(idx / cols) * 190 + 40 };
        });
        saveCanvasData(cur, next, edges);
        fitViewport('canvas');
        C.toast('已自动网格排布卡片');
        return true;
      }
      case 'st_cv_export': {
        const cur = activeCanvas();
        if (!cur) return true;
        const { nodes, edges } = getCanvasData(cur);
        // Export standard JSON Canvas 1.0 (.canvas)
        const stdNodes = nodes.map(n => n.type === 'group'
          ? { id: n.id, type: 'group', x: n.x, y: n.y, width: n.width, height: n.height, label: n.label || '', ...(n.color ? { color: n.color } : {}) }
          : { id: n.id, type: 'text', x: n.x, y: n.y, width: n.width, height: n.height, text: [n.title ? '## ' + n.title : '', n.text || ''].filter(Boolean).join('\n\n'), ...(n.color ? { color: n.color } : {}) });
        C.output((cur.title || '故事画布') + '.canvas', JSON.stringify({ nodes: stdNodes, edges }, null, 2));
        return true;
      }
      default: return false;
    }
  }

  return {
    init(ctx) { C = ctx; bindGlobalPointers(); },
    worlds, activeWorld, isSharedRecord, worldName, scopedRecords,
    universeBanner, renderStoryTree, renderForeshadow, renderForeshadowList, renderRelGraph, renderCanvas,
    renderEditorOutline, openChapterOutlineModal, updateBanner, renderUpdateCard,
    renderGitHubSyncCard, openGitHubSyncHistoryModal, setGhSyncBusy, setUpdBusy,
    renderMarkdown, stripMarkdown,
    compareTexts, openCompareModal, hasCompareData, flushCompareSave, syncCompareButton,
    outlineChapterFor, chapterHasOutline, syncOutlineForEditor, flushOutlineSave,
    updateOutlineLiveWords, refreshOpenOutline,
    roleAvatar, renderRoleMediaBar, handlePickedImage,
    handleAction, importCanvasFile, openUniverseManager,
    getTreeMode: () => treeMode,
    isEditorOutlineOpen: () => edOutlineOpen,
    SCENE_STATUS,
  };
})();
