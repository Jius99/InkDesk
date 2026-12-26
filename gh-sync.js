'use strict';

// 零依赖 GitHub 私有仓库数据同步引擎（基于 GitHub REST Contents + Git Blobs API）。
// 核心设计：
// 1. 强制校验目标仓库为 Private，防止将个人书稿误推到公开仓库；
// 2. 支持空仓库自动初始化、>1 MB 文件自动切换 Git Blobs API 读取、HTTP 409 并发重试；
// 3. 基于 (local, remote, lastSyncedRevs) 的三方版本合并，并发编辑同一记录时生成确定性冲突副本，零丢稿；
// 4. Token 仅保存在本机配置（0600），任何接口/MCP 响应均只返回脱敏摘要，不暴露明文 Token。

const http = require('node:http');
const https = require('node:https');
const { createHash } = require('node:crypto');

const MAX_API_BYTES = 64 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['api.github.com']);
const REPO_RE = /^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[a-zA-Z0-9._/-]{1,100}$/;
const PATH_RE = /^[a-zA-Z0-9._/-]{1,200}$/;
const RECORD_TYPES = new Set(['book', 'chapter', 'idea', 'role', 'lore', 'event', 'world', 'volume', 'scene', 'foreshadow', 'relation', 'canvas']);
const KEY_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const CONTENT_FIELDS = ['type', 'bookId', 'title', 'body', 'tag', 'deleted', 'pinned', 'archived', 'order'];
const CONFLICT_SUFFIX = '（冲突副本）';

function stable(value) {
  if (value === undefined) return '';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
}

function conflictCopy(change) {
  const digest = createHash('sha256').update(change.id + ':' + change.rev).digest('hex');
  const id = 'c_' + digest.slice(0, 30);
  const rev = 'r_' + digest.slice(30, 60);
  const title = typeof change.title === 'string' ? change.title : '';
  return {
    ...change,
    id,
    rev,
    base: rev,
    deleted: false,
    archived: false,
    title: title.endsWith(CONFLICT_SUFFIX) ? title : title + CONFLICT_SUFFIX,
  };
}

function validRecord(r) {
  if (!r || typeof r !== 'object') return false;
  if (!KEY_RE.test(String(r.id || '')) || !KEY_RE.test(String(r.rev || ''))) return false;
  if (!(r.base === '' || r.base === undefined || KEY_RE.test(String(r.base)))) return false;
  if (!(r.bookId === '' || KEY_RE.test(String(r.bookId || '')))) return false;
  if (!RECORD_TYPES.has(r.type)) return false;
  if (!['title', 'body', 'tag'].every(k => typeof r[k] === 'string')) return false;
  if (!['created', 'updated', 'order'].every(k => Number.isFinite(r[k]))) return false;
  if (!['deleted', 'pinned', 'archived'].every(k => typeof r[k] === 'boolean')) return false;
  if (r.meta !== undefined) {
    if (!r.meta || typeof r.meta !== 'object' || Array.isArray(r.meta)) return false;
    try { if (JSON.stringify(r.meta).length > 2000000) return false; } catch { return false; }
  }
  return true;
}

function normalizeRecord(r) {
  const out = {
    id: r.id, type: r.type, bookId: r.bookId, title: r.title, body: r.body, tag: r.tag,
    created: r.created, updated: r.updated, order: r.order,
    deleted: r.deleted, pinned: r.pinned, archived: r.archived,
    rev: r.rev, base: r.rev,
  };
  if (r.meta !== undefined) out.meta = r.meta;
  return out;
}

/**
 * 三方版本合并：对比 localRecords、remoteRecords 与本机上次云同步的 lastSyncedRevs。
 * 返回 { records, pulled, pushed, conflicts, localChanged, needsPush }。
 */
