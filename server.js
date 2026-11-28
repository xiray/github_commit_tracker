'use strict';

/**
 * CommitLens - GitHub 提交追踪器
 * 零依赖本地服务：代理 GitHub REST API（避开浏览器直连的限流与 CORS 麻烦），
 * 提供聚合接口，并把结果缓存在内存里，节省匿名配额。
 *
 * 启动： node server.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ------------------------------------------------------------------ 配置 */

// 读取同目录下的 .env（不引入 dotenv，保持零依赖）
(function loadEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let val = m[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
})();

const PORT = Number(process.env.PORT || 7317);
// 本地跑绑 127.0.0.1；部署到云平台时平台会注入 PORT，此时必须绑 0.0.0.0
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENV_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
// 解锁口令：前端「GitHub Token」里填的不是真 token，而是这个口令时，
// 服务端悄悄换成 ENV_TOKEN 去调 GitHub。口令本身不下发给浏览器，也不写进页面。
const UNLOCK_PASSWORD = (process.env.UNLOCK_PASSWORD || '').trim();
const TOKEN_RE = /^(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})$/;
const PER_PAGE = 100;

/* ------------------------------------------------------------------ 缓存 */

const cache = new Map(); // key -> { value, exp }

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl) {
  if (cache.size > 400) {
    const now = Date.now();
    for (const [k, v] of cache) if (v.exp < now) cache.delete(k);
    if (cache.size > 400) cache.delete(cache.keys().next().value);
  }
  cache.set(key, { value, exp: Date.now() + ttl });
}

/* -------------------------------------------------------------- GitHub 调用 */

function ghRequest(apiPath, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      'User-Agent': 'commitlens/1.0',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = https.request(
      { hostname: 'api.github.com', path: apiPath, method: 'GET', headers },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (buf += d));
        res.on('end', () => {
          let body = null;
          try {
            body = buf ? JSON.parse(buf) : null;
          } catch {
            body = { message: buf.slice(0, 300) };
          }
          resolve({ status: res.statusCode, body, headers: res.headers });
        });
      }
    );

    req.setTimeout(20000, () => req.destroy(new Error('请求 GitHub 超时')));
    req.on('error', reject);
    req.end();
  });
}

async function gh(apiPath, token, ttl = 60000, opts = {}) {
  // 缓存必须按「身份」隔离：匿名拿到的结果不能喂给带 token 的请求，
  // 否则会出现"填了 token 但配额还显示 60"这种假象。
  const key = `${token ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 12) : 'anon'}|${apiPath}`;
  if (!opts.nocache) {
    const hit = cacheGet(key);
    if (hit) return hit;
  }

  const res = await ghRequest(apiPath, token);
  if (res.status >= 400) {
    const message =
      (res.body && res.body.message) ||
      `GitHub 返回 ${res.status}（可能是频率限制或仓库不可见）`;
    const remaining = res.headers['x-ratelimit-remaining'];
    const resetAt = Number(res.headers['x-ratelimit-reset'] || 0) * 1000;
    // 403 也可能是"仓库不可见"，只有 remaining=0 或报文里提到 rate limit 才是配额用尽
    const rateLimited =
      (res.status === 403 || res.status === 429) &&
      (remaining === '0' || /rate limit/i.test(String(message)));

    const err = new Error(message);
    if (rateLimited) {
      // 统一成 429，并换一句人话——原始报文 "API rate limit exceeded for 1.2.3.4"
      // 摆在公网访客面前等于报错
      err.status = 429;
      err.hint = 'rate-limit';
      err.message = token
        ? 'Token 配额已用尽，请稍后再试。'
        : `匿名配额（60 次/小时）已用尽，${
            resetAt ? new Date(resetAt).toLocaleTimeString('zh-CN', { hour12: false }) : '稍后'
          } 恢复。`;
      err.reset = resetAt || null;
      throw err;
    }
    err.status = res.status;
    err.hint = null;
    throw err;
  }
  if (!opts.nocache) cacheSet(key, res.body, ttl);
  return res.body;
}

