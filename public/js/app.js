'use strict';

/* ============================================================ 小工具 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

const MIN = 60000, HOUR = 3600000, DAY = 86400000;

function relTime(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return '刚刚';
  if (diff < MIN) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MIN)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  if (diff < DAY * 30) return `${Math.floor(diff / DAY)} 天前`;
  if (diff < DAY * 365) return `${Math.floor(diff / (DAY * 30))} 个月前`;
  return `${Math.floor(diff / (DAY * 365))} 年前`;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

const LANG_COLORS = {
  JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572A5', HTML: '#e34c26',
  CSS: '#563d7c', SCSS: '#c6538c', Rust: '#dea584', Go: '#00ADD8', Java: '#b07219',
  'C++': '#f34b7d', C: '#777777', 'C#': '#178600', Shell: '#89e051', Vue: '#41b883',
  Ruby: '#701516', PHP: '#4F5D95', Swift: '#F05138', Kotlin: '#A97BFF', Dart: '#00B4AB',
  Lua: '#000080', 'Jupyter Notebook': '#DA5B0B', Makefile: '#427819', Dockerfile: '#384d54',
};

function langColor(lang) {
  return LANG_COLORS[lang] || '#8b98a5';
}

/* ============================================================ 状态 */

const state = {
  token: localStorage.getItem('cl.token') || '',
  user: null,
  repos: [],
  repoFilter: '',
  repo: null,
  meta: null,
  branch: '',
  onlyMe: false,
  authorLogin: '',
  commits: [],
  rows: [],
  laneWidth: 0,
  page: 0,
  hasMore: false,
  loadingMore: false,
  selected: null,
  detail: null,
  artifacts: null,
  busy: false,
  rate: null,
  demoMode: false,
  demo: null,
  suggestItems: [],
  suggestIndex: -1,
  // 视图：提交树 / 文件树
  view: 'commits',
  tree: null,          // 文件树根节点 { name, path, type, children }
  treeInfo: null,      // { total, truncated, ref }
  treeLoading: false,
  treeError: null,
  expanded: new Set(), // 展开的目录 path
  wide: new Set(),     // 允许渲染超过 DIR_RENDER_LIMIT 项的目录
  file: null,          // 右栏文件预览
  wrap: localStorage.getItem('cl.wrap') === '1', // 代码长行是否折行
};

const DOM = {};

/* ============================================================ API */

const API = {
  async get(path, params) {
    // 相对解析：既能跑在根路径，也能挂在 /gittree/ 这类子路径下
    const url = new URL(path.replace(/^\/+/, ''), location.href);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v);
    }
    const headers = state.token ? { 'X-GitHub-Token': state.token } : {};
    const res = await fetch(url.toString(), { headers });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
      err.status = res.status;
      err.hint = data && data.hint;
      throw err;
    }
    return data;
  },
};

/* ============================================================ 提示 */

function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.innerHTML = `${icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : 'zap', 15)}<span>${escapeHtml(message)}</span>`;
  DOM.toastStack.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

/* ============================================================ 配额墙 */

/**
 * 匿名调用 GitHub 只有 60 次/小时，而公网部署时所有访客共用同一个出口 IP。
 * 撞满之后不能只抛一句 "API rate limit exceeded"，那看起来像应用坏了。
 */
function isRateLimit(e) {
  return !!e && (e.status === 429 || e.hint === 'rate-limit' || /rate ?limit|配额/i.test(e.message || ''));
}

function resetHint() {
  const reset = (state.rate && state.rate.core && state.rate.core.reset) * 1000;
  if (!reset) return '';
  const t = new Date(reset).toLocaleTimeString('zh-CN', { hour12: false });
  return `约 ${t} 自动恢复。`;
}

function showRateLimitState() {
  DOM.graphFoot.hidden = true;
  DOM.empty.hidden = false;
  DOM.empty.innerHTML = `
    <div class="empty-ico warn">${icon('alert', 26)}</div>
    <h2>GitHub 配额被用完了</h2>
    <p>这台服务器是匿名访问 GitHub，每小时 60 次请求，刚刚被搜满了。${resetHint()}</p>
    <div class="empty-actions">
      <button class="btn primary sm" data-act="demo">${icon('zap', 13)}看内置演示数据</button>
      <button class="btn ghost sm" data-act="retry">${icon('refresh', 13)}重试一次</button>
    </div>`;
}

/** 从任意状态退回内置快照：不花一次配额，树照样画得出来 */
function backToDemo() {
  DOM.graphRows.innerHTML = '';
  DOM.graphSvg.innerHTML = '';
  DOM.graphFoot.hidden = true;
  DOM.empty.hidden = true;
  loadDemo().then(() => toast('已切回内置演示数据，不消耗配额', 'ok'));
}

function handleApiError(e, { fallbackToast = true } = {}) {
  if (isRateLimit(e)) {
    refreshRate();
    showRateLimitState();
    return;
  }
  if (fallbackToast) toast(e.message, 'error');
}

/* ============================================================ 顶栏 */

async function refreshRate() {
  try {
    const data = await API.get('/api/rate');
    state.rate = data;
    const rem = data.core.remaining;
    const limit = data.core.limit;
    const exhausted = !data.authenticated && rem === 0;

    DOM.rateBadge.classList.toggle('authed', data.authenticated);
    DOM.rateBadge.classList.toggle('warn', rem <= 10);

    if (exhausted) {
      // 匿名额度用完时别显示 "0/60"，看着像坏了
      DOM.rateText.textContent = '离线快照';
      DOM.rateIco.innerHTML = icon('zap', 13);
      DOM.rateBadge.title =
        '匿名配额（60 次/小时）已用完，当前展示内置演示数据。点右上角钥匙填 Token 可恢复实时查询。';
    } else {
      DOM.rateText.textContent = data.authenticated ? `${rem} / ${limit}` : `${rem} / ${limit} 匿名`;
      DOM.rateIco.innerHTML = icon(data.authenticated ? 'shield' : 'zap', 13);
      const reset = new Date(data.core.reset * 1000);
      DOM.rateBadge.title = `剩余 ${rem}/${limit} 次请求，${reset.toLocaleTimeString('zh-CN', { hour12: false })} 重置`;
      if (data.tokenProvided && !data.authenticated) {
        DOM.rateText.textContent = 'Token 未生效';
        DOM.rateIco.innerHTML = icon('alert', 13);
        DOM.rateBadge.classList.add('warn');
        DOM.rateBadge.title = '浏览器里存了 Token，但 GitHub 仍按匿名（60 次/小时）算：多半是没复制完整，或这个 Token 没有权限。点右边钥匙重新填一个。';
      }
    }
  } catch (e) {
    DOM.rateBadge.classList.remove('authed');
    DOM.rateBadge.classList.add('warn');
    DOM.rateIco.innerHTML = icon('alert', 13);
    if (e && e.status === 401) {
      // GitHub 认不出这串 token：复制不全、已撤销、或过期
      DOM.rateText.textContent = 'Token 无效';
      DOM.rateBadge.title =
        'GitHub 拒绝了这个 Token（Bad credentials）：可能没复制完整、已撤销或已过期。点右边钥匙重新填一个。';
    } else {
      DOM.rateText.textContent = '配额未知';
      DOM.rateBadge.title = (e && e.message) || '暂时读不到配额';
    }
  }
}

/* ============================================================ 用户 & 仓库 */

function renderUser() {
  const u = state.user;
  if (!u) {
    DOM.userCard.innerHTML = `
      <div class="uc-placeholder">
        <div class="uc-ph-ico">${icon('user', 20)}</div>
        <p>还没选用户</p>
      </div>`;
    return;
  }
  DOM.userCard.innerHTML = `
    <div class="uc-top">
      <img class="uc-avatar" src="${escapeHtml(u.avatar || '')}" alt="${escapeHtml(u.login)}" loading="lazy">
      <div class="uc-id">
        <div class="uc-name">${escapeHtml(u.name || u.login)}</div>
        <a class="uc-login" href="${escapeHtml(u.html_url || '#')}" target="_blank" rel="noreferrer">@${escapeHtml(u.login)}</a>
      </div>
    </div>
    ${u.bio ? `<p class="uc-bio">${escapeHtml(u.bio)}</p>` : ''}
    <div class="uc-stats">
      <span><b>${u.public_repos ?? 0}</b> 仓库</span>
      <span><b>${u.followers ?? 0}</b> 关注者</span>
      <span><b>${u.following ?? 0}</b> 关注中</span>
    </div>`;
}

