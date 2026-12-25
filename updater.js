'use strict';

// 零依赖 GitHub Releases 自动更新检查与 SHA-256 校验下载模块。
// 所有网络请求仅在后端发起，不修改前端 CSP；离线或无法访问 GitHub 时优雅降级。

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createHash } = require('node:crypto');

const DEFAULT_REPO = 'Jius99/InkDesk';
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

const REPO_RE = /^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/;
const SAFE_FILE_RE = /^[a-zA-Z0-9._\-\u4e00-\u9fa5]{1,180}$/;

function parseVersion(raw) {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(clean);
  if (!match) return [0, 0, 0];
  return [Number(match[1]) || 0, Number(match[2]) || 0, Number(match[3]) || 0];
}

function compareVersions(a, b) {
  const va = parseVersion(a), vb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
  }
  return 0;
}

function parseSha256Map(body) {
  const map = new Map();
  const lines = String(body || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*([a-fA-F0-9]{64})\s+\*?([^\s]+)\s*$/.exec(line);
    if (m) map.set(m[2], m[1].toLowerCase());
  }
  return map;
}

function validRepo(repo) {
  const s = String(repo || '').trim();
  if (!REPO_RE.test(s)) throw Error('GitHub 仓库格式应为 owner/repo');
  return s;
}

function isAllowedUrl(rawUrl, allowLoopback) {
  const u = new URL(rawUrl);
  if (allowLoopback && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      (u.protocol === 'http:' || u.protocol === 'https:')) return u;
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
    throw Error('拒绝访问非 GitHub 官方域名：' + u.hostname);
  }
  return u;
}

function fetchStream(rawUrl, headers, allowLoopback, timeoutMs, redirects = 5) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = isAllowedUrl(rawUrl, allowLoopback); }
    catch (e) { return reject(e); }
    const mod = url.protocol === 'http:' ? http : https;
    const req = mod.get(url, { headers, agent: false }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(Error('更新重定向次数过多'));
        const nextUrl = new URL(res.headers.location, url).toString();
        return resolve(fetchStream(nextUrl, headers, allowLoopback, timeoutMs, redirects - 1));
      }
      resolve(res);
    });
    req.setTimeout(timeoutMs, () => req.destroy(Error('连接 GitHub 超时')));
    req.on('error', reject);
  });
}