// 并行拉取，失败降级为空数组（用于分支、标签这类"锦上添花"的数据）
function ghSoft(promise, fallback) {
  return promise.catch(() => fallback);
}

// search 接口有独立的、更紧的限额（匿名 10 次/分钟、认证 30 次/分钟）。
// 搜索栏现在一次联想要同时查用户和仓库，撞墙的概率翻倍，所以统一走这里：
// 一旦撞到 429，就冷却 1 分钟，期间不再往外发搜索请求。
async function ghSearch(apiPath, token, ttl) {
  if (Date.now() < searchCooldownUntil) {
    const e = new Error('GitHub 搜索接口正在冷却，稍后再试');
    e.status = 429;
    e.hint = 'rate-limit';
    throw e;
  }
  try {
    return await gh(apiPath, token, ttl);
  } catch (e) {
    if (e.status === 429) searchCooldownUntil = Date.now() + 60000;
    throw e;
  }
}

/* --------------------------------------------------------------- 数据整形 */

function slimUser(u) {
  if (!u) return null;
  return {
    login: u.login,
    id: u.id,
    name: u.name || null,
    avatar: u.avatar_url || null,
    type: u.type || 'User',
    html_url: u.html_url || null,
    bio: u.bio || null,
    company: u.company || null,
    location: u.location || null,
    blog: u.blog || null,
    public_repos: u.public_repos ?? null,
    followers: u.followers ?? null,
    following: u.following ?? null,
    created_at: u.created_at || null,
  };
}

function slimRepo(r) {
  return {
    id: r.id,
    name: r.name,
    full_name: r.full_name,
    description: r.description || '',
    language: r.language || null,
    stars: r.stargazers_count || 0,
    forks: r.forks_count || 0,
    open_issues: r.open_issues_count || 0,
    fork: Boolean(r.fork),
    archived: Boolean(r.archived),
    private: Boolean(r.private),
    pushed_at: r.pushed_at,
    updated_at: r.updated_at,
    default_branch: r.default_branch || 'main',
    html_url: r.html_url,
  };
}

// 搜索联想里的仓库项：多带 kind / owner，前端据此把用户和仓库渲染成两种行
function slimRepoHit(r) {
  return Object.assign(slimRepo(r), {
    kind: 'repo',
    owner: (r.owner && r.owner.login) || String(r.full_name || '').split('/')[0],
  });
}

function slimUserHit(u) {
  return Object.assign(slimUser(u), { kind: 'user' });
}

function slimCommit(c) {
  const cm = c.commit || {};
  const message = cm.message || '';
  const nl = message.indexOf('\n');
  return {
    sha: c.sha,
    parents: (c.parents || []).map((p) => p.sha),
    subject: nl === -1 ? message : message.slice(0, nl),
    body: nl === -1 ? '' : message.slice(nl + 1).trim(),
    author: {
      name: (cm.author && cm.author.name) || '未知',
      email: (cm.author && cm.author.email) || '',
      date: (cm.author && cm.author.date) || null,
      login: (c.author && c.author.login) || null,
      avatar: (c.author && c.author.avatar_url) || null,
    },
    committer: {
      name: (cm.committer && cm.committer.name) || '',
      date: (cm.committer && cm.committer.date) || null,
    },
    verified: Boolean(cm.verification && cm.verification.verified),
    html_url: c.html_url,
  };
}

function slimFile(f) {
  return {
    filename: f.filename,
    status: f.status,
    additions: f.additions || 0,
    deletions: f.deletions || 0,
    changes: f.changes || 0,
    previous: f.previous_filename || null,
    patch: typeof f.patch === 'string' ? f.patch.slice(0, 4000) : null,
  };
}

/* -------------------------------------------------------------- API 处理器 */

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// search 接口有独立限额（匿名 10 次/分钟，认证 30 次/分钟），比 core 更容易撞。
// 撞了就安静一分钟，别让输入框继续往外发请求。
let searchCooldownUntil = 0;

function requireRepo(repo) {
  if (!repo || !REPO_RE.test(repo)) {
    const e = new Error('repo 参数格式应为 owner/name');
    e.status = 400;
    throw e;
  }
  return repo;
}