function repoMatches(repo) {
  if (!state.repoFilter) return true;
  return repo.name.toLowerCase().includes(state.repoFilter.toLowerCase());
}

function renderRepos() {
  const list = state.repos.filter(repoMatches);
  if (!state.repos.length) {
    DOM.repoList.innerHTML = `<div class="side-hint">这个用户没有公开仓库</div>`;
    return;
  }
  if (!list.length) {
    DOM.repoList.innerHTML = `<div class="side-hint">没有匹配「${escapeHtml(state.repoFilter)}」的仓库</div>`;
    return;
  }
  DOM.repoList.innerHTML = list.map((r) => `
    <button class="repo-item${r.full_name === state.repo ? ' active' : ''}" data-repo="${escapeHtml(r.full_name)}">
      <span class="repo-line1">
        <span class="repo-ico">${icon(r.fork ? 'git-fork' : 'folder', 13)}</span>
        <span class="repo-name">${escapeHtml(r.name)}</span>
        ${r.archived ? '<span class="repo-tag">归档</span>' : ''}
      </span>
      <span class="repo-line2">
        ${r.language ? `<i class="lang-dot" style="background:${langColor(r.language)}"></i><span>${escapeHtml(r.language)}</span>` : ''}
        <span class="repo-star">${icon('star', 11)}${r.stars}</span>
        <span class="repo-push">${relTime(r.pushed_at)}</span>
      </span>
    </button>`).join('');
}

/* ============================================================ 中间头部 */

function renderRepoHead() {
  if (!state.repo || !state.meta) {
    // 已经选了仓库但元信息还没到（或拉取失败）时，至少把仓库名显示出来，
    // 否则配额墙旁边挂着"等待选择仓库"会让人以为没点上
    const label = state.repo || '等待选择仓库';
    DOM.repoHead.innerHTML = `<div class="head-idle">${icon('git-branch', 15)}<span>${escapeHtml(label)}</span></div>`;
    return;
  }
  const m = state.meta;
  const login = state.user ? state.user.login : null;
  const mineCount = login ? state.commits.filter((c) => c.author.login === login).length : 0;
  const branches = (m.branches || []).map((b) => b.name);
  if (!branches.includes(m.default_branch)) branches.unshift(m.default_branch);
  const options = branches.map((b) => `<option value="${escapeHtml(b)}"${b === state.branch ? ' selected' : ''}>${escapeHtml(b)}</option>`).join('');

  const filesMode = state.view === 'files';
  const branchSelect = `
      <label class="select-wrap">
        ${icon('git-branch', 13)}
        <select id="branch-select">${options}</select>
        ${icon('chevron-down', 12, 'select-caret')}
      </label>`;
  const tabs = `
      <div class="view-tabs">
        <button class="vt${filesMode ? '' : ' active'}" data-view="commits" title="提交树">${icon('git-commit', 12)}<span>提交</span></button>
        <button class="vt${filesMode ? ' active' : ''}" data-view="files" title="仓库文件">${icon('folder', 12)}<span>文件</span></button>
      </div>`;

  DOM.repoHead.innerHTML = `
    <div class="head-left">
      <a class="head-repo" href="${escapeHtml(m.html_url)}" target="_blank" rel="noreferrer">
        <span class="head-owner">${escapeHtml((m.full_name || '').split('/')[0])} /</span>
        <span class="head-name">${escapeHtml((m.full_name || '').split('/')[1] || '')}</span>
      </a>
      ${branchSelect}
      ${tabs}
      ${filesMode ? '' : `
      <label class="toggle" title="勾选后只保留该用户提交的记录（此时历史不再连续，树会断成一段段虚线）">
        <input type="checkbox" id="only-me"${state.onlyMe ? ' checked' : ''}>
        <span class="toggle-box">${icon('check', 10)}</span>
        <span class="toggle-txt">只看 TA 的提交</span>
      </label>`}
    </div>
    <div class="head-right">
      ${filesMode ? `
        ${state.treeInfo && state.treeInfo.truncated
          ? `<span class="head-warn" title="仓库太大，GitHub 只返回了前一部分条目">已截断</span>` : ''}
        ${state.treeInfo ? `<span class="head-count">${state.treeInfo.total} 个条目</span>` : ''}
        <button class="btn ghost sm" data-act="reload-tree">${icon('refresh', 13)}重读</button>`
      : `
        ${state.demoMode ? `<button class="chip demo-chip" data-act="focus-search" title="演示数据不消耗 API 配额，点这里搜你自己的用户名">${icon('zap', 11)}演示数据</button>` : ''}
        ${mineCount ? `<span class="head-count head-mine">其中 <b>${mineCount}</b> 次是 TA 的</span>` : ''}
        <span class="head-count">${state.commits.length} 次提交</span>
        <button class="btn ghost sm" data-act="refresh">${icon('refresh', 13)}刷新</button>`}
    </div>`;
}

/* ============================================================ 提交树 */

function refMap() {
  const branchesBySha = new Map();
  const tagsBySha = new Map();
  (state.meta?.branches || []).forEach((b) => {
    if (!b.sha) return;
    if (!branchesBySha.has(b.sha)) branchesBySha.set(b.sha, []);
    branchesBySha.get(b.sha).push(b.name);
  });
  (state.meta?.tags || []).forEach((t) => {
    if (!t.sha) return;
    if (!tagsBySha.has(t.sha)) tagsBySha.set(t.sha, []);
    tagsBySha.get(t.sha).push(t.name);
  });
  return { branchesBySha, tagsBySha };
}

function renderCommits() {
  const { rows, laneCount } = layoutCommits(state.commits);
  state.rows = rows;

  if (!rows.length) {
    DOM.graphSvg.innerHTML = '';
    DOM.graphRows.innerHTML = '';
    renderRepoHead();
    renderFoot();
    return;
  }

  DOM.empty.hidden = true;

  const { svg, width } = commitGraphSvg(rows, { selectedSha: state.selected });
  DOM.graphSvg.innerHTML = svg;
  DOM.graphRows.style.setProperty('--graph-w', `${width}px`);
  DOM.graphRows.style.height = `${rows.length * ROW_H}px`;
  const { branchesBySha, tagsBySha } = refMap();

  DOM.graphRows.innerHTML = rows.map((row) => {
    const c = row.commit;
    const refs = [];
    const branchNames = branchesBySha.get(c.sha) || [];
    branchNames.slice(0, 2).forEach((name) => refs.push(
      `<i class="ref ref-branch">${icon('git-branch', 10)}${escapeHtml(name)}</i>`
    ));
    if (branchNames.length > 2) refs.push(`<i class="ref ref-more">+${branchNames.length - 2}</i>`);
    (tagsBySha.get(c.sha) || []).slice(0, 2).forEach((name) => refs.push(
      `<i class="ref ref-tag">${icon('tag', 10)}${escapeHtml(name)}</i>`
    ));

    const avatar = c.author.avatar
      ? `<img class="crow-avatar" src="${escapeHtml(c.author.avatar)}" alt="" loading="lazy">`
      : `<span class="crow-avatar crow-avatar-ph">${icon('user', 10)}</span>`;

    const isMine = Boolean(state.user && c.author.login === state.user.login);

    return `
      <div class="crow${c.sha === state.selected ? ' selected' : ''}${isMine ? ' mine' : ''}" data-sha="${c.sha}">
        <span class="crow-refs">${refs.join('')}</span>
        <span class="crow-msg" title="${escapeHtml(c.subject)}">${escapeHtml(c.subject || '(无提交信息)')}</span>
        <span class="crow-who" title="${escapeHtml(c.author.name)} &lt;${escapeHtml(c.author.email)}&gt;">
          ${avatar}<span class="crow-author">${escapeHtml(c.author.name)}</span>
        </span>
        <span class="crow-date" title="${escapeHtml(fmtTime(c.author.date))}">${relTime(c.author.date)}</span>
        <span class="crow-sha" title="${c.sha}">${c.sha.slice(0, 7)}</span>
      </div>`;
  }).join('');

  DOM.laneWidth = width;
  renderRepoHead();
  renderFoot();
}