function mergeThreeWay(localRecords, remoteRecords, lastSyncedRevs = {}) {
  const localMap = new Map(localRecords.map(r => [r.id, normalizeRecord(r)]));
  const remoteMap = new Map(remoteRecords.map(r => [r.id, normalizeRecord(r)]));
  const ancestor = lastSyncedRevs && typeof lastSyncedRevs === 'object' ? lastSyncedRevs : {};
  const merged = new Map();
  const conflicts = [];
  let pulled = 0;
  let pushed = 0;
  let localChanged = false;
  let needsPush = false;

  const allIds = [];
  const seen = new Set();
  for (const r of localRecords) { if (!seen.has(r.id)) { seen.add(r.id); allIds.push(r.id); } }
  for (const r of remoteRecords) { if (!seen.has(r.id)) { seen.add(r.id); allIds.push(r.id); } }

  for (const id of allIds) {
    const loc = localMap.get(id);
    const rem = remoteMap.get(id);
    const anc = typeof ancestor[id] === 'string' ? ancestor[id] : '';

    if (loc && !rem) {
      merged.set(id, loc);
      pushed++;
      needsPush = true;
      continue;
    }
    if (!loc && rem) {
      merged.set(id, rem);
      pulled++;
      localChanged = true;
      continue;
    }
    if (loc.rev === rem.rev) {
      merged.set(id, loc);
      continue;
    }
    if (anc && loc.rev === anc) {
      // 本机未变，远端有更新
      merged.set(id, rem);
      pulled++;
      localChanged = true;
      continue;
    }
    if (anc && rem.rev === anc) {
      // 远端未变，本机有更新
      merged.set(id, loc);
      pushed++;
      needsPush = true;
      continue;
    }

    // 双方均变更或首次跨端合并（同一 ID 但不同 rev）
    if (loc.deleted && rem.deleted) {
      const winner = rem.updated > loc.updated ? rem : loc;
      merged.set(id, winner);
      if (winner === rem) { pulled++; localChanged = true; } else { pushed++; needsPush = true; }
      continue;
    }
    const sameContent = CONTENT_FIELDS.every(k => loc[k] === rem[k]) && stable(loc.meta) === stable(rem.meta);
    if (sameContent) {
      const winner = rem.updated > loc.updated ? rem : loc;
      merged.set(id, winner);
      if (winner === rem) { pulled++; localChanged = true; } else { pushed++; needsPush = true; }
      continue;
    }

    // 真正冲突：保留本机版本，并为远端变更生成确定性冲突副本
    merged.set(id, loc);
    pushed++;
    needsPush = true;
    const copy = conflictCopy(rem);
    if (!merged.has(copy.id) && !localMap.has(copy.id)) {
      merged.set(copy.id, copy);
      conflicts.push(copy.id);
      pulled++;
      localChanged = true;
    }
  }

  return {
    records: [...merged.values()],
    pulled,
    pushed,
    conflicts,
    localChanged,
    needsPush,
  };
}

function maskToken(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  const head = s.startsWith('github_pat_') ? 'github_pat_' : s.slice(0, 4);
  return head + '…' + s.slice(-4);
}

function validRepo(repo) {
  const s = String(repo || '').trim();
  if (!s) return '';
  if (!REPO_RE.test(s)) throw Error('GitHub 仓库格式应为 owner/repo（如 owner/my-private-notes）');
  return s;
}

function validBranch(branch) {
  const s = String(branch || 'main').trim() || 'main';
  if (!BRANCH_RE.test(s) || s.includes('..') || s.startsWith('/') || s.endsWith('/')) {
    throw Error('分支名称格式不正确');
  }
  return s;
}

function validFilePath(fp) {
  const s = String(fp || 'inkdesk/library.json').trim().replace(/\\/g, '/') || 'inkdesk/library.json';
  if (!PATH_RE.test(s) || s.includes('..') || s.startsWith('/') || s.endsWith('/')) {
    throw Error('远端文件路径格式不正确（示例：inkdesk/library.json）');
  }
  return s;
}

function encodePath(fp) {
  return fp.split('/').map(seg => encodeURIComponent(seg)).join('/');
}