const handlers = {
  '/api/health': async () => ({
    ok: true,
    version: '1.0.0',
    token: Boolean(ENV_TOKEN),
    unlock: Boolean(UNLOCK_PASSWORD),
    time: new Date().toISOString(),
  }),

  // 配额：前端顶栏展示（/rate_limit 不计入配额，所以直接问 GitHub，不读缓存，
  // 这样"token 到底生效没有"能立刻看出来）
  '/api/rate': async (_params, token) => {
    const res = await ghRequest('/rate_limit', token);
    if (res.status >= 400) {
      const err = new Error((res.body && res.body.message) || `GitHub 返回 ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = res.body;
    const core = (data && data.resources && data.resources.core) || {};
    const search = (data && data.resources && data.resources.search) || {};
    // 匿名额度固定 60，认证后是 5000；用它判断 token 是否真的被 GitHub 认了
    const authed = Number(res.headers['x-ratelimit-limit'] || core.limit || 0) > 60;
    return {
      authenticated: authed,
      tokenProvided: Boolean(token),
      core: { limit: core.limit || 0, remaining: core.remaining || 0, reset: core.reset || 0 },
      search: { limit: search.limit || 0, remaining: search.remaining || 0, reset: search.reset || 0 },
    };
  },

  // 搜索联想：用户与仓库一起给。
  // - 纯用户名（不含 /）：并发查 /users/:login 精确匹配 + search/users + search/repositories
  // - owner/name 形式：跳过用户搜索，先精确查 /repos/owner/name，再 search/repositories
  // 前端 300ms 防抖，这里缓存 5 分钟 + 撞限额后冷却 1 分钟。
  '/api/suggest': async (params, token) => {
    const q = (params.get('q') || '').trim().replace(/^@/, '');
    if (!q) return { query: '', items: [], cool: 0 };

    const repoLike = q.includes('/');
    const users = [];
    const repos = [];
    const seenU = new Set();
    const seenR = new Set();
    let exactLogin = null;
    let exactRepo = null;

    const pushUser = (u) => {
      const s = slimUserHit(u);
      if (!s || !s.login || seenU.has(s.login.toLowerCase())) return;
      seenU.add(s.login.toLowerCase());
      users.push(s);
    };
    const pushRepo = (r) => {
      const s = slimRepoHit(r);
      if (!s || !s.full_name || seenR.has(s.full_name.toLowerCase())) return;
      seenR.add(s.full_name.toLowerCase());
      repos.push(s);
    };

    const jobs = [];
    if (!repoLike && LOGIN_RE.test(q)) {
      jobs.push(
        gh(`/users/${encodeURIComponent(q)}`, token, 300000)
          .then((u) => {
            if (!u) return;
            exactLogin = u.login;
            pushUser(u);
          })
          .catch(() => {})
      );
    }
    if (repoLike && REPO_RE.test(q)) {
      jobs.push(
        gh(`/repos/${q}`, token, 300000)
          .then((r) => {
            if (!r) return;
            exactRepo = r.full_name;
            pushRepo(r);
          })
          .catch(() => {})
      );
    }

    let searchError = null;
    const searchJobs = [];

    if (!repoLike) {
      searchJobs.push(
        ghSearch(`/search/users?q=${encodeURIComponent(q)}&per_page=6`, token, 300000)
          .then((r) => (r.items || []).forEach(pushUser))
          .catch((e) => { searchError = e.message; })
      );
    }
    searchJobs.push(
      ghSearch(`/search/repositories?q=${encodeURIComponent(q)}&per_page=6`, token, 300000)
        .then((r) => (r.items || []).forEach(pushRepo))
        .catch((e) => { searchError = e.message; })
    );
    jobs.push(...searchJobs);

    await Promise.all(jobs);

    // 精确匹配的永远排第一：搜索接口按 best match 排，可能把它挤到后面
    if (exactLogin && users.length > 1) {
      const idx = users.findIndex((u) => u.login.toLowerCase() === exactLogin.toLowerCase());
      if (idx > 0) users.unshift(users.splice(idx, 1)[0]);
    }
    if (exactRepo && repos.length > 1) {
      const idx = repos.findIndex((r) => r.full_name.toLowerCase() === exactRepo.toLowerCase());
      if (idx > 0) repos.unshift(repos.splice(idx, 1)[0]);
    }

    // 用户/仓库交替排列，别让仓库全被挤到最下面；owner/name 查询则只出仓库
    const items = [];
    if (repoLike) {
      repos.slice(0, 8).forEach((r) => items.push(r));
    } else {
      for (let i = 0; i < Math.max(users.length, repos.length) && items.length < 10; i += 1) {
        if (users[i]) items.push(users[i]);
        if (repos[i] && items.length < 10) items.push(repos[i]);
      }
    }

    return {
      query: q,
      items,
      // 有结果但搜索接口没帮上忙：前端据此提示"只显示了精确匹配"
      partial: Boolean(searchError && items.length),
      cool: searchCooldownUntil > Date.now() ? Math.ceil((searchCooldownUntil - Date.now()) / 1000) : 0,
    };
  },

  // 回车确认：精确用户 → 用户；owner/name 精确仓库 → 仓库；否则给一组用户 + 仓库候选
  '/api/lookup': async (params, token) => {
    const q = (params.get('q') || '').trim().replace(/^@/, '');
    if (!q) {
      const e = new Error('缺少查询内容');
      e.status = 400;
      throw e;
    }
    const repoLike = q.includes('/');
    const out = { query: q, exact: null, exactRepo: null, candidates: [], repos: [] };
    const jobs = [];

    if (!repoLike && LOGIN_RE.test(q)) {
      jobs.push(
        gh(`/users/${encodeURIComponent(q)}`, token, 300000)
          .then((u) => (out.exact = slimUser(u)))
          .catch(() => {})
      );
    }
    if (repoLike && REPO_RE.test(q)) {
      jobs.push(
        gh(`/repos/${q}`, token, 300000)
          .then((r) => (out.exactRepo = slimRepoHit(r)))
          .catch(() => {})
      );
    }

    if (!repoLike) {
      jobs.push(
        ghSearch(`/search/users?q=${encodeURIComponent(q)}&per_page=12`, token, 120000)
          .then((r) => (out.candidates = (r.items || []).map(slimUserHit)))
          .catch((e) => (out.searchError = e.message))
      );
    }
    jobs.push(
      ghSearch(`/search/repositories?q=${encodeURIComponent(q)}&per_page=12`, token, 120000)
        .then((r) => (out.repos = (r.items || []).map(slimRepoHit)))
        .catch((e) => (out.searchError = e.message))
    );

    await Promise.all(jobs);
    return out;
  },

  '/api/user': async (params, token) => {
    const login = (params.get('login') || '').trim();
    if (!LOGIN_RE.test(login)) {
      const e = new Error('login 参数不合法');
      e.status = 400;
      throw e;
    }
    const u = await gh(`/users/${encodeURIComponent(login)}`, token, 300000);
    return slimUser(u);
  },

  // 用户公开仓库（按最近推送排序）
  '/api/repos': async (params, token) => {
    const login = (params.get('login') || '').trim();
    if (!LOGIN_RE.test(login)) {
      const e = new Error('login 参数不合法');
      e.status = 400;
      throw e;
    }
    const list = await gh(
      `/users/${encodeURIComponent(login)}/repos?per_page=${PER_PAGE}&sort=pushed&type=owner`,
      token,
      120000
    );
    return { login, repos: (list || []).map(slimRepo) };
  },

  // 仓库元信息：默认分支 + 分支列表 + 标签（一次并发，减少请求次数）
  '/api/repo-meta': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    const [info, branches, tags] = await Promise.all([
      gh(`/repos/${repo}`, token, 300000),
      ghSoft(gh(`/repos/${repo}/branches?per_page=${PER_PAGE}`, token, 300000), []),
      ghSoft(gh(`/repos/${repo}/tags?per_page=50`, token, 300000), []),
    ]);

    return {
      full_name: info.full_name,
      description: info.description || '',
      stars: info.stargazers_count || 0,
      forks: info.forks_count || 0,
      language: info.language || null,
      default_branch: info.default_branch || 'main',
      html_url: info.html_url,
      private: Boolean(info.private),
      permissions: info.permissions || null,
      branches: (branches || []).map((b) => ({
        name: b.name,
        sha: b.commit && b.commit.sha,
        protected: Boolean(b.protected),
      })),
      tags: (tags || []).map((t) => ({
        name: t.name,
        sha: t.commit && t.commit.sha,
      })),
    };
  },

  // 提交列表（带 parents，前端据此画树）
  '/api/commits': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    const author = (params.get('author') || '').trim();
    const branch = (params.get('branch') || '').trim();
    const page = Math.max(1, Number(params.get('page') || 1));
    const perPage = Math.min(100, Math.max(1, Number(params.get('per_page') || 60)));

    const qs = new URLSearchParams({ per_page: String(perPage), page: String(page) });
    if (branch) qs.set('sha', branch);
    if (author && LOGIN_RE.test(author)) qs.set('author', author);

    const list = await gh(`/repos/${repo}/commits?${qs.toString()}`, token, 60000, {
      nocache: params.get('nocache') === '1',
    });
    return {
      repo,
      branch: branch || null,
      author: author || null,
      commits: (list || []).map(slimCommit),
    };
  },

  // 仓库文件树：一次拿全量（recursive=1），前端本地构树，展开零延迟
  '/api/tree': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    const ref = (params.get('ref') || '').trim() || 'HEAD';
    const data = await gh(
      `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      token,
      300000
    );
    const all = Array.isArray(data && data.tree) ? data.tree : [];
    const entries = [];
    for (const e of all) {
      // 只保留文件与目录；子模块（type: 'commit'）单独标出来，前端当文件链接处理
      if (e.type !== 'blob' && e.type !== 'tree' && e.type !== 'commit') continue;
      entries.push({
        path: e.path,
        type: e.type === 'tree' ? 'dir' : e.type === 'commit' ? 'submodule' : 'file',
        size: e.size || 0,
      });
      if (entries.length >= 80000) break;
    }
    return {
      repo,
      ref,
      // GitHub 对超大仓库会截断（7MB / 10 万条上限），照实告诉前端
      truncated: Boolean(data && data.truncated) || entries.length >= 80000,
      total: entries.length,
      entries,
    };
  },

  // 单个文件内容（右栏预览用）
  '/api/blob': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    const ref = (params.get('ref') || '').trim() || 'HEAD';
    const filePath = (params.get('path') || '').trim().replace(/^\/+/, '');
    if (!filePath || filePath.includes('..')) {
      const e = new Error('path 参数不合法');
      e.status = 400;
      throw e;
    }
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    const c = await gh(
      `/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
      token,
      600000
    );
    if (!c || (Array.isArray(c) && !c.length)) {
      const e = new Error('这个路径下没有文件');
      e.status = 404;
      throw e;
    }
    if (Array.isArray(c) || c.type === 'dir') {
      const e = new Error('这是一个目录');
      e.status = 400;
      throw e;
    }

    const size = c.size || 0;
    const out = {
      path: c.path,
      name: c.name,
      size,
      html_url: c.html_url,
      download_url: c.download_url,
      binary: false,
      truncated: false,
      text: '',
    };

    // 太大就别拉全文了，浏览器和眼睛都受不了
    if (size > 300 * 1024) {
      out.truncated = true;
      out.text = '';
      return out;
    }
    const buf =
      c.encoding === 'base64'
        ? Buffer.from(String(c.content || ''), 'base64')
        : Buffer.from(String(c.content || ''), 'utf8');
    // 前 8000 字节里有 \0 就当二进制
    if (buf.subarray(0, 8000).includes(0)) {
      out.binary = true;
      return out;
    }
    let text = buf.toString('utf8');
    const lines = text.split('\n');
    if (lines.length > 2000) {
      out.truncated = true;
      text = lines.slice(0, 2000).join('\n');
    }
    out.text = text;
    out.lines = Math.min(lines.length, 2000);
    return out;
  },

  // 单个提交详情：统计 + 变更文件 + 补丁片段
  '/api/commit': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    const sha = (params.get('sha') || '').trim();
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
      const e = new Error('sha 参数不合法');
      e.status = 400;
      throw e;
    }
    const c = await gh(`/repos/${repo}/commits/${sha}`, token, 600000);
    return {
      sha: c.sha,
      html_url: c.html_url,
      subject: (c.commit && c.commit.message || '').split('\n')[0],
      body: ((c.commit && c.commit.message) || '').split('\n').slice(1).join('\n').trim(),
      author: slimCommit(c).author,
      committer: slimCommit(c).committer,
      stats: c.stats || { additions: 0, deletions: 0, total: 0 },
      parents: (c.parents || []).map((p) => ({ sha: p.sha, html_url: p.html_url })),
      files: (c.files || []).map(slimFile),
    };
  },

  // Actions 构建产物（需要 token 才有权限；匿名会降级）
  '/api/artifacts': async (params, token) => {
    const repo = requireRepo(params.get('repo'));
    if (!token) {
      return { available: false, reason: 'no-token', items: [] };
    }
    try {
      const data = await gh(`/repos/${repo}/actions/artifacts?per_page=100`, token, 120000);
      return {
        available: true,
        items: (data.artifacts || []).map((a) => ({
          id: a.id,
          name: a.name,
          size: a.size_in_bytes || 0,
          expired: Boolean(a.expired),
          created_at: a.created_at,
          head_sha: a.workflow_run && a.workflow_run.head_sha,
          workflow: a.workflow_run && a.workflow_run.name,
        })),
      };
    } catch (e) {
      return { available: false, reason: e.message, items: [] };
    }
  },
};

/* ----------------------------------------------------------------- 静态文件 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    rel = '/';
  }
  if (rel === '/' || rel === '') rel = '/index.html';

  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  const root = path.resolve(PUBLIC_DIR) + path.sep;
  if (filePath.toLowerCase().indexOf(root.toLowerCase()) !== 0) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('未找到文件');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
    });
    res.end(buf);
  });
}

/* -------------------------------------------------------------------- 服务 */

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname.startsWith('/api/')) {
    const handler = handlers[reqUrl.pathname];
    if (!handler) {
      sendJson(res, 404, { error: '接口不存在' });
      return;
    }
    // token 优先取前端传入的（存在浏览器本地），其次读环境变量 / .env
    const headerToken = String(req.headers['x-github-token'] || '').trim();
    // 开了口令模式就只认口令：没填的访客走匿名配额，别把站长的 token 白送给所有人
    let token = headerToken || (UNLOCK_PASSWORD ? null : ENV_TOKEN) || null;

    // 密码模式：口令对上 → 用服务端配置的 token；看着不像 token 又不匹配 → 直接拒绝，
    // 不要把口令当 token 发给 GitHub（那样只会得到一句看不懂的 Bad credentials）
    if (UNLOCK_PASSWORD && headerToken) {
      if (headerToken === UNLOCK_PASSWORD) {
        token = ENV_TOKEN || null;
      } else if (!TOKEN_RE.test(headerToken)) {
        sendJson(res, 401, { error: '密码不正确', hint: '请填写正确的解锁密码', reset: null });
        return;
      }
    }
    try {
      const data = await handler(reqUrl.searchParams, token);
      sendJson(res, 200, data);
    } catch (e) {
      sendJson(res, e.status || 502, { error: e.message, hint: e.hint || null, reset: e.reset || null });
    }
    return;
  }

  serveStatic(reqUrl.pathname, res);
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log('');
  console.log('  CommitLens · GitHub 提交追踪');
  console.log(`  → ${url}`);
  console.log(`  鉴权：${ENV_TOKEN ? '已配置 GITHUB_TOKEN（5000 次/小时）' : '匿名模式（60 次/小时，可在页面右上角填 token）'}${UNLOCK_PASSWORD ? '；口令模式已开启' : ''}`);
  console.log('');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 被占用，换一个：PORT=7318 node server.js`);
    process.exit(1);
  }
  throw e;
});