function updateSelection() {
  $$('.crow', DOM.graphRows).forEach((row) => {
    row.classList.toggle('selected', row.dataset.sha === state.selected);
  });
  $$('.gnode', DOM.graphSvg).forEach((node) => {
    const on = node.dataset.sha === state.selected;
    node.classList.toggle('is-selected', on);
    node.setAttribute('r', on ? NODE_R + 1.4 : NODE_R);
  });
  const active = DOM.graphRows.querySelector(`.crow[data-sha="${state.selected}"]`);
  if (active) {
    const top = active.offsetTop;
    const view = DOM.graphWrap;
    if (top < view.scrollTop + 30 || top > view.scrollTop + view.clientHeight - 50) {
      view.scrollTo({ top: Math.max(0, top - view.clientHeight / 2), behavior: 'smooth' });
    }
  }
}

/* ============================================================ 文件树 */

const DIR_RENDER_LIMIT = 400;

/** 扁平 entries → 嵌套树。GitHub 返回的是 a/b/c 全路径，得自己拆 */
function buildTree(entries) {
  const root = { name: '', path: '', type: 'dir', children: [], map: new Map() };

  for (const e of entries) {
    const parts = String(e.path || '').split('/').filter(Boolean);
    if (!parts.length) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const p = parts.slice(0, i + 1).join('/');
      let next = cur.map.get(p);
      if (!next) {
        next = { name: parts[i], path: p, type: 'dir', children: [], map: new Map() };
        cur.map.set(p, next);
        cur.children.push(next);
      }
      cur = next;
    }
    const leafPath = parts.join('/');
    if (cur.map.has(leafPath)) continue; // 目录可能已经先建出来了
    const leafName = parts[parts.length - 1];
    // 目录条目本身也要带 map，否则它后面挂子文件时没地方查
    const leaf = e.type === 'dir'
      ? { name: leafName, path: leafPath, type: 'dir', children: [], map: new Map() }
      : { name: leafName, path: leafPath, type: e.type || 'file', size: e.size || 0, children: null };
    cur.map.set(leafPath, leaf);
    cur.children.push(leaf);
  }

  sortTree(root);
  dropMaps(root);
  return root;
}

function sortTree(node) {
  if (!node.children || !node.children.length) return;
  node.children.sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1;
    const bd = b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  for (const c of node.children) if (c.children) sortTree(c);
}

/** 建完树就把中间索引扔掉，8 万条目时能省不少内存 */
function dropMaps(node) {
  delete node.map;
  if (node.children) for (const c of node.children) if (c.children) dropMaps(c);
}

function fileRowHtml(node, depth, open) {
  const isDir = node.type === 'dir';
  const cls = isDir ? 'dir' : node.type === 'submodule' ? 'sub' : 'file';
  const caret = isDir
    ? `<span class="fcaret">${icon(open ? 'chevron-down' : 'chevron-right', 12)}</span>`
    : '<span class="fcaret"></span>';
  const ico = isDir
    ? icon('folder', 14)
    : node.type === 'submodule' ? icon('git-fork', 14) : icon('file', 14);
  const tail = isDir
    ? `<span class="fcount">${(node.children || []).length}</span>`
    : `<span class="fsize">${node.type === 'submodule' ? '子模块' : fmtBytes(node.size)}</span>`;

  return `<div class="frow ${cls}${open ? ' open' : ''}" data-path="${escapeHtml(node.path)}" data-type="${cls}" style="--d:${depth}">
      ${caret}<span class="fico">${ico}</span><span class="fname">${escapeHtml(node.name)}</span>${tail}
    </div>`;
}

function walkTree(node, depth, out) {
  const kids = node.children || [];
  const all = state.wide.has(node.path);
  const limit = all ? kids.length : Math.min(kids.length, DIR_RENDER_LIMIT);

  for (let i = 0; i < limit; i += 1) {
    const child = kids[i];
    const isDir = child.type === 'dir';
    const open = isDir && state.expanded.has(child.path);
    out.push(fileRowHtml(child, depth, open));
    if (open) walkTree(child, depth + 1, out);
  }
  if (limit < kids.length) {
    out.push(`<div class="fmore" data-more="${escapeHtml(node.path)}" style="--d:${depth}">
      还有 ${kids.length - limit} 项没有渲染，点这里全部展开</div>`);
  }
}

function renderFiles() {
  if (state.view !== 'files') return;
  DOM.graphWrap.hidden = true;
  DOM.graphFoot.hidden = true;
  DOM.filesView.hidden = false;

  const bar = state.treeInfo
    ? `${state.treeInfo.truncated
        ? `<span class="files-warn">${icon('alert', 12)}仓库太大，GitHub 只返回了一部分条目</span>`
        : `<span class="files-note">${icon('folder', 12)}共 ${state.treeInfo.total} 个条目 · 分支 ${escapeHtml(state.treeInfo.ref || state.branch)}</span>`}
       <button class="btn ghost xs" data-act="collapse">${icon('chevron-right', 11)}全部收起</button>`
    : '';
  DOM.filesBar.innerHTML = bar;
  DOM.filesBar.hidden = !bar;

  if (state.treeLoading) {
    DOM.filesScroll.innerHTML = `<div class="files-hint">${icon('loader', 16, 'spin')}正在读取仓库文件树…</div>`;
    return;
  }
  if (state.treeError) {
    DOM.filesScroll.innerHTML = `<div class="files-hint err">${icon('alert', 16)}${escapeHtml(state.treeError)}
      <button class="btn ghost xs" data-act="reload-tree">${icon('refresh', 11)}重试</button></div>`;
    return;
  }
  if (!state.tree) {
    DOM.filesScroll.innerHTML = `<div class="files-hint">${icon('folder', 16)}还没有读到文件树</div>`;
    return;
  }
  if (!state.tree.children || !state.tree.children.length) {
    DOM.filesScroll.innerHTML = `<div class="files-hint">${icon('folder', 16)}这个分支下没有文件</div>`;
    return;
  }

  const out = [];
  walkTree(state.tree, 0, out);
  DOM.filesScroll.innerHTML = out.join('');
}

async function loadTree({ force = false } = {}) {
  if (!state.repo) return;
  if (!force && state.tree) { renderFiles(); return; }

  state.treeLoading = true;
  state.treeError = null;
  if (force) {
    state.tree = null;
    state.treeInfo = null;
    state.expanded.clear();
    state.wide.clear();
  }
  renderFiles();

  try {
    const data = await API.get('/api/tree', { repo: state.repo, ref: state.branch });
    state.tree = buildTree(data.entries || []);
    state.treeInfo = { total: data.total || 0, truncated: Boolean(data.truncated), ref: data.ref };
    state.treeLoading = false;
    renderFiles();
    renderRepoHead();
    refreshRate();
  } catch (e) {
    state.treeLoading = false;
    state.treeError = e.message;
    renderFiles();
    if (isRateLimit(e)) handleApiError(e);
  }
}

async function openFile(path) {
  if (!state.repo || !path) return;
  state.file = { path, loading: true };
  renderDetail();
  try {
    const data = await API.get('/api/blob', { repo: state.repo, path, ref: state.branch });
    if (!state.file || state.file.path !== path) return; // 又点了别的文件
    state.file = Object.assign({}, data, { loading: false });
    refreshRate();
  } catch (e) {
    if (!state.file || state.file.path !== path) return;
    state.file = { path, error: e.message };
  }
  renderDetail();
}

function setView(view) {
  if (state.view === view) return;
  state.view = view;

  if (view === 'files') {
    state.selected = null;
    DOM.graphWrap.hidden = true;
    DOM.graphFoot.hidden = true;
    DOM.filesView.hidden = false;
    renderDetail();
    if (state.tree) { renderFiles(); renderRepoHead(); }
    else loadTree();
  } else {
    DOM.filesView.hidden = true;
    DOM.graphWrap.hidden = false;
    renderDetail();
    renderFoot();
    renderRepoHead();
  }
}

/* ============================================================ 详情 */

const STATUS_META = {
  added: { label: 'A', cls: 'st-add', ico: 'file-plus' },
  removed: { label: 'D', cls: 'st-del', ico: 'file-minus' },
  modified: { label: 'M', cls: 'st-mod', ico: 'file-edit' },
  renamed: { label: 'R', cls: 'st-ren', ico: 'file-edit' },
  copied: { label: 'C', cls: 'st-ren', ico: 'file-plus' },
  changed: { label: 'M', cls: 'st-mod', ico: 'file-edit' },
};