function allowedApiUrl(rawUrl, allowLoopback) {
  const u = new URL(rawUrl);
  if (allowLoopback && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      (u.protocol === 'http:' || u.protocol === 'https:')) return u;
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
    throw Error('拒绝向非 GitHub API 官方域名发送认证请求：' + u.hostname);
  }
  return u;
}

function apiRequest(rawUrl, { method = 'GET', token, userAgent, body, allowLoopback = false, timeoutMs = 25000 }) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = allowedApiUrl(rawUrl, allowLoopback); } catch (e) { return reject(e); }
    const mod = url.protocol === 'http:' ? http : https;
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = {
      'User-Agent': userAgent,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Authorization': 'Bearer ' + token,
    };
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = String(payload.length);
    }
    const req = mod.request(url, { method, headers, agent: false }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > MAX_API_BYTES) { res.destroy(Error('GitHub 响应体积超出上限')); return; }
        chunks.push(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Error('连接 GitHub API 超时，请检查网络或代理')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createGitHubSync({ currentVersion, getConfig, saveConfig, getRecords, applyRecords }) {
  let inflight = null;
  let autoTimer = null;
  let lastAutoAttempt = 0;

  function apiBase() {
    return (process.env.INKDESK_GH_SYNC_API || 'https://api.github.com').replace(/\/+$/, '');
  }

  function allowLoopback() {
    return !!process.env.INKDESK_GH_SYNC_API || process.env.INKDESK_LOOPBACK_TEST === '1';
  }

  function rawConfig() {
    const c = getConfig() || {};
    return {
      enabled: !!c.enabled,
      repo: typeof c.repo === 'string' && REPO_RE.test(c.repo) ? c.repo : '',
      branch: typeof c.branch === 'string' && BRANCH_RE.test(c.branch) ? c.branch : 'main',
      filePath: typeof c.filePath === 'string' && PATH_RE.test(c.filePath) ? c.filePath : 'inkdesk/library.json',
      token: typeof c.token === 'string' ? c.token.trim() : '',
      autoSync: !!c.autoSync,
      lastSyncAt: Number.isFinite(c.lastSyncAt) ? c.lastSyncAt : 0,
      lastStatus: typeof c.lastStatus === 'string' ? c.lastStatus : '',
      lastError: typeof c.lastError === 'string' ? c.lastError : '',
      lastCommitSha: typeof c.lastCommitSha === 'string' ? c.lastCommitSha : '',
      lastRemoteSha: typeof c.lastRemoteSha === 'string' ? c.lastRemoteSha : '',
      lastSummary: c.lastSummary && typeof c.lastSummary === 'object' ? c.lastSummary : null,
      lastSyncedRevs: c.lastSyncedRevs && typeof c.lastSyncedRevs === 'object' ? c.lastSyncedRevs : {},
    };
  }

  function summary() {
    const c = rawConfig();
    return {
      enabled: c.enabled,
      configured: !!(c.repo && c.token),
      repo: c.repo,
      branch: c.branch,
      filePath: c.filePath,
      hasToken: !!c.token,
      tokenMask: maskToken(c.token),
      autoSync: c.autoSync,
      syncing: !!inflight,
      lastSyncAt: c.lastSyncAt,
      lastStatus: c.lastStatus,
      lastError: c.lastError,
      lastCommitSha: c.lastCommitSha,
      lastRemoteSha: c.lastRemoteSha,
      lastSummary: c.lastSummary,
      repoUrl: c.repo ? `https://github.com/${c.repo}` : '',
    };
  }

  function setConfig(patch = {}) {
    const cur = rawConfig();
    const next = { ...cur };
    let targetChanged = false;
    if (patch.repo !== undefined) {
      const r = validRepo(patch.repo);
      if (r !== cur.repo) targetChanged = true;
      next.repo = r;
    }
    if (patch.branch !== undefined) {
      const b = validBranch(patch.branch);
      if (b !== cur.branch) targetChanged = true;
      next.branch = b;
    }
    if (patch.filePath !== undefined) {
      const fp = validFilePath(patch.filePath);
      if (fp !== cur.filePath) targetChanged = true;
      next.filePath = fp;
    }
    if (patch.clearToken === true) {
      next.token = '';
      next.enabled = false;
      next.autoSync = false;
    } else if (typeof patch.token === 'string' && patch.token.trim()) {
      const t = patch.token.trim();
      if (t.length < 10 || t.length > 300 || /\s/.test(t)) throw Error('GitHub Token 格式不正确');
      next.token = t;
    }
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    else if (next.repo && next.token && (patch.repo !== undefined || patch.token !== undefined)) next.enabled = true;
    if (patch.autoSync !== undefined) next.autoSync = !!patch.autoSync;
    if (targetChanged) {
      next.lastRemoteSha = '';
      next.lastCommitSha = '';
      next.lastSyncedRevs = {};
      next.lastStatus = '';
      next.lastError = '';
      next.lastSummary = null;
    }
    saveConfig(next);
    return summary();
  }

  function requireReady(cfg) {
    if (!cfg.repo) throw Error('请先配置 GitHub 私有仓库（格式：owner/repo，例如 owner/my-private-notes）');
    if (!cfg.token) throw Error('请先配置 GitHub Personal Access Token（需勾选该私有仓库的 Contents 读写权限）');
  }

  async function verifyPrivateRepo(cfg) {
    const ua = `InkDesk/${currentVersion}`;
    const res = await apiRequest(`${apiBase()}/repos/${cfg.repo}`, {
      token: cfg.token, userAgent: ua, allowLoopback: allowLoopback(), timeoutMs: 12000,
    });
    if (res.status === 401) throw Error('GitHub Token 无效或已过期，请重新生成');
    if (res.status === 404) throw Error(`找不到仓库 ${cfg.repo}，请确认仓库名正确且 Token 已授权访问该私有仓库`);
    if (res.status === 403) throw Error('GitHub Token 权限不足或访问受限，请确认已授予该仓库 Contents 读写权限');
    if (res.status !== 200 || !res.json) throw Error('无法读取仓库信息，GitHub 返回状态码 ' + res.status);
    if (res.json.private !== true) {
      throw Error(`出于书稿安全保护，禁止向公开仓库（${cfg.repo}）同步书库；请先将该仓库设为私有（Private）或更换私有仓库`);
    }
    return {
      fullName: res.json.full_name || cfg.repo,
      private: true,
      defaultBranch: res.json.default_branch || cfg.branch || 'main',
      canPush: res.json.permissions ? res.json.permissions.push !== false : true,
      url: res.json.html_url || `https://github.com/${cfg.repo}`,
    };
  }

  async function fetchRemoteFile(cfg) {
    const ua = `InkDesk/${currentVersion}`;
    const encPath = encodePath(cfg.filePath);
    const refQ = encodeURIComponent(cfg.branch);
    const res = await apiRequest(`${apiBase()}/repos/${cfg.repo}/contents/${encPath}?ref=${refQ}`, {
      token: cfg.token, userAgent: ua, allowLoopback: allowLoopback(), timeoutMs: 25000,
    });
    if (res.status === 404) {
      return { exists: false, sha: '', records: [], size: 0 };
    }

    let blobSha = '';
    let contentB64 = '';
    let size = 0;

    if (res.status === 200 && res.json) {
      if (Array.isArray(res.json) || res.json.type === 'dir') {
        throw Error(`远端路径 ${cfg.filePath} 是一个目录而非 JSON 文件`);
      }
      blobSha = String(res.json.sha || '');
      size = Number(res.json.size) || 0;
      if (res.json.encoding === 'base64' && typeof res.json.content === 'string' && res.json.content.trim()) {
        contentB64 = res.json.content;
      }
    } else if (res.status === 403 && res.json && /too_large|too large/i.test(JSON.stringify(res.json))) {
      // 文件超过 1 MB，从父目录列表获取文件 blob SHA 后改走 Git Blobs API
      const dir = cfg.filePath.includes('/') ? cfg.filePath.slice(0, cfg.filePath.lastIndexOf('/')) : '';
      const baseName = cfg.filePath.includes('/') ? cfg.filePath.slice(cfg.filePath.lastIndexOf('/') + 1) : cfg.filePath;
      const listUrl = dir
        ? `${apiBase()}/repos/${cfg.repo}/contents/${encodePath(dir)}?ref=${refQ}`
        : `${apiBase()}/repos/${cfg.repo}/contents?ref=${refQ}`;
      const listRes = await apiRequest(listUrl, {
        token: cfg.token, userAgent: ua, allowLoopback: allowLoopback(), timeoutMs: 15000,
      });
      if (listRes.status === 200 && Array.isArray(listRes.json)) {
        const entry = listRes.json.find(x => x && x.name === baseName && x.type === 'file');
        if (entry?.sha) { blobSha = String(entry.sha); size = Number(entry.size) || 0; }
      }
      if (!blobSha) throw Error('远端书库超过 1 MB 且无法定位文件 SHA');
    } else if (res.status === 401) {
      throw Error('GitHub Token 无效或已过期');
    } else {
      throw Error('读取远端同步文件失败，状态码 ' + res.status + (res.json?.message ? '：' + res.json.message : ''));
    }

    if (!contentB64 && blobSha) {
      const blobRes = await apiRequest(`${apiBase()}/repos/${cfg.repo}/git/blobs/${encodeURIComponent(blobSha)}`, {
        token: cfg.token, userAgent: ua, allowLoopback: allowLoopback(), timeoutMs: 35000,
      });
      if (blobRes.status !== 200 || !blobRes.json || typeof blobRes.json.content !== 'string') {
        throw Error('通过 Git Blobs API 读取大文件失败，状态码 ' + blobRes.status);
      }
      contentB64 = blobRes.json.content;
      if (!size) size = Number(blobRes.json.size) || 0;
    }

    const rawText = Buffer.from(contentB64.replace(/\s+/g, ''), 'base64').toString('utf8').replace(/^\uFEFF/, '');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch { throw Error('远端同步文件不是有效的 JSON 格式'); }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw Error('远端同步文件缺少 version: 1 或 records 数组');
    }
    const records = parsed.records.filter(validRecord);
    if (records.length !== parsed.records.length) {
      throw Error('远端同步文件包含格式异常的记录，已中止合以免损坏本机书库');
    }
    return { exists: true, sha: blobSha, records, size: size || Buffer.byteLength(rawText, 'utf8') };
  }

  async function putRemoteFile(cfg, records, prevSha, customMessage) {
    const ua = `InkDesk/${currentVersion}`;
    const payloadObj = {
      version: 1,
      app: 'InkDesk',
      appVersion: currentVersion,
      syncedAt: new Date().toISOString(),
      records,
    };
    const jsonBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    if (jsonBuf.length > 48 * 1024 * 1024) throw Error('书库体积超过 48 MB，无法上传至 GitHub');
    const body = {
      message: (customMessage || '').trim().slice(0, 120) || `InkDesk sync (${records.length} records, ${new Date().toISOString().slice(0, 19).replace('T', ' ')}Z)`,
      content: jsonBuf.toString('base64'),
      branch: cfg.branch,
    };
    if (prevSha) body.sha = prevSha;
    const res = await apiRequest(`${apiBase()}/repos/${cfg.repo}/contents/${encodePath(cfg.filePath)}`, {
      method: 'PUT', token: cfg.token, userAgent: ua, body, allowLoopback: allowLoopback(), timeoutMs: 45000,
    });
    if (res.status === 409) {
      const err = Error('远端文件同时被另一端更新');
      err.conflict409 = true;
      throw err;
    }
    if (res.status === 401) throw Error('GitHub Token 无效或已过期');
    if (res.status === 403 || res.status === 422) {
      throw Error('写入私有仓库失败（请确认 Token 具备 Contents: Read and write 权限且分支有效）：' + (res.json?.message || res.status));
    }
    if (res.status !== 200 && res.status !== 201) {
      throw Error('上传至 GitHub 失败，状态码 ' + res.status + (res.json?.message ? '：' + res.json.message : ''));
    }
    return {
      remoteSha: String(res.json?.content?.sha || ''),
      commitSha: String(res.json?.commit?.sha || ''),
      bytes: jsonBuf.length,
    };
  }

  async function test() {
    const cfg = rawConfig();
    requireReady(cfg);
    const repoInfo = await verifyPrivateRepo(cfg);
    const remote = await fetchRemoteFile(cfg);
    return {
      ok: true,
      repo: repoInfo.fullName,
      private: repoInfo.private,
      branch: cfg.branch,
      defaultBranch: repoInfo.defaultBranch,
      filePath: cfg.filePath,
      canPush: repoInfo.canPush,
      remoteExists: remote.exists,
      remoteRecords: remote.records.length,
      remoteSha: remote.sha,
      remoteBytes: remote.size,
      repoUrl: repoInfo.url,
    };
  }

  async function history(limit = 10) {
    const cfg = rawConfig();
    requireReady(cfg);
    await verifyPrivateRepo(cfg);
    const n = Math.max(1, Math.min(30, Number(limit) || 10));
    const ua = `InkDesk/${currentVersion}`;
    const q = `path=${encodeURIComponent(cfg.filePath)}&sha=${encodeURIComponent(cfg.branch)}&per_page=${n}`;
    const res = await apiRequest(`${apiBase()}/repos/${cfg.repo}/commits?${q}`, {
      token: cfg.token, userAgent: ua, allowLoopback: allowLoopback(), timeoutMs: 15000,
    });
    if (res.status === 404 || res.status === 409) {
      // 空仓库（Git Repository is empty -> 409）或尚无同步提交
      return { repo: cfg.repo, branch: cfg.branch, filePath: cfg.filePath, commits: [] };
    }
    if (res.status !== 200 || !Array.isArray(res.json)) {
      throw Error('读取提交历史失败，状态码 ' + res.status);
    }
    return {
      repo: cfg.repo,
      branch: cfg.branch,
      filePath: cfg.filePath,
      commits: res.json.map(c => ({
        sha: String(c.sha || ''),
        shortSha: String(c.sha || '').slice(0, 7),
        message: String(c.commit?.message || '').split('\n')[0],
        date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
        author: String(c.commit?.author?.name || c.author?.login || ''),
      })),
    };
  }

  async function sync({ mode = 'sync', dryRun = false, message = '' } = {}) {
    if (!['sync', 'pull', 'push'].includes(mode)) throw Error('mode 仅支持 sync、pull 或 push');
    if (inflight) return inflight;
    inflight = (async () => {
      const cfg = rawConfig();
      requireReady(cfg);
      try {
        const repoInfo = await verifyPrivateRepo(cfg);
        if (mode !== 'pull' && !repoInfo.canPush) {
          throw Error('当前 Token 对该私有仓库缺少写入权限（Contents: Read and write）');
        }
        let attempts = 0;
        while (true) {
          attempts++;
          const remote = await fetchRemoteFile(cfg);
          const localRecords = getRecords();
          const merged = mergeThreeWay(localRecords, remote.records, cfg.lastSyncedRevs);

          const willWriteLocal = mode !== 'push' ? merged.localChanged : (merged.conflicts.length > 0 || merged.localChanged);
          const willPushRemote = mode === 'pull' ? false : (!remote.exists || merged.needsPush || mode === 'push');

          if (dryRun) {
            return {
              ok: true,
              dryRun: true,
              mode,
              repo: cfg.repo,
              branch: cfg.branch,
              filePath: cfg.filePath,
              remoteExists: remote.exists,
              localCount: localRecords.length,
              remoteCount: remote.records.length,
              mergedCount: merged.records.length,
              toPull: merged.pulled,
              toPush: merged.pushed,
              conflicts: merged.conflicts.length,
              conflictIds: merged.conflicts,
              willWriteLocal,
              willPushRemote,
            };
          }

          let finalRecords = merged.records;
          let pushedResult = null;
          if (willPushRemote) {
            try {
              pushedResult = await putRemoteFile(cfg, finalRecords, remote.sha, message);
            } catch (err) {
              if (err.conflict409 && attempts < 3) continue;
              throw err;
            }
          }

          if (willWriteLocal) {
            applyRecords(finalRecords);
          }

          const now = Date.now();
          const nextRevs = {};
          if (mode === 'pull') {
            // 仅拉取时：记录远端最新状态及一致记录，未推送的本机改动保持原 ancestor 以便下次 push
            const remById = new Map(remote.records.map(r => [r.id, r.rev]));
            for (const r of finalRecords) {
              if (remById.get(r.id) === r.rev) nextRevs[r.id] = r.rev;
              else if (cfg.lastSyncedRevs[r.id]) nextRevs[r.id] = cfg.lastSyncedRevs[r.id];
            }
          } else {
            for (const r of finalRecords) nextRevs[r.id] = r.rev;
          }

          const lastSummary = {
            mode,
            pulled: merged.pulled,
            pushed: willPushRemote ? merged.pushed : 0,
            conflicts: merged.conflicts.length,
            totalRecords: finalRecords.length,
          };

          saveConfig({
            ...rawConfig(),
            enabled: true,
            lastSyncAt: now,
            lastStatus: merged.conflicts.length ? 'conflict' : 'ok',
            lastError: '',
            lastCommitSha: pushedResult?.commitSha || cfg.lastCommitSha,
            lastRemoteSha: pushedResult?.remoteSha || remote.sha || cfg.lastRemoteSha,
            lastSummary,
            lastSyncedRevs: nextRevs,
          });

          return {
            ok: true,
            dryRun: false,
            mode,
            repo: cfg.repo,
            branch: cfg.branch,
            filePath: cfg.filePath,
            remoteCreated: !remote.exists && !!pushedResult,
            pulled: merged.pulled,
            pushed: willPushRemote ? merged.pushed : 0,
            conflicts: merged.conflicts.length,
            conflictIds: merged.conflicts,
            totalRecords: finalRecords.length,
            commitSha: pushedResult?.commitSha || '',
            remoteSha: pushedResult?.remoteSha || remote.sha || '',
            syncedAt: now,
            status: summary(),
          };
        }
      } catch (e) {
        if (!dryRun) {
          saveConfig({
            ...rawConfig(),
            lastSyncAt: Date.now(),
            lastStatus: 'error',
            lastError: e.message || 'GitHub 同步失败',
          });
        }
        throw e;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function notifyLocalChange() {
    const cfg = rawConfig();
    if (!cfg.enabled || !cfg.autoSync || !cfg.repo || !cfg.token) return;
    if (process.env.INKDESK_LOOPBACK_TEST === '1' && !process.env.INKDESK_GH_SYNC_API) return;
    clearTimeout(autoTimer);
    const delayMs = Math.max(15000, 45000 - (Date.now() - lastAutoAttempt));
    autoTimer = setTimeout(() => {
      lastAutoAttempt = Date.now();
      sync({ mode: 'sync' }).catch(() => {});
    }, delayMs);
    if (typeof autoTimer.unref === 'function') autoTimer.unref();
  }

  function scheduleStartup() {
    const cfg = rawConfig();
    if (!cfg.enabled || !cfg.autoSync || !cfg.repo || !cfg.token) return;
    if (process.env.INKDESK_LOOPBACK_TEST === '1' && !process.env.INKDESK_GH_SYNC_API) return;
    const t = setTimeout(() => {
      lastAutoAttempt = Date.now();
      sync({ mode: 'sync' }).catch(() => {});
    }, 4500);
    if (typeof t.unref === 'function') t.unref();
  }

  return { summary, setConfig, test, sync, history, notifyLocalChange, scheduleStartup };
}

module.exports = { createGitHubSync, mergeThreeWay, maskToken };