async function fetchJson(rawUrl, userAgent, allowLoopback) {
  const res = await fetchStream(rawUrl, {
    'User-Agent': userAgent,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }, allowLoopback, 9000);
  const chunks = [];
  let size = 0;
  for await (const c of res) {
    size += c.length;
    if (size > MAX_JSON_BYTES) { res.destroy(); throw Error('GitHub 响应过大'); }
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (res.statusCode === 404) throw Error('未找到对应仓库或暂无 Release');
  if (res.statusCode === 403) throw Error('GitHub API 访问受限，请稍后重试');
  if (res.statusCode !== 200) throw Error('GitHub 返回状态码 ' + res.statusCode);
  try { return JSON.parse(text); }
  catch { throw Error('无法解析 GitHub Release 数据'); }
}

function createUpdater({ currentVersion, home, getConfig, saveConfig }) {
  let cache = null;
  let inflight = null;

  function config() {
    const raw = getConfig() || {};
    return {
      autoCheck: raw.autoCheck !== false,
      repo: REPO_RE.test(raw.repo || '') ? raw.repo : (REPO_RE.test(process.env.INKDESK_UPDATE_REPO || '') ? process.env.INKDESK_UPDATE_REPO : DEFAULT_REPO),
      ignoredTag: typeof raw.ignoredTag === 'string' ? raw.ignoredTag.slice(0, 64) : '',
      lastChecked: Number.isFinite(raw.lastChecked) ? raw.lastChecked : 0,
    };
  }

  function endpoint(repo) {
    if (process.env.INKDESK_UPDATE_URL) return process.env.INKDESK_UPDATE_URL;
    return `https://api.github.com/repos/${repo}/releases/latest`;
  }

  function allowLoopback() {
    return !!process.env.INKDESK_UPDATE_URL || process.env.INKDESK_LOOPBACK_TEST === '1';
  }

  function summary() {
    const cfg = config();
    return {
      currentVersion,
      repo: cfg.repo,
      autoCheck: cfg.autoCheck,
      ignoredTag: cfg.ignoredTag,
      checkedAt: cache?.checkedAt || cfg.lastChecked || 0,
      latestVersion: cache?.latestVersion || '',
      tagName: cache?.tagName || '',
      releaseName: cache?.releaseName || '',
      publishedAt: cache?.publishedAt || '',
      releaseUrl: cache?.releaseUrl || `https://github.com/${cfg.repo}/releases`,
      notes: cache?.notes || '',
      hasUpdate: !!(cache?.hasUpdate && cache.tagName !== cfg.ignoredTag),
      updateAvailable: !!cache?.hasUpdate,
      assets: cache?.assets || [],
      error: cache?.error || '',
    };
  }

  function setConfig(patch) {
    const cur = config();
    const next = { ...cur };
    if (patch.autoCheck !== undefined) next.autoCheck = !!patch.autoCheck;
    if (patch.repo !== undefined) {
      const r = validRepo(patch.repo);
      if (r !== cur.repo) cache = null;
      next.repo = r;
    }
    if (patch.ignoredTag !== undefined) next.ignoredTag = String(patch.ignoredTag || '').trim().slice(0, 64);
    saveConfig(next);
    return summary();
  }

  async function check(force = false) {
    const cfg = config();
    const now = Date.now();
    if (!force && cache && cache.repo === cfg.repo && !cache.error && now - cache.checkedAt < CHECK_TTL_MS) {
      return summary();
    }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const data = await fetchJson(endpoint(cfg.repo), `InkDesk/${currentVersion}`, allowLoopback());
        const tagName = String(data.tag_name || '').trim();
        if (!tagName) throw Error('Release 缺少版本号标签');
        const latestVersion = tagName.replace(/^v/i, '');
        const notes = String(data.body || '');
        const shaMap = parseSha256Map(notes);
        const assets = (Array.isArray(data.assets) ? data.assets : []).map(a => {
          const name = String(a.name || '');
          const digest = typeof a.digest === 'string' && a.digest.startsWith('sha256:')
            ? a.digest.slice(7).toLowerCase()
            : (shaMap.get(name) || '');
          const lower = name.toLowerCase();
          const target = lower.endsWith('.zip') ? 'windows' : lower.endsWith('.apk') ? 'android' : 'other';
          return {
            name, target,
            size: Number(a.size) || 0,
            url: String(a.browser_download_url || ''),
            sha256: digest,
          };
        }).filter(a => a.name && a.url);
        const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;
        cache = {
          repo: cfg.repo,
          checkedAt: Date.now(),
          latestVersion,
          tagName,
          releaseName: String(data.name || tagName),
          publishedAt: String(data.published_at || ''),
          releaseUrl: String(data.html_url || `https://github.com/${cfg.repo}/releases/tag/${tagName}`),
          notes,
          hasUpdate,
          assets,
          error: '',
        };
        saveConfig({ ...cfg, lastChecked: cache.checkedAt });
      } catch (e) {
        cache = {
          ...(cache || {}),
          repo: cfg.repo,
          checkedAt: Date.now(),
          error: e.message || '检查更新失败，请检查网络连接',
        };
      } finally {
        inflight = null;
      }
      return summary();
    })();
    return inflight;
  }

  async function download({ target = 'windows', assetName } = {}) {
    const info = await check(false);
    if (info.error && !info.assets.length) throw Error(info.error);
    const asset = assetName
      ? info.assets.find(a => a.name === assetName)
      : info.assets.find(a => a.target === target);
    if (!asset) throw Error('最新 Release 中未找到对应的安装包（' + (assetName || target) + '）');
    if (!SAFE_FILE_RE.test(asset.name) || asset.name.includes('..')) throw Error('安装包文件名不安全');

    const updatesDir = path.join(home, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
    const dest = path.join(updatesDir, asset.name);
    const part = dest + '.part';

    const res = await fetchStream(asset.url, { 'User-Agent': `InkDesk/${currentVersion}` }, allowLoopback(), 60000);
    if (res.statusCode !== 200) {
      res.resume();
      throw Error('下载失败，GitHub 返回状态码 ' + res.statusCode);
    }
    const hash = createHash('sha256');
    const out = fs.createWriteStream(part, { mode: 0o600 });
    let bytes = 0;
    try {
      await new Promise((resolve, reject) => {
        out.on('error', reject);
        res.on('error', reject);
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > MAX_ASSET_BYTES) {
            res.destroy(Error('安装包体积超出上限'));
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) res.pause();
        });
        out.on('drain', () => res.resume());
        res.on('end', () => out.end(resolve));
      });
      const actualSha = hash.digest('hex');
      const verified = !!asset.sha256;
      if (asset.sha256 && actualSha !== asset.sha256.toLowerCase()) {
        throw Error('安装包 SHA-256 校验不匹配，已取消保存');
      }
      fs.renameSync(part, dest);
      return {
        fileName: asset.name,
        path: dest,
        bytes,
        sha256: actualSha,
        verified,
        version: info.latestVersion,
        tagName: info.tagName,
      };
    } catch (e) {
      try { out.destroy(); } catch {}
      try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch {}
      throw e;
    }
  }

  function scheduleStartup() {
    const cfg = config();
    if (!cfg.autoCheck) return;
    if (process.env.INKDESK_LOOPBACK_TEST === '1' && !process.env.INKDESK_UPDATE_URL) return;
    const t = setTimeout(() => { check(false).catch(() => {}); }, 2500);
    if (typeof t.unref === 'function') t.unref();
  }

  return { summary, setConfig, check, download, scheduleStartup };
}

module.exports = { createUpdater, compareVersions, parseSha256Map, DEFAULT_REPO };