function renderDetail() {
  if (state.view === 'files') {
    renderFileDetail();
    return;
  }
  const d = state.detail;
  if (!d) {
    DOM.detail.innerHTML = `
      <div class="detail-empty">
        <div class="empty-ico">${icon('git-commit', 26)}</div>
        <p>点击左侧任意一次提交，查看时间、内容、变更文件和构建产物。</p>
      </div>`;
    return;
  }

  if (d.error) {
    DOM.detail.innerHTML = `
      <div class="detail-empty">
        <div class="empty-ico err">${icon('alert', 24)}</div>
        <p>${escapeHtml(d.error)}</p>
      </div>`;
    return;
  }

  const a = d.author || {};
  const stats = d.stats || { additions: 0, deletions: 0, total: 0 };
  const files = d.files || [];
  const maxCh = Math.max(1, ...files.map((f) => f.changes));
  const tags = ((state.meta?.tags || []).filter((t) => t.sha === d.sha)).map((t) => t.name);
  const branches = ((state.meta?.branches || []).filter((b) => b.sha === d.sha)).map((b) => b.name);

  const artifacts = state.artifacts;
  const related = (artifacts?.items || []).filter((it) => it.head_sha === d.sha);

  DOM.detail.innerHTML = `
    <div class="dt-scroll">
      <div class="dt-head">
        <div class="dt-subject">${escapeHtml(d.subject || '(无提交信息)')}</div>
        <div class="dt-author">
          ${a.avatar ? `<img class="dt-avatar" src="${escapeHtml(a.avatar)}" alt="">` : `<span class="dt-avatar dt-avatar-ph">${icon('user', 14)}</span>`}
          <div class="dt-author-text">
            <span class="dt-author-name">${escapeHtml(a.name || '未知')}</span>
            <span class="dt-author-time">
              ${escapeHtml(fmtTime(a.date))}
              <em>${relTime(a.date)}</em>
            </span>
          </div>
        </div>
        <div class="dt-sha-row">
          <code class="dt-sha" data-act="copy" title="点击复制完整 sha">${escapeHtml(d.sha.slice(0, 10))}</code>
          <a class="btn ghost xs" href="${escapeHtml(d.html_url || '#')}" target="_blank" rel="noreferrer">
            ${icon('external', 12)}GitHub
          </a>
        </div>
        ${(branches.length || tags.length) ? `
          <div class="dt-refs">
            ${branches.map((b) => `<i class="ref ref-branch">${icon('git-branch', 10)}${escapeHtml(b)}</i>`).join('')}
            ${tags.map((t) => `<i class="ref ref-tag">${icon('tag', 10)}${escapeHtml(t)}</i>`).join('')}
          </div>` : ''}
      </div>

      ${d.body ? `
        <section class="dt-sec">
          <h3>${icon('file-edit', 13)}<span>提交说明</span></h3>
          <pre class="dt-body">${escapeHtml(d.body)}</pre>
        </section>` : ''}

      <section class="dt-sec">
        <h3>${icon('sliders', 13)}<span>变更产物</span>
          <em class="dt-stat"><b class="add">+${stats.additions}</b><b class="del">−${stats.deletions}</b><span>${files.length} 个文件</span></em>
        </h3>
        <div class="statbar">
          <span class="statbar-add" style="width:${stats.additions + stats.deletions ? (stats.additions / (stats.additions + stats.deletions)) * 100 : 50}%"></span>
        </div>
        ${d.loading ? `<div class="dt-skeleton">${icon('loader', 13, 'spin')}正在读取变更文件…</div>` : `<ul class="files">
          ${files.map((f) => {
            const meta = STATUS_META[f.status] || STATUS_META.modified;
            const parts = f.filename.split('/');
            const base = parts.pop();
            const dir = parts.length ? `${parts.join('/')}/` : '';
            return `
              <li class="file">
                <details>
                  <summary>
                    <span class="fst ${meta.cls}" title="${escapeHtml(f.status)}">${meta.label}</span>
                    <span class="fpath" title="${escapeHtml(f.filename)}">
                      <span class="fdir">${escapeHtml(dir)}</span><b>${escapeHtml(base)}</b>
                    </span>
                    <span class="fnum">
                      ${f.additions ? `<i class="add">+${f.additions}</i>` : ''}
                      ${f.deletions ? `<i class="del">−${f.deletions}</i>` : ''}
                    </span>
                    <span class="fbar"><i style="width:${Math.max(4, (f.changes / maxCh) * 100)}%"></i></span>
                  </summary>
                  ${f.patch ? `<pre class="patch">${colorizePatch(f.patch)}</pre>` : `<div class="patch-empty">二进制文件或改动过大，GitHub 未返回文本 diff</div>`}
                </details>
              </li>`;
          }).join('') || '<li class="side-hint">没有文件变更信息</li>'}
        </ul>`}
      </section>

      <section class="dt-sec">
        <h3>${icon('package', 13)}<span>构建产物</span></h3>
        ${artifacts === undefined
          ? `<div class="art-hint">${icon('loader', 12, 'spin')}正在读取产物…</div>`
          : artifacts === null
            ? `<div class="art-hint">${icon('key', 12)}填入 Token 后可查看 Actions 构建产物</div>`
            : artifacts.available === false
            ? `<div class="art-hint">${icon('alert', 12)}${escapeHtml(
                artifacts.reason === 'no-token' ? '需要 Token 才能读取 Actions 产物'
                : artifacts.reason === 'demo' ? '演示数据只带了文件变更，构建产物需要实时查询'
                : artifacts.reason
              )}</div>`
            : related.length
              ? `<ul class="arts">${related.map((it) => `
                  <li>
                    <span class="art-ico">${icon('package', 12)}</span>
                    <span class="art-name">${escapeHtml(it.name)}</span>
                    <span class="art-size">${fmtBytes(it.size)}</span>
                    ${it.expired ? '<span class="art-exp">已过期</span>' : ''}
                  </li>`).join('')}</ul>`
              : `<div class="art-hint">${icon('check', 12)}这次提交没有产生 Actions 产物</div>`}
      </section>

      ${d.parents && d.parents.length ? `
        <section class="dt-sec">
          <h3>${icon('git-merge', 13)}<span>父提交${d.parents.length > 1 ? '（合并提交）' : ''}</span></h3>
          <div class="parents">
            ${d.parents.map((p) => `<button class="parent-link" data-act="goto" data-sha="${p.sha}">${icon('git-commit', 11)}${p.sha.slice(0, 7)}</button>`).join('')}
          </div>
        </section>` : ''}
    </div>`;
}

/* ---------------------------------------------------------- 文件预览 */

function renderFileDetail() {
  const f = state.file;
  if (!f) {
    DOM.detail.innerHTML = `
      <div class="detail-empty">
        <div class="empty-ico">${icon('folder', 26)}</div>
        <p>点左边的文件夹展开，点文件在这里看内容。</p>
      </div>`;
    return;
  }
  if (f.loading) {
    DOM.detail.innerHTML = `
      <div class="detail-empty">
        <div class="empty-ico spin">${icon('loader', 24)}</div>
        <p>正在读取 ${escapeHtml(f.path)}</p>
      </div>`;
    return;
  }
  if (f.error) {
    DOM.detail.innerHTML = `
      <div class="detail-empty">
        <div class="empty-ico err">${icon('alert', 24)}</div>
        <p>${escapeHtml(f.error)}</p>
      </div>`;
    return;
  }

  const parts = String(f.path || '').split('/');
  const base = parts.pop();
  const dir = parts.join('/');

  const head = `
    <div class="dt-head">
      <div class="dt-subject">${escapeHtml(base || '(未知文件)')}</div>
      <div class="dt-file-path">${dir ? `${escapeHtml(dir)} /` : ''}</div>
      <div class="dt-sha-row">
        <span class="dt-file-size">${fmtBytes(f.size)}</span>
        <button class="btn ghost xs" data-act="wrap" title="右栏只有 380px，长行折行才看得全">${state.wrap ? '不折行' : '自动换行'}</button>
        ${f.html_url ? `<a class="btn ghost xs" href="${escapeHtml(f.html_url)}" target="_blank" rel="noreferrer">${icon('external', 12)}GitHub</a>` : ''}
      </div>
    </div>`;

  let body;
  if (f.binary) {
    body = `<section class="dt-sec"><div class="art-hint">${icon('package', 13)}二进制文件，页面里不展示内容</div></section>`;
  } else if (f.truncated && !f.text) {
    body = `<section class="dt-sec"><div class="art-hint">${icon('alert', 13)}文件太大（${fmtBytes(f.size)}），请到 GitHub 上看</div></section>`;
  } else {
    const lines = String(f.text || '').split('\n');
    body = `
      <div class="code-wrap">
        <pre class="code-lines${state.wrap ? ' wrap' : ''}">${lines.map((l) => `<span class="cl">${escapeHtml(l) || ' '}</span>`).join('')}</pre>
      </div>
      ${f.truncated ? `<div class="code-more">${icon('alert', 11)}文件太长，只显示前 ${lines.length} 行</div>` : ''}`;
  }

  DOM.detail.innerHTML = `<div class="dt-scroll">${head}${body}</div>`;
}

function colorizePatch(patch) {
  return escapeHtml(patch).split('\n').map((line) => {
    if (line.startsWith('@@')) return `<span class="pl-hunk">${line}</span>`;
    if (line.startsWith('+++') || line.startsWith('---')) return `<span class="pl-meta">${line}</span>`;
    if (line.startsWith('+')) return `<span class="pl-add">${line}</span>`;
    if (line.startsWith('-')) return `<span class="pl-del">${line}</span>`;
    return line;
  }).join('\n');
}

/* ============================================================ 演示模式 */

/**
 * 打开页面时默认加载的静态快照，零 API 消耗。
 * 公网部署后大家共用一个出口 IP（匿名 60 次/小时），默认视图必须不花配额，
 * 否则第一个访客翻两下就把后面所有人挡在门外了。
 */
async function loadDemo() {
  try {
    const res = await fetch('demo/demo.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('no demo data');
    const d = await res.json();
    state.demo = d;
    state.demoMode = true;
    state.user = d.user;
    state.repos = d.repos || [];
    state.repo = d.repo.full_name;
    state.meta = d.meta;
    state.branch = d.meta.default_branch;
    state.commits = d.commits || [];
    state.page = 1;
    state.hasMore = false;
    state.selected = null;
    state.detail = null;
    state.artifacts = null;
    state.tree = null;
    state.treeInfo = null;
    state.expanded.clear();
    state.wide.clear();
    state.file = null;
    state.view = 'commits';
    DOM.filesView.hidden = true;
    DOM.graphWrap.hidden = false;
    DOM.searchInput.value = d.source || d.user.login;
    renderUser();
    renderRepos();
    renderCommits();
    // 挑一条自带详情的提交先选中，右侧一打开就有内容
    const withDetail = Object.keys(d.details || {});
    const target = state.commits.find((c) => withDetail.includes(c.sha)) || state.commits[0];
    if (target) selectCommit(target.sha);
  } catch {
    /* 没有演示数据就保持空状态，让用户自己搜 */
  }
}

/* ============================================================ 交互流程 */

function setBusy(on) {
  state.busy = on;
  DOM.searchBtn.disabled = on;
  DOM.searchBtn.innerHTML = on ? icon('loader', 14, 'spin') : '搜索';
}

let lastSearchAt = 0;
let lastQuery = '';

async function searchUser(query) {
  const q = (query || '').trim().replace(/^@/, '');
  if (!q) return;
  // 公网共用配额：连点搜索等于白发请求，同一个人名 1.5 秒内重复搜直接忽略
  if (state.busy) return;
  if (q === lastQuery && Date.now() - lastSearchAt < 1500) return;
  lastQuery = q;
  lastSearchAt = Date.now();
  hideSuggest();
  setBusy(true);
  try {
    const data = await API.get('/api/lookup', { q });
    // owner/name 精确命中仓库 → 直接开仓库；否则精确命中用户 → 进用户主页
    if (data.exactRepo) {
      await openRepoByFullName(data.exactRepo.full_name);
      return;
    }
    if (data.exact) {
      await loadUser(data.exact.login);
      return;
    }
    const items = mixLookupItems(data);
    if (items.length) {
      showLookupSuggest(items, q);
    } else {
      toast(`没找到用户或仓库「${q}」`, 'error');
    }
  } catch (e) {
    handleApiError(e);
  } finally {
    setBusy(false);
  }
}

/* ---------------------------------------------------------- 用户名联想 */

const RECENT_KEY = 'cl.recent';
const SUGGEST_MIN = 2;
const suggestCache = new Map(); // q -> { at, data }，同一串字符几分钟内不重复问 GitHub

function recentUsers() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter((x) => x && x.login).slice(0, 6) : [];
  } catch {
    return [];
  }
}

function rememberUser(u) {
  if (!u || !u.login) return;
  const list = recentUsers().filter((x) => x.login.toLowerCase() !== u.login.toLowerCase());
  list.unshift({ login: u.login, name: u.name || null, avatar: u.avatar || null, type: u.type || 'User' });
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6)));
  } catch {
    /* 隐私模式下写不进去，无所谓 */
  }
}

/** 联想下拉里的一行：用户和仓库共用一套外壳，靠 kind 区分 */
function suggestItemHtml(item, i) {
  if (item.kind === 'repo') {
    const desc = item.description || '暂无描述';
    const meta = `${item.language ? `<i class="lang-dot" style="background:${langColor(item.language)}"></i>` : ''}
      <span class="suggest-star">${icon('star', 10)}${item.stars || 0}</span>`;
    return `<button class="suggest-item" type="button" data-repo="${escapeHtml(item.full_name)}" data-idx="${i}">
      <span class="suggest-ico">${icon(item.fork ? 'git-fork' : 'folder', 15)}</span>
      <span class="suggest-text">
        <span class="suggest-name">${escapeHtml(item.full_name)}</span>
        <span class="suggest-sub">${escapeHtml(desc)}</span>
      </span>
      <span class="suggest-meta">${meta}</span>
      <span class="suggest-type">仓库</span>
    </button>`;
  }
  return `<button class="suggest-item" type="button" data-login="${escapeHtml(item.login)}" data-idx="${i}">
    <img src="${escapeHtml(item.avatar || '')}" alt="" loading="lazy">
    <span class="suggest-text">
      <span class="suggest-name">${escapeHtml(item.login)}</span>
      ${item.name ? `<span class="suggest-sub">${escapeHtml(item.name)}</span>` : ''}
    </span>
    <span class="suggest-type">${item.type === 'Organization' ? '组织' : '用户'}</span>
  </button>`;
}

/** 统一渲染下拉：结果、最近看过、没匹配上，都走这一个出口 */
function renderSuggest({ head, items, hint, empty }) {
  state.suggestItems = items || [];
  state.suggestIndex = -1;

  if (empty) {
    DOM.suggest.hidden = false;
    DOM.searchInput.setAttribute('aria-expanded', 'true');
    DOM.suggest.innerHTML = `<div class="suggest-empty">${empty}</div>`;
    return;
  }
  if (!state.suggestItems.length) {
    hideSuggest();
    return;
  }

  DOM.suggest.hidden = false;
  DOM.searchInput.setAttribute('aria-expanded', 'true');
  DOM.suggest.innerHTML = `
    ${head ? `<div class="suggest-head">${head}</div>` : ''}
    ${state.suggestItems.map(suggestItemHtml).join('')}
    ${hint ? `<div class="suggest-hint">${escapeHtml(hint)}</div>` : ''}`;
}

/** lookup 的候选：用户与仓库交替，最长 12 条 */
function mixLookupItems(data) {
  const users = (data.candidates || []).map((u) => Object.assign({ kind: 'user' }, u));
  const repos = (data.repos || []).map((r) => Object.assign({ kind: 'repo' }, r));
  const out = [];
  for (let i = 0; i < Math.max(users.length, repos.length) && out.length < 12; i += 1) {
    if (users[i]) out.push(users[i]);
    if (repos[i] && out.length < 12) out.push(repos[i]);
  }
  return out;
}

function showLookupSuggest(items, query) {
  if (!items || !items.length) return;
  renderSuggest({
    head: `没找到完全匹配的「${escapeHtml(query)}」，你要找的用户 / 仓库：`,
    items,
  });
}

function pickSuggest(item) {
  if (!item) return;
  if (item.kind === 'repo') openRepoByFullName(item.full_name);
  else loadUser(item.login);
}

function showRecent() {
  const list = recentUsers();
  if (!list.length) {
    hideSuggest();
    return;
  }
  renderSuggest({ head: '最近看过', items: list });
}

function hideSuggest() {
  state.suggestItems = [];
  state.suggestIndex = -1;
  DOM.suggest.hidden = true;
  DOM.suggest.innerHTML = '';
  DOM.searchInput.setAttribute('aria-expanded', 'false');
}

/** 键盘上下移动高亮项；返回 true 表示这次按键被下拉吃掉了 */
function moveSuggest(delta) {
  if (DOM.suggest.hidden || !state.suggestItems.length) return false;
  const n = state.suggestItems.length;
  const cur = state.suggestIndex;
  state.suggestIndex = cur < 0 ? (delta > 0 ? 0 : n - 1) : (cur + delta + n) % n;
  $$('.suggest-item', DOM.suggest).forEach((el, k) => {
    el.classList.toggle('active', k === state.suggestIndex);
  });
  const active = DOM.suggest.querySelector('.suggest-item.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
  return true;
}

let suggestTimer = null;
let suggestSeq = 0;

function onSearchInput() {
  const q = DOM.searchInput.value.trim().replace(/^@/, '');
  clearTimeout(suggestTimer);
  suggestSeq += 1; // 作废还在飞的那个请求
  if (!q) {
    showRecent();
    return;
  }
  if (q.length < SUGGEST_MIN) {
    hideSuggest();
    return;
  }
  suggestTimer = setTimeout(() => fetchSuggest(q), 300);
}

async function fetchSuggest(q) {
  const seq = ++suggestSeq;
  const cached = suggestCache.get(q);
  if (cached && Date.now() - cached.at < 300000) {
    paintSuggest(q, cached.data);
    return;
  }
  try {
    const data = await API.get('/api/suggest', { q });
    if (seq !== suggestSeq) return; // 用户已经又敲了字
    suggestCache.set(q, { at: Date.now(), data });
    paintSuggest(q, data);
  } catch (e) {
    if (seq !== suggestSeq) return;
    if (isRateLimit(e)) {
      hideSuggest();
      handleApiError(e);
      return;
    }
    hideSuggest();
  }
}

function paintSuggest(q, data) {
  if (document.activeElement !== DOM.searchInput) return;
  if (DOM.searchInput.value.trim().replace(/^@/, '') !== q) return;
  const items = data.items || [];
  if (!items.length) {
    renderSuggest({ empty: `没有匹配「${escapeHtml(q)}」的用户或仓库，回车再试一次` });
    return;
  }
  renderSuggest({
    head: `匹配「${escapeHtml(q)}」的用户 / 仓库`,
    items,
    hint: data.partial ? '搜索接口配额紧张，暂时只显示了精确匹配的结果' : '',
  });
}

async function loadUser(login, { repo = '' } = {}) {
  hideSuggest();
  setBusy(true);
  // 从仓库搜索结果进来时，输入框保留 owner/name，而不是只留下 owner
  DOM.searchInput.value = repo || login;
  localStorage.setItem('cl.lastUser', login);
  try {
    const [user, repoData] = await Promise.all([
      API.get('/api/user', { login }),
      API.get('/api/repos', { login }),
    ]);
    state.user = user;
    rememberUser(user);
    state.demoMode = false;
    state.demo = null;
    state.repos = (repoData.repos || []).slice().sort((x, y) => {
      if (x.fork !== y.fork) return x.fork ? 1 : -1;
      return new Date(y.pushed_at || 0) - new Date(x.pushed_at || 0);
    });
    state.detail = null;
    state.artifacts = null;
    state.selected = null;
    renderUser();
    renderRepos();
    renderDetail();
    const fallback = state.repos.find((r) => !r.fork) || state.repos[0];
    const target = repo || (fallback && fallback.full_name);
    if (target) {
      await loadRepo(target);
    } else {
      state.repo = null;
      state.meta = null;
      state.commits = [];
      renderRepoHead();
      renderCommits();
    }
    refreshRate();
  } catch (e) {
    handleApiError(e);
  } finally {
    setBusy(false);
  }
}

/** 打开任意仓库（搜索结果里的 owner/name）：名字属于当前用户就复用现成的仓库列表 */
async function openRepoByFullName(fullName) {
  const name = String(fullName || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) return;
  const owner = name.split('/')[0];
  hideSuggest();
  localStorage.setItem('cl.lastUser', owner);
  if (state.user && state.user.login && state.user.login.toLowerCase() === owner.toLowerCase()) {
    DOM.searchInput.value = name;
    await loadRepo(name);
    return;
  }
  await loadUser(owner, { repo: name });
}

async function loadRepo(fullName) {
  state.repo = fullName;
  state.demoMode = false;
  state.branch = '';
  state.meta = null;
  state.commits = [];
  state.selected = null;
  state.detail = null;
  state.artifacts = null;
  state.tree = null;
  state.treeInfo = null;
  state.treeError = null;
  state.expanded.clear();
  state.wide.clear();
  state.file = null;
  renderRepos();
  renderRepoHead();
  DOM.graphRows.innerHTML = '';
  DOM.graphSvg.innerHTML = '';
  showGraphLoading('正在读取仓库信息…');

  try {
    const meta = await API.get('/api/repo-meta', { repo: fullName });
    state.meta = meta;
    state.branch = meta.default_branch;
    renderRepoHead();
    if (state.view === 'files') await loadTree({ force: true });
    else await loadCommits();
    renderDetail();
    refreshRate();
  } catch (e) {
    hideGraphLoading();
    handleApiError(e);
  }
}

function showGraphLoading(text) {
  DOM.empty.hidden = false;
  DOM.empty.innerHTML = `
    <div class="empty-ico spin">${icon('loader', 26)}</div>
    <h2>${escapeHtml(text)}</h2>
    <p>第一次打开稍慢一点，之后会走本地缓存。</p>`;
}

function hideGraphLoading() {
  DOM.empty.hidden = true;
}

async function loadCommits({ append = false, nocache = false } = {}) {
  if (!state.repo) return;

  if (!append) {
    state.page = 0;
    state.hasMore = false;
    DOM.graphRows.innerHTML = '';
    DOM.graphSvg.innerHTML = '';
    DOM.graphFoot.hidden = true;
    showGraphLoading('正在拉取提交记录…');
  } else {
    state.loadingMore = true;
    renderFoot();
  }

  const page = (state.page || 0) + 1;
  try {
    const data = await API.get('/api/commits', {
      repo: state.repo,
      branch: state.branch,
      author: state.onlyMe ? (state.user?.login || '') : '',
      page,
      per_page: 100,
      nocache: nocache ? '1' : '',
    });
    const list = data.commits || [];
    state.commits = append ? state.commits.concat(list) : list;
    state.page = page;
    state.hasMore = list.length === 100;
    state.loadingMore = false;
    renderCommits();
    if (!state.commits.length) {
      DOM.graphFoot.hidden = true;
      DOM.empty.hidden = false;
      DOM.empty.innerHTML = `
        <div class="empty-ico">${icon('git-commit', 26)}</div>
        <h2>这个分支没有匹配的提交</h2>
        <p>${state.onlyMe ? '取消「只看 TA 的提交」，或者换一个分支看看。' : '换一个分支看看。'}</p>`;
    }
    refreshRate();
  } catch (e) {
    state.loadingMore = false;
    renderFoot();
    if (isRateLimit(e)) {
      refreshRate();
      showRateLimitState();
      return;
    }
    DOM.empty.hidden = false;
    DOM.empty.innerHTML = `
      <div class="empty-ico err">${icon('alert', 26)}</div>
      <h2>拉取失败</h2>
      <p>${escapeHtml(e.message)}</p>`;
  }
}

function renderFoot() {
  if (state.loadingMore) {
    DOM.graphFoot.hidden = false;
    DOM.graphFoot.innerHTML = `<span class="foot-loading">${icon('loader', 14, 'spin')}正在加载更多…</span>`;
    return;
  }
  if (!state.commits.length) {
    DOM.graphFoot.hidden = true;
    DOM.graphFoot.innerHTML = '';
    return;
  }
  DOM.graphFoot.hidden = false;
  DOM.graphFoot.innerHTML = state.hasMore
    ? `<button class="btn ghost sm" data-act="more">${icon('chevron-down', 13)}加载更多提交（已 ${state.commits.length} 条）</button>`
    : `<span class="foot-end">— 到底了 · 共 ${state.commits.length} 次提交 —</span>`;
}

async function selectCommit(sha) {
  if (!sha) return;
  state.selected = sha;
  updateSelection();

  // 演示数据里带了详情的，直接渲染，不发请求
  const cached = state.demoMode && state.demo && state.demo.details && state.demo.details[sha];
  if (cached) {
    state.detail = cached;
    state.artifacts = { available: false, reason: 'demo', items: [] };
    renderDetail();
    return;
  }

  const base = state.commits.find((c) => c.sha === sha);
  state.detail = {
    sha,
    subject: base ? base.subject : '',
    author: base ? base.author : {},
    stats: { additions: 0, deletions: 0, total: 0 },
    files: [],
    body: base ? base.body : '',
    html_url: base ? base.html_url : '',
    loading: true,
  };
  state.artifacts = undefined; // 未知：加载中
  renderDetail();

  const needArtifacts = Boolean(state.token);
  try {
    const jobs = [API.get('/api/commit', { repo: state.repo, sha })];
    jobs.push(needArtifacts ? API.get('/api/artifacts', { repo: state.repo }).catch(() => null) : Promise.resolve(null));
    const [detail, artifacts] = await Promise.all(jobs);
    if (state.selected !== sha) return; // 用户已经点了别的
    state.detail = detail;
    state.artifacts = artifacts;
    renderDetail();
  } catch (e) {
    if (state.selected !== sha) return;
    state.detail = { error: e.message };
    state.artifacts = null;
    renderDetail();
    toast(e.message, 'error');
  }
}

/* ============================================================ 分栏宽度 */

const COL_KEY = 'cl.cols';
const COL_MIN = { side: 180, detail: 300 };
const COL_MAX = { side: 420, detail: 860 };
const COL_MAIN_MIN = 360;     // 中间栏至少留的宽度
const COL_RZ_W = 7;           // 拖动条宽度（与 CSS --rz-w 一致）
const DETAIL_HIDDEN = window.matchMedia('(max-width: 1040px)');

// null = 跟随 CSS 默认值（窄屏时会自动缩小），数字 = 用户拖过
const colCustom = { side: null, detail: null };

function colVarName(which) {
  return which === 'side' ? '--side-w' : '--detail-w';
}

/* 读当前实际宽度：没拖过就读 CSS 里的（含媒体查询结果） */
function colNow(which) {
  if (colCustom[which] !== null) return colCustom[which];
  const raw = getComputedStyle(DOM.shell).getPropertyValue(colVarName(which));
  return parseFloat(raw) || (which === 'side' ? 272 : 380);
}

function applyCol(which) {
  if (colCustom[which] === null) DOM.shell.style.removeProperty(colVarName(which));
  else DOM.shell.style.setProperty(colVarName(which), `${Math.round(colCustom[which])}px`);
}

/* 限制在 [最小, 最小(上限, 给中间栏留够空间)] 之间 */
function limitCol(which, value) {
  const other = DETAIL_HIDDEN.matches
    ? 0
    : colNow(which === 'side' ? 'detail' : 'side');
  const room = document.documentElement.clientWidth - COL_RZ_W * 2 - COL_MAIN_MIN - other;
  const hi = Math.max(COL_MIN[which], Math.min(COL_MAX[which], room));
  return Math.min(Math.max(value, COL_MIN[which]), hi);
}

function persistCols() {
  try {
    if (colCustom.side === null && colCustom.detail === null) localStorage.removeItem(COL_KEY);
    else localStorage.setItem(COL_KEY, JSON.stringify({ side: colCustom.side, detail: colCustom.detail }));
  } catch { /* 隐私模式下忽略 */ }
}

function bindResizer(handle, which) {
  if (!handle) return;
  const sign = which === 'side' ? 1 : -1; // 右侧栏往左拖才是变宽

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('active');
    document.body.classList.add('resizing');

    const startX = e.clientX;
    const startW = colNow(which);
    const badge = showColBadge(which, e.clientX, e.clientY);

    const onMove = (ev) => {
      colCustom[which] = limitCol(which, startW + (ev.clientX - startX) * sign);
      applyCol(which);
      updateColBadge(badge, which, ev.clientX, ev.clientY);
    };
    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      handle.classList.remove('active');
      document.body.classList.remove('resizing');
      if (badge) badge.remove();
      persistCols();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });

  // 双击恢复到默认宽度
  handle.addEventListener('dblclick', () => {
    colCustom[which] = null;
    applyCol(which);
    persistCols();
  });

  // 键盘微调：← → 每次 16px，按住 Shift 每次 48px
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.shiftKey ? 48 : 16) * (e.key === 'ArrowLeft' ? -1 : 1) * sign;
    colCustom[which] = limitCol(which, colNow(which) + step);
    applyCol(which);
    persistCols();
  });
}

/* 拖动时浮在指针上方的宽度提示：左边那条显示「左栏 · 中栏」，右边那条显示「中栏 · 右栏」 */
function mainWidth() {
  if (!DOM.main) return 0;
  return DOM.main.getBoundingClientRect().width;
}

function showColBadge(which, x, y) {
  const el = document.createElement('div');
  el.className = 'col-badge';
  document.body.appendChild(el);
  updateColBadge(el, which, x, y);
  return el;
}

function updateColBadge(el, which, x, y) {
  if (!el) return;
  const side = Math.round(colNow('side'));
  const main = Math.round(mainWidth());
  const detail = Math.round(colNow('detail'));
  const strong = (v) => `<b>${v}</b>`;
  el.innerHTML = which === 'side'
    ? `左栏 ${strong(side)} · 中栏 ${strong(main)}`
    : `中栏 ${strong(main)} · 右栏 ${strong(detail)}`;
  el.style.left = `${x}px`;
  el.style.top = `${y - 12}px`;
}

function initColumns() {
  try {
    const saved = JSON.parse(localStorage.getItem(COL_KEY) || 'null');
    if (saved) {
      if (Number.isFinite(saved.side)) colCustom.side = saved.side;
      if (Number.isFinite(saved.detail)) colCustom.detail = saved.detail;
    }
  } catch { /* 坏数据就当没存过 */ }

  applyCol('side');
  applyCol('detail');
  bindResizer($('#rz-side'), 'side');
  bindResizer($('#rz-detail'), 'detail');

  // 窗口变小时别把中间栏挤没
  window.addEventListener('resize', () => {
    if (colCustom.side === null && colCustom.detail === null) return;
    if (colCustom.side !== null) colCustom.side = limitCol('side', colCustom.side);
    if (colCustom.detail !== null && !DETAIL_HIDDEN.matches) {
      colCustom.detail = limitCol('detail', colCustom.detail);
    }
    applyCol('side');
    applyCol('detail');
  });
}

/* ============================================================ 事件绑定 */

function bindEvents() {
  // 搜索：输入即联想，回车确认
  DOM.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    searchUser(DOM.searchInput.value);
  });
  DOM.searchInput.addEventListener('input', onSearchInput);
  DOM.searchInput.addEventListener('focus', () => {
    if (!DOM.suggest.hidden) return;
    if (!DOM.searchInput.value.trim()) showRecent();
    else onSearchInput();
  });
  DOM.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const down = e.key === 'ArrowDown';
      if (moveSuggest(down ? 1 : -1)) e.preventDefault();
      else if (down && DOM.suggest.hidden) showRecent();
      return;
    }
    if (e.key === 'Enter') {
      if (!DOM.suggest.hidden && state.suggestIndex >= 0) {
        const item = state.suggestItems[state.suggestIndex];
        if (item) {
          e.preventDefault();
          pickSuggest(item);
        }
      }
      return;
    }
    if (e.key === 'Escape') {
      hideSuggest();
      DOM.searchInput.blur();
    }
  });
  DOM.suggest.addEventListener('click', (e) => {
    const item = e.target.closest('[data-login], [data-repo]');
    if (!item) return;
    if (item.dataset.repo) openRepoByFullName(item.dataset.repo);
    else loadUser(item.dataset.login);
  });
  // 鼠标划过时同步高亮，避免键盘和鼠标两个高亮打架
  DOM.suggest.addEventListener('mousemove', (e) => {
    const item = e.target.closest('.suggest-item');
    if (!item) return;
    const idx = Number(item.dataset.idx);
    if (idx === state.suggestIndex) return;
    state.suggestIndex = idx;
    $$('.suggest-item', DOM.suggest).forEach((el, k) => el.classList.toggle('active', k === idx));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-zone')) hideSuggest();
  });

  // 仓库筛选
  DOM.repoFilter.addEventListener('input', () => {
    state.repoFilter = DOM.repoFilter.value.trim();
    renderRepos();
  });

  // 仓库点击
  DOM.repoList.addEventListener('click', (e) => {
    const item = e.target.closest('[data-repo]');
    if (item && item.dataset.repo !== state.repo) loadRepo(item.dataset.repo);
  });

  // 空状态里的示例用户名 / 配额墙上的两个按钮
  DOM.empty.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (act) {
      if (act.dataset.act === 'demo') backToDemo();
      if (act.dataset.act === 'retry') {
        if (state.repo) loadCommits({ nocache: true });
        else if (state.user) loadUser(state.user.login);
        else refreshRate();
      }
      return;
    }
    const btn = e.target.closest('[data-example]');
    if (btn) loadUser(btn.dataset.example);
  });

  // 中间头部的视图切换 / 分支 / 刷新 / 只看 TA
  DOM.repoHead.addEventListener('change', (e) => {
    if (e.target.id === 'branch-select') {
      state.branch = e.target.value;
      if (state.view === 'files') {
        state.expanded.clear();
        state.wide.clear();
        state.file = null;
        renderDetail();
        loadTree({ force: true });
      } else {
        loadCommits();
      }
    }
    if (e.target.id === 'only-me') {
      state.onlyMe = e.target.checked;
      loadCommits();
    }
  });
  DOM.repoHead.addEventListener('click', (e) => {
    const viewBtn = e.target.closest('[data-view]');
    if (viewBtn) {
      setView(viewBtn.dataset.view === 'files' ? 'files' : 'commits');
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'refresh') loadCommits({ nocache: true });
    if (act.dataset.act === 'reload-tree') loadTree({ force: true });
    if (act.dataset.act === 'focus-search') {
      DOM.searchInput.focus();
      DOM.searchInput.select();
    }
  });

  // 文件树：展开 / 收起 / 打开文件
  DOM.filesView.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="collapse"]')) {
      state.expanded.clear();
      state.wide.clear();
      renderFiles();
      return;
    }
    if (e.target.closest('[data-act="reload-tree"]')) {
      loadTree({ force: true });
      return;
    }
    const more = e.target.closest('[data-more]');
    if (more) {
      state.wide.add(more.dataset.more);
      renderFiles();
      return;
    }
    const row = e.target.closest('.frow');
    if (!row) return;
    const path = row.dataset.path;
    const type = row.dataset.type;
    if (type === 'dir') {
      if (state.expanded.has(path)) state.expanded.delete(path);
      else state.expanded.add(path);
      renderFiles();
      return;
    }
    if (type === 'sub') {
      toast('子模块不在这个仓库里，请到 GitHub 上看', 'info');
      return;
    }
    openFile(path);
  });

  // 加载更多
  DOM.graphFoot.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="more"]') && !state.loadingMore) {
      loadCommits({ append: true });
    }
  });

  // 提交列表点击 / 键盘
  DOM.graphRows.addEventListener('click', (e) => {
    const row = e.target.closest('.crow');
    if (row) selectCommit(row.dataset.sha);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select')) return;
    if (!state.commits.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const idx = state.commits.findIndex((c) => c.sha === state.selected);
      const next = e.key === 'ArrowDown'
        ? Math.min(state.commits.length - 1, idx + 1)
        : Math.max(0, idx === -1 ? 0 : idx - 1);
      selectCommit(state.commits[next].sha);
    }
    if (e.key === '/') {
      e.preventDefault();
      DOM.searchInput.focus();
    }
  });

  // 详情面板：复制 sha / 跳到父提交
  DOM.detail.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    if (el.dataset.act === 'copy') {
      const sha = state.detail && state.detail.sha;
      if (!sha) return;
      navigator.clipboard.writeText(sha).then(
        () => toast('已复制 ' + sha.slice(0, 7), 'ok'),
        () => toast('复制失败，请手动选择', 'error')
      );
    }
    if (el.dataset.act === 'goto') {
      const sha = el.dataset.sha;
      if (state.commits.some((c) => c.sha === sha)) selectCommit(sha);
      else toast('父提交不在当前分支的记录里', 'info');
    }
    if (el.dataset.act === 'wrap') {
      const sc = DOM.detail.querySelector('.dt-scroll');
      const top = sc ? sc.scrollTop : 0;
      state.wrap = !state.wrap;
      localStorage.setItem('cl.wrap', state.wrap ? '1' : '0');
      renderFileDetail();
      const sc2 = DOM.detail.querySelector('.dt-scroll');
      if (sc2) sc2.scrollTop = top;
    }
  });

  // 顶部配额刷新
  DOM.rateBadge.addEventListener('click', refreshRate);

  // Token 弹窗
  DOM.btnToken.addEventListener('click', () => {
    DOM.tokenInput.value = state.token;
    DOM.tokenModal.hidden = false;
    setTimeout(() => DOM.tokenInput.focus(), 30);
  });
  DOM.tokenClose.addEventListener('click', () => { DOM.tokenModal.hidden = true; });
  DOM.tokenModal.addEventListener('click', (e) => {
    if (e.target === DOM.tokenModal) DOM.tokenModal.hidden = true;
  });
  // 保存后立刻向 GitHub 验一次，别让人以为"填了却没用"
  async function saveToken() {
    const v = DOM.tokenInput.value.trim();
    state.token = v;
    if (v) localStorage.setItem('cl.token', v);
    else localStorage.removeItem('cl.token');
    DOM.tokenModal.hidden = true;

    if (!v) {
      toast('Token 已清除', 'ok');
      refreshRate();
      return;
    }
    if (!/^(ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)/.test(v)) {
      toast('这串不像 GitHub Token（一般以 ghp_ 或 github_pat_ 开头），仍然试一下', 'error');
    }
    try {
      const data = await API.get('/api/rate');
      state.rate = data;
      if (data.authenticated) {
        toast(`Token 已生效：${data.core.remaining} / ${data.core.limit} 次/小时`, 'ok');
      } else {
        toast('Token 存下了，但 GitHub 仍按匿名算，检查有没有复制完整', 'error');
      }
    } catch (e) {
      toast(
        e && e.status === 401
          ? 'Token 无效（Bad credentials）：没复制完整、已被撤销或已过期'
          : `Token 验证失败：${(e && e.message) || '网络问题'}`,
        'error'
      );
    }
    refreshRate();
    if (state.selected) selectCommit(state.selected);
  }

  DOM.tokenSave.addEventListener('click', saveToken);
  DOM.tokenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveToken();
    }
  });
  DOM.tokenClear.addEventListener('click', () => {
    state.token = '';
    localStorage.removeItem('cl.token');
    DOM.tokenInput.value = '';
    toast('Token 已清除', 'ok');
    refreshRate();
  });
}

/* ============================================================ 启动 */

function boot() {
  mountIconSprite();

  Object.assign(DOM, {
    shell: $('.shell'),
    main: $('.main'),
    searchForm: $('#search-form'),
    searchInput: $('#search-input'),
    searchBtn: $('#search-btn'),
    suggest: $('#suggest'),
    rateBadge: $('#rate-badge'),
    rateText: $('#rate-text'),
    rateIco: $('#rate-ico'),
    btnToken: $('#btn-token'),
    tokenModal: $('#token-modal'),
    tokenInput: $('#token-input'),
    tokenSave: $('#token-save'),
    tokenClear: $('#token-clear'),
    tokenClose: $('#token-close'),
    userCard: $('#user-card'),
    repoFilter: $('#repo-filter'),
    repoList: $('#repo-list'),
    repoHead: $('#repo-head'),
    graphWrap: $('#graph-wrap'),
    graphSvg: $('#graph-svg'),
    graphRows: $('#graph-rows'),
    graphFoot: $('#graph-foot'),
    filesView: $('#files-view'),
    filesBar: $('#files-bar'),
    filesScroll: $('#files-scroll'),
    empty: $('#empty'),
    detail: $('#detail'),
    toastStack: $('#toast-stack'),
  });

  $('#brand-mark').innerHTML = icon('git-branch', 20);
  $('#search-ico').innerHTML = icon('search', 15);
  $('#filter-ico').innerHTML = icon('filter', 13);
  $('#token-ico').innerHTML = icon('key', 15);
  $('#token-close').innerHTML = icon('x', 15);
  $('#rate-ico').innerHTML = icon('alert', 13);
  $('#empty-ico').innerHTML = icon('git-commit', 26);
  $('#detail-empty-ico').innerHTML = icon('git-commit', 26);

  renderUser();
  renderRepos();
  renderRepoHead();
  renderDetail();
  initColumns();
  bindEvents();
  refreshRate();

  const params = new URLSearchParams(location.search);
  const autoUser = params.get('user') || localStorage.getItem('cl.lastUser');
  if (autoUser) {
    DOM.searchInput.value = autoUser;
    loadUser(autoUser);
  } else {
    loadDemo();
  }
}

boot();
