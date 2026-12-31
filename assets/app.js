/* 校招信息查询站 —— 原生 JS 单页应用 */
(() => {
  'use strict';

  // 同源优先：pages.dev 的 data/ 每次部署都是最新数据（短缓存），最可靠。
  // 兜底顺序：GitHub Pages 镜像（随主仓库强推重建，数据新鲜）在前；jsDelivr @master 分支缓存最长 12 小时、
  // 给浏览器 7 天缓存，且镜像仓库超 50MB 后分支解析可能长期不刷新，只能放最后碰运气。
  // 镜像请求一律带时间桶参数 + no-store，防止读回浏览器或 CDN 的旧版本
  const DATA_SOURCES = [
    'data/',
    'https://upkz9bc2k8mevghe.github.io/campus-jobs-site/data/',
    'https://cdn.jsdelivr.net/gh/UPkZ9bC2K8MEvghe/campus-jobs-site@master/data/',
  ];
  let dataBase = DATA_SOURCES[0];
  const PAGE_SIZE = 60;
  const DETAIL_SHARDS = 128; // 必须与 scripts/export-data.mjs 的 SHARD_COUNT 一致；分片越小单片加载越稳（大文件在部分网络会停滞）
  const NATIONWIDE = '__nationwide__';
  const STORAGE_KEY = 'campus-jobs-state-v2';
  const FAV_KEY = 'campus-jobs-favorites';
  // 求职工具：iframe 嵌入的独立工具页（来源：12/career-tools、12/ai-tools）
  const TOOL_PAGES = { career: 'tools/career/', ai: 'tools/ai/' };
  const LIST_VIEWS = new Set(['jobs', 'internships']);
  const ALL_VIEWS = new Set(['jobs', 'internships', 'apps', 'events', 'dashboard', 'soe', 'docs', 'tools']);
  const QUICK_FILTERS = [
    { key: 'open', label: '未截止' },
    { key: 'official', label: '官网直招' },
    { key: 'soe', label: '央国企' },
    { key: 'private', label: '民企' },
    { key: 'fav', label: '我的收藏' },
    { key: 'hot', label: '热门岗位' },
    { key: 'resume', label: '简历匹配 ≥60%' },
  ];
  // 简历匹配阈值（可调，本机记忆；URL 参数 rt 可覆盖）
  const RESUME_TH_KEY = 'campus-jobs-resume-threshold';
  const RESUME_TH_OPTIONS = [40, 60, 80];
  let resumeThreshold = 60;
  try { const v = Number(localStorage.getItem(RESUME_TH_KEY)); if (RESUME_TH_OPTIONS.includes(v)) resumeThreshold = v; } catch { /* ignore */ }
  // 热门榜每个视图保留的条数（按规则评分取头部）
  const HOT_TOP = { jobs: 60, internships: 40 };
  const STATUS_LABELS = {
    urgent: '7 天内截止', asap: '尽快投递', test: '有笔试', over: '已截止',
    open: '只看未截止', official: '只看官网', soe: '只看央国企', private: '只看民企', fav: '只看收藏', hot: '只看热门', resume: '简历匹配 ≥60%',
  };
  const FILTER_GROUPS = ['years', 'cities', 'batches', 'industries', 'ownership', 'degrees'];
  // F1 投递进度：本地状态机（仅存本机 localStorage）
  const APPS_KEY = 'campus-jobs-apps';
  const PROFILE_KEY = 'campus-jobs-profile';
  const APP_STATUSES = [
    { key: 'saved', label: '已收藏' },
    { key: 'applied', label: '已投递' },
    { key: 'test', label: '笔试' },
    { key: 'interview', label: '面试' },
    { key: 'offer', label: 'Offer' },
    { key: 'rejected', label: '已拒' },
  ];
  const APP_STATUS_LABELS = Object.fromEntries(APP_STATUSES.map((s) => [s.key, s.label]));
  const COMPARE_MAX = 4; // F3 岗位对比上限

  const state = {
    view: 'jobs',
    doc: 'interview',
    years: new Set(),
    cities: new Set(),
    batches: new Set(),
    industries: new Set(),
    ownership: new Set(),
    degrees: new Set(),
    status: new Set(),
    q: '',
    sort: 'updated',
  };

  const cache = {
    jobs: null, internships: null,
    search: { jobs: null, internships: null },
    detail: { jobs: [], internships: [] },
    facets: null, dashboard: null, soe: null, docs: null, changelog: null, events: null,
    reviews: null, questions: null, companyQuestions: null,
    hot: { jobs: null, internships: null },
    externalHot: null, // 外部热榜数据源（牛客热榜等）：Map<companyKey, entry>
  };
  const ui = {
    filtered: [], rendered: 0, observer: null, current: null, soeFiltered: [],
    filtersView: null, eventSchool: '',
    compare: new Set(),       // F3 对比集合（内存态）
    deferredPrompt: null,     // F12 PWA 安装提示
  };
  const favorites = new Set();
  const apps = {};            // F1 { id: {status, appliedAt, note, updatedAt} }
  const profile = { major: '', majorOnly: false }; // F9

  const $ = (id) => document.getElementById(id);
  const el = {
    searchBox: $('searchBox'),
    searchInput: $('searchInput'),
    searchClear: $('searchClear'),
    tabs: [...document.querySelectorAll('.tab')],
    subTabs: [...document.querySelectorAll('.sub-tab')],
    docsSubTabs: $('docsSubTabs'),
    countJobs: $('countJobs'), countInternships: $('countInternships'),
    listPane: $('listPane'),
    dashboardPane: $('dashboardPane'), soePane: $('soePane'), docsPane: $('docsPane'),
    eventsPane: $('eventsPane'), eventsList: $('eventsList'), eventsTotal: $('eventsTotal'),
    eventsSchools: $('eventsSchools'), eventsSchoolChips: $('eventsSchoolChips'), countEvents: $('countEvents'),
    sidebar: $('sidebar'), filterToggle: $('filterToggle'), activeCount: $('activeCount'),
    mobileCount: $('mobileCount'), sidebarDone: $('sidebarDone'), resetFilters: $('resetFilters'),
    resultCount: $('resultCount'), activeFilters: $('activeFilters'), sortSelect: $('sortSelect'),
    quickFilters: $('quickFilters'),
    cardList: $('cardList'), sentinel: $('sentinel'), loading: $('loading'),
    footerTotal: $('footerTotal'), lastUpdated: $('lastUpdated'), changelogNote: $('changelogNote'),
    drawer: $('drawer'), drawerMask: $('drawerMask'), drawerTitle: $('drawerTitle'),
    drawerSub: $('drawerSub'), drawerBody: $('drawerBody'), drawerClose: $('drawerClose'), drawerFav: $('drawerFav'),
    years: $('filter-years'), cities: $('filter-cities'), cityMoreList: $('cityMoreList'),
    batches: $('filter-batches'), industries: $('filter-industries'),
    ownership: $('filter-ownership'), degrees: $('filter-degree'), status: $('filter-status'),
    soeGrid: $('soeGrid'), soeTotal: $('soeTotal'), docBody: $('docBody'),
    // 新增功能元素（F1/F3/F5/F9/F11/F12）
    appsPane: $('appsPane'), appsList: $('appsList'), appsStats: $('appsStats'), countApps: $('countApps'),
    exportFavIcs: $('exportFavIcs'), exportEventsIcs: $('exportEventsIcs'), clearApps: $('clearApps'),
    majorInput: $('majorInput'), majorOnly: $('majorOnly'),
    shareBtn: $('shareBtn'),
    compareBar: $('compareBar'), compareCount: $('compareCount'), compareOpen: $('compareOpen'), compareClear: $('compareClear'),
    installBanner: $('installBanner'), installBtn: $('installBtn'), installDismiss: $('installDismiss'),
    toast: $('toast'),
  };

  /* ---------- 工具 ---------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 与导出脚本同款分片哈希，保证 id 落到同一分片文件
  const shardOf = (id) => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return h % DETAIL_SHARDS;
  };

  // 解码列表紧凑格式（scripts/export-data.mjs 的 encodeRows），列顺序必须一致
  function decodeRows(payload) {
    if (Array.isArray(payload)) return payload; // 兼容旧格式
    if (!payload || ![2, 3].includes(payload.v) || !Array.isArray(payload.r)) return [];
    const { d, r } = payload;
    const pick = (k, i) => (i >= 0 && d[k][i] !== undefined ? d[k][i] : '');
    const list = (k, arr) => (arr || []).map((i) => pick(k, i)).filter((v) => v !== '');
    return r.map((a) => {
      const row = {
        id: a[0],
        company: a[1],
        ownership: pick('o', a[2]),
        industries: list('i', a[3]),
        positions: a[4] || [],
        cities: list('c', a[5]),
        nationwide: !!a[6],
        gradYears: a[7] || [],
        gradUnlimited: !!a[8],
        batches: list('b', a[9]),
        degree: list('g', a[10]),
        writtenTest: a[11] === 1 ? true : a[11] === 0 ? false : null,
        deadline: a[12] === undefined ? null : a[12],
        deadlineText: a[13] || '',
        updatedAt: a[14] || '',
        sm: payload.v === 2 ? (a[15] || '') : '',
      };
      if (payload.v === 3) row.positionCount = a[22] ?? row.positions.length;
      if (a[16]) row.source = a[16];
      if (a[17]) row.sourceName = a[17];
      if (a[18]) row.sourceUrl = a[18];
      if (a[19]) row.apply = { url: a[19] };
      if (a[20]) row.note = a[20];
      if (a[21]) row.majors = a[21];
      const dd = daysUntil(row.deadline);
      row.expired = dd != null && dd < 0;
      return row;
    });
  }
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  function daysUntil(dateStr) {
    if (!dateStr) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    const target = new Date(y, m - 1, d);
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((target - base) / 86400000);
  }

  function deadlineMeta(row) {
    const days = daysUntil(row.deadline);
    if (days == null) {
      if (/尽快/.test(row.deadlineText || '')) return { cls: 'asap', text: '尽快投递', days: null };
      return { cls: '', text: row.deadlineText || '截止待定', days: null };
    }
    if (days < 0) return { cls: 'over', text: '已截止', days };
    if (days <= 7) return { cls: 'urgent', text: days === 0 ? '今天截止' : `剩 ${days} 天`, days };
    return { cls: '', text: `截止 ${row.deadline.slice(5)}`, days };
  }

  /* ---------- 热门岗位：用站内现有字段打分，不依赖额外数据 ----------
   * 更新时间（越新越高）+ 截止状态（未截止/临期优先）+ 招聘岗位数 +
   * 覆盖城市数 + 企业性质（央国企/外企）+ 官网直招 + 27 届/秋招加分
   * 每个视图取评分最高的前 N 条（jobs 60 / internships 40）
   */
  function hotScore(row) {
    let score = 0;
    const updatedDays = daysUntil(row.updatedAt);
    if (updatedDays != null) {
      const ago = -updatedDays;
      if (ago <= 1) score += 45;
      else if (ago <= 3) score += 38;
      else if (ago <= 7) score += 30;
      else if (ago <= 30) score += 18;
      else if (ago <= 90) score += 8;
    }
    const deadlineDays = daysUntil(row.deadline);
    if (deadlineDays != null && deadlineDays >= 0) score += deadlineDays <= 7 ? 22 : 14;
    else if (deadlineDays == null && /尽快/.test(row.deadlineText || '')) score += 12;

    score += Math.min(row.positionCount ?? row.positions.length, 50) * 0.8; // 招聘规模
    score += Math.min(row.cities.length, 8);           // 覆盖城市
    if (row.ownership === '央国企') score += 8;
    else if (row.ownership === '外企') score += 6;
    if (row.source === 'official') score += 8;
    if (row.gradYears.includes(2027)) score += 4;
    if (row.batches.some((b) => /秋招|春招|暑期/.test(b))) score += 2;
    // Phase 1：外部热榜加权（牛客公开热推等第三方热度源，确认的公司 +12）
    const extHot = cache.externalHot ? cache.externalHot.get(companyKey(row.company)) : null;
    if (extHot) score += 12;
    return score;
  }

  function ensureHot(tab) {
    if (cache.hot[tab]) return cache.hot[tab];
    const map = new Map();
    const rows = (cache[tab] || []).filter((r) => !r.expired);
    if (!rows.length) return map;
    const ranked = rows
      .map((r) => [r.id, hotScore(r)])
      .sort((a, b) => b[1] - a[1] || 0)
      .slice(0, HOT_TOP[tab] || 60);
    for (const [id, score] of ranked) map.set(id, score);
    cache.hot[tab] = map;
    return map;
  }

  function searchText(row) {
    if (row.__s) return row.__s;
    row.__s = [row.company, (row.positions || []).join(' '), row.cities.join(' '), row.industries.join(' '), row.__search || row.sm || '', row.note || '']
      .join(' ').toLowerCase();
    return row.__s;
  }

  /* ---------- 通用辅助 ---------- */
  let toastTimer = null;
  function toast(msg) {
    if (!el.toast) return;
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 1800);
  }
  // 公司名归一化：去掉括号附注、股份/集团/有限公司等后缀，用于宣讲会↔岗位、面经匹配
  function companyKey(name) {
    return String(name || '')
      .replace(/[（(].*?[)）]/g, '')
      .replace(/(股份有限公司|有限责任公司|有限公司|集团公司|集团|控股|公司|总公司)$/g, '')
      .replace(/\s+/g, '').trim();
  }
  function allRows() { return [...(cache.jobs || []), ...(cache.internships || [])]; }
  // 在两个列表里按公司名查找（先精确，后归一化包含）
  function findRowsByCompany(company) {
    if (!company) return [];
    const key = companyKey(company);
    const exact = allRows().filter((r) => r.company === company);
    if (exact.length) return exact;
    return allRows().filter((r) => companyKey(r.company) === key || (key && companyKey(r.company).includes(key)));
  }

  /* ---------- 状态持久化 ---------- */
  function loadFavorites() {
    try { for (const id of JSON.parse(localStorage.getItem(FAV_KEY) || '[]')) favorites.add(id); } catch { /* ignore */ }
  }

  function saveFavorites() {
    try { localStorage.setItem(FAV_KEY, JSON.stringify([...favorites])); } catch { /* ignore */ }
  }

  /* F1 投递进度（本机存储） */
  function loadApps() {
    try { Object.assign(apps, JSON.parse(localStorage.getItem(APPS_KEY) || '{}')); } catch { /* ignore */ }
  }
  function saveApps() { try { localStorage.setItem(APPS_KEY, JSON.stringify(apps)); } catch { /* ignore */ } }
  function getApp(id) { return apps[id] || null; }
  function appStatusOf(id) { return apps[id]?.status || (favorites.has(id) ? 'saved' : ''); }
  function setAppStatus(id, status) {
    const rec = apps[id] || { status: 'saved', appliedAt: '', note: '', updatedAt: '' };
    rec.status = status;
    rec.updatedAt = new Date().toISOString();
    if (status === 'applied' && !rec.appliedAt) rec.appliedAt = todayStr();
    apps[id] = rec;
    saveApps();
    updateAppsCount();
  }
  function setAppNote(id, note) {
    const rec = apps[id] || { status: 'saved', appliedAt: '', note: '', updatedAt: '' };
    rec.note = note; rec.updatedAt = new Date().toISOString();
    apps[id] = rec; saveApps();
  }
  const NOTE_PLACEHOLDER = '点击添加备注（笔试时间 / 面试轮次 / HR 联系方式等）';
  // 统一备注字段绑定：聚焦清空占位符、输入防抖保存、失焦兜底保存
  function bindNoteField(note, id) {
    if (!note) return;
    let timer = null;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      setAppNote(id, note.textContent.trim());
    };
    note.addEventListener('focus', () => {
      if (note.dataset.empty === 'true') { note.textContent = ''; note.dataset.empty = 'false'; }
    });
    note.addEventListener('input', () => {
      note.dataset.empty = note.textContent.trim() ? 'false' : 'true';
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 400);
    });
    note.addEventListener('blur', () => {
      if (timer) { clearTimeout(timer); timer = null; }
      const v = note.textContent.trim();
      if (!v) { note.textContent = NOTE_PLACEHOLDER; note.dataset.empty = 'true'; }
      setAppNote(id, v);
    });
  }
  // 刷新/关闭页面前，把正在编辑（未失焦）的备注同步落盘，避免丢失
  function flushActiveNote() {
    const el0 = document.activeElement;
    if (el0 && el0.classList && el0.classList.contains('app-note')) {
      setAppNote(el0.dataset.note, el0.textContent.trim());
    }
  }
  function clearApps() {
    for (const k of Object.keys(apps)) delete apps[k];
    saveApps(); updateAppsCount();
    if (state.view === 'apps') renderApps();
  }
  function updateAppsCount() {
    if (el.countApps) el.countApps.textContent = Object.keys(apps).length || '';
  }

  /* F9 我的专业（本机存储） */
  function loadProfile() {
    try {
      const p = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
      if (p) { profile.major = p.major || ''; profile.majorOnly = !!p.majorOnly; }
    } catch { /* ignore */ }
  }
  function saveProfile() { try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch { /* ignore */ } }

  // 收藏 / 深链共用的 job 参数，避免整段 URL 重建时丢失
  function syncJobParam(id) {
    const p = new URLSearchParams(location.search);
    if (id) p.set('job', id); else p.delete('job');
    const url = p.toString() ? `?${p}` : location.pathname;
    history.replaceState(null, '', url);
  }

  function writeState(push = false) {
    const params = new URLSearchParams();
    params.set('view', state.view);
    if (state.view === 'docs') params.set('doc', state.doc);
    if (state.view === 'tools' && state.tool && state.tool !== 'career') params.set('tool', state.tool);
    if (state.q.trim()) params.set('q', state.q.trim());
    if (LIST_VIEWS.has(state.view)) {
      if (state.years.size) params.set('y', [...state.years].join(','));
      if (state.cities.size) params.set('c', [...state.cities].join(','));
      if (state.batches.size) params.set('b', [...state.batches].join(','));
      if (state.industries.size) params.set('i', [...state.industries].join(','));
      if (state.ownership.size) params.set('o', [...state.ownership].join(','));
      if (state.degrees.size) params.set('d', [...state.degrees].join(','));
      if (state.status.size) params.set('st', [...state.status].join(','));
      if (state.sort !== 'updated') params.set('sort', state.sort);
      if (state.status.has('resume') && resumeThreshold !== 60) params.set('rt', String(resumeThreshold));
    }
    if (ui.current) params.set('job', ui.current.id);
    const url = params.toString() ? `?${params}` : location.pathname;
    if (push) history.pushState(null, '', url);
    else history.replaceState(null, '', url);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        view: state.view, doc: state.doc, q: state.q, sort: state.sort,
        years: [...state.years], cities: [...state.cities], batches: [...state.batches],
        industries: [...state.industries], ownership: [...state.ownership],
        degrees: [...state.degrees], status: [...state.status],
      }));
    } catch { /* ignore */ }
  }

  let pendingToolSheet = null;

  function parseUrlState() {
    const p = new URLSearchParams(location.search);
    const rawView = p.get('view');
    state.view = ALL_VIEWS.has(rawView) ? rawView : 'jobs';
    state.doc = ['usage', 'interview', 'experience'].includes(p.get('doc')) ? p.get('doc') : 'interview';
    state.tool = TOOL_PAGES[p.get('tool')] ? p.get('tool') : (state.tool || 'career');
    if (rawView === 'tools') { state.view = 'jobs'; pendingToolSheet = state.tool; }
    if (RESUME_TH_OPTIONS.includes(Number(p.get('rt')))) setResumeThreshold(Number(p.get('rt')));
    // 深链直达求职工具：?view=tools&ct=iv|ats&company=公司&role=岗位（企业静态页按钮使用）
    const ct = p.get('ct');
    if (ct === 'iv' || ct === 'ats') {
      try {
        localStorage.setItem('campus-jobs-ats-prefill', JSON.stringify({
          tool: ct === 'iv' ? 'iv' : 'ats-open',
          company: (p.get('company') || '').slice(0, 80), role: (p.get('role') || '').slice(0, 80), ts: Date.now(),
        }));
      } catch { /* ignore */ }
      state.view = 'jobs';
      state.tool = 'career';
      pendingToolSheet = 'career';
    }
    state.q = p.get('q') || '';
    state.years = new Set((p.get('y') || '').split(',').filter(Boolean));
    state.cities = new Set((p.get('c') || '').split(',').filter(Boolean));
    state.batches = new Set((p.get('b') || '').split(',').filter(Boolean));
    state.industries = new Set((p.get('i') || '').split(',').filter(Boolean));
    state.ownership = new Set((p.get('o') || '').split(',').filter(Boolean));
    state.degrees = new Set((p.get('d') || '').split(',').filter(Boolean));
    state.status = new Set((p.get('st') || '').split(',').filter(Boolean));
    state.sort = p.get('sort') || 'updated';
    return [...p.keys()].length > 0;
  }

  function readState() {
    if (parseUrlState()) return true;
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (s) {
        Object.assign(state, {
          view: s.view || 'jobs', doc: s.doc || 'interview', q: s.q || '', sort: s.sort || 'updated',
          years: new Set(s.years || []), cities: new Set(s.cities || []), batches: new Set(s.batches || []),
          industries: new Set(s.industries || []), ownership: new Set(s.ownership || []),
          degrees: new Set(s.degrees || []), status: new Set(s.status || []),
        });
        if (state.view === 'tools') { state.view = 'jobs'; pendingToolSheet = state.tool || 'career'; }
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  /* ---------- ATS 联动：岗位详情 → 求职工具箱 ---------- */
  const ATS_PREFILL_KEY = 'campus-jobs-ats-prefill';
  const RESUME_KEY = 'campus-jobs-resume';
  function stripHtml(html) {
    const d = document.createElement('div');
    d.innerHTML = String(html || '');
    return (d.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  }
  function buildJobJD(r) {
    const parts = [`公司：${r.company || ''}`];
    if ((r.positions || []).length) parts.push(`招聘岗位：${r.positions.join('、')}`);
    if (r.majors) parts.push(`专业要求：${r.majors}`);
    if ((r.degree || []).length) parts.push(`学历要求：${r.degree.join('、')}`);
    if ((r.industries || []).length) parts.push(`行业：${r.industries.join('、')}`);
    if ((r.cities || []).length) parts.push(`工作地点：${r.cities.join('、')}`);
    const note = stripHtml(r.note);
    if (note) parts.push(`\n岗位说明 / 公告正文：\n${note.slice(0, 6000)}`);
    return parts.join('\n');
  }
  function atsSectionHtml(r) {
    let hasResume = false;
    try { hasResume = !!(localStorage.getItem(RESUME_KEY) || '').trim(); } catch { /* ignore */ }
    const thin = !stripHtml(r.note) && !(r.positions || []).length;
    const head = '<section class="detail-section ats-link"><h3>简历匹配度<span class="section-source">ATS 检测 · 本地计算不上传</span></h3>';
    const actions = '<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="link-btn primary" type="button" id="atsFromJob">🎯 在 ATS 中查看完整报告</button>'
      + '<button class="link-btn" type="button" id="ivFromJob">🗣️ 生成这家公司的面试题</button>'
      + '<button class="link-btn" type="button" id="riskFromJob">去背调这家公司</button></div>';
    const detail = hasResume ? resumeDetail(r) : null;
    if (!detail) {
      const msg = hasResume
        ? '该岗位公告里的可识别关键词较少，暂时无法估算。可把完整 JD 粘贴到 ATS 工具里做六维检测。'
        : '第一次使用时粘贴一次简历，之后会记住，打开任意岗位都能一键检测。';
      return `${head}<p class="muted" style="margin:0 0 10px">${msg}${thin ? '（该岗位公告信息较少，结果仅供参考）' : ''}</p>${actions}</section>`;
    }
    const kw = (list, cls) => list.slice(0, 10).map((x) => `<span class="kw ${cls}">${esc(x)}</span>`).join('');
    const level = detail.score >= resumeThreshold ? 'high' : detail.score >= Math.round(resumeThreshold * 0.6) ? 'mid' : 'low';
    return `${head}
      <div class="resume-score-row">
        <div class="resume-score ${level}"><strong>${detail.score}%</strong><span>岗位关键词覆盖</span></div>
        <div class="resume-kws">
          ${detail.matched.length ? `<div><b>已命中</b>${kw(detail.matched, 'hit')}</div>` : ''}
          ${detail.missing.length ? `<div><b>待补充</b>${kw(detail.missing, 'miss')}</div>` : '<div class="muted">该岗位的可识别关键词已全部覆盖。</div>'}
        </div>
      </div>
      <p class="muted" style="margin:8px 0">${thin ? '该岗位公告信息较少，结果仅供参考。' : ''}分数基于岗位公告中的关键词估算，完整六维评分请在 ATS 工具中查看。</p>
      ${actions}</section>`;
  }
  /* 工具弹层：在当前页面直接打开，不切换视图、不改 URL */
  let toolSheetBound = false;
  function syncToolSheet() {
    const key = TOOL_PAGES[state.tool] ? state.tool : 'career';
    state.tool = key;
    const frame = document.getElementById('toolSheetFrame');
    if (frame && frame.dataset.tool !== key) { frame.src = TOOL_PAGES[key]; frame.dataset.tool = key; }
    const open = document.getElementById('toolSheetNew');
    if (open) open.href = TOOL_PAGES[key];
    for (const b of document.querySelectorAll('#toolSheetSwitch [data-tool]')) {
      b.setAttribute('aria-selected', String(b.dataset.tool === key));
    }
  }
  function openToolSheet(tool = 'career') {
    if (!TOOL_PAGES[tool]) tool = 'career';
    state.tool = tool;
    const sheet = document.getElementById('toolSheet');
    // 兼容旧缓存页面：如果 HTML 里还没有弹层结构，直接打开独立工具页
    if (!sheet) { location.href = TOOL_PAGES[tool]; return; }
    sheet.hidden = false;
    syncToolSheet();
    document.body.style.overflow = 'hidden';
    if (!toolSheetBound) {
      toolSheetBound = true;
      document.getElementById('toolSheetClose')?.addEventListener('click', closeToolSheet);
      document.getElementById('toolSheetMask')?.addEventListener('click', closeToolSheet);
      document.getElementById('toolSheetSwitch')?.addEventListener('click', (e) => {
        const b = e.target.closest('[data-tool]');
        if (!b || b.dataset.tool === state.tool) return;
        state.tool = b.dataset.tool;
        syncToolSheet();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !sheet.hidden) closeToolSheet();
      });
    }
    for (const t of el.tabs) t.setAttribute('aria-selected', String(t.dataset.view === 'tools'));
  }
  function closeToolSheet() {
    const sheet = document.getElementById('toolSheet');
    if (sheet) sheet.hidden = true;
    document.body.style.overflow = '';
    for (const t of el.tabs) t.setAttribute('aria-selected', String(t.dataset.view === state.view));
  }
  function startToolWithJob(prefill, errMsg) {
    try {
      localStorage.setItem(ATS_PREFILL_KEY, JSON.stringify({ ...prefill, ts: Date.now() }));
    } catch { toast(errMsg || '浏览器存储不可用'); return; }
    if (el.drawer.classList.contains('open')) closeDrawer();
    openToolSheet('career');
    // iframe 已加载时直接通知；首次加载由工具页 DOMContentLoaded 自行读取
    const frame = document.getElementById('toolSheetFrame');
    try { frame?.contentWindow?.postMessage({ type: 'cj-ats-prefill' }, location.origin); } catch { /* ignore */ }
  }
  function openIVWithJob(r) {
    startToolWithJob({ tool: 'iv', company: r.company || '', role: (r.positions || [])[0] || '', id: r.id });
  }
  function openATSWithJob(r) {
    startToolWithJob({ jd: buildJobJD(r), company: r.company || '', id: r.id }, '浏览器存储不可用，无法传递 JD');
  }
  function openRiskWithCompany(r) {
    startToolWithJob({ tool: 'risk', company: r.company || '', id: r.id });
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data) return;
    if (e.data.type === 'cj-open-apps') { closeToolSheet(); switchView('apps'); }
  });

  /* ---------- 访问量统计（一台电脑 + 一个 IP 计 1 次） ---------- */
  const DEVICE_KEY = 'campus-jobs-device-id';
  function deviceId() {
    try {
      let id = localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
        localStorage.setItem(DEVICE_KEY, id);
      }
      return id;
    } catch { return ''; }
  }
  async function trackVisit() {
    const box = document.getElementById('visitCounter');
    if (!box) return;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch('/api/visit', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: deviceId() }),
      });
      clearTimeout(timer);
      if (!res.ok) return; // 镜像站 / 本地预览没有后端：保持隐藏
      const d = await res.json();
      if (typeof d.total !== 'number') return;
      document.getElementById('visitTotal').textContent = d.total.toLocaleString('zh-CN');
      document.getElementById('visitToday').textContent = (d.today || 0).toLocaleString('zh-CN');
      box.hidden = false;
    } catch { /* 统计失败不影响页面 */ }
  }
  // 首屏渲染完成后再统计，不占用关键加载时间
  if (document.readyState === 'complete') setTimeout(trackVisit, 1500);
  else window.addEventListener('load', () => setTimeout(trackVisit, 1500), { once: true });

  /* ---------- 视图切换 ---------- */
  function applyView() {
    const isList = LIST_VIEWS.has(state.view);
    el.listPane.hidden = !isList;
    el.dashboardPane.hidden = state.view !== 'dashboard';
    el.soePane.hidden = state.view !== 'soe';
    el.eventsPane.hidden = state.view !== 'events';
    el.docsPane.hidden = state.view !== 'docs';
    el.appsPane.hidden = state.view !== 'apps';
    el.docsSubTabs.hidden = state.view !== 'docs';
    el.searchBox.style.display = (isList || state.view === 'soe') ? '' : 'none';

    for (const t of el.tabs) t.setAttribute('aria-selected', String(t.dataset.view === state.view));
    for (const t of el.subTabs) t.setAttribute('aria-selected', String(t.dataset.doc === state.doc));

    el.searchInput.placeholder = state.view === 'soe' ? '搜索公司名称…' : '搜索公司、岗位、专业、城市…';
    syncMeta();
  }

  // 每个板块使用独立的标题与描述，便于搜索引擎与分享卡片识别
  const VIEW_META = {
    jobs: ['校招信息查询 · 26/27 届校招岗位汇总', '近 8000 家企业校招岗位，按城市、届次、批次、行业、企业性质、学历筛选，默认只显示未截止投递的岗位，每日更新。'],
    internships: ['实习岗位汇总 · 校招信息查询', '近 2000 家企业的实习岗位，按城市、届次、行业、学历筛选，默认只显示未截止投递的岗位。'],
    dashboard: ['数据看板 · 校招信息查询', '校招与实习岗位的行业、城市、批次、企业性质分布统计，基于企业官方招聘公告整理。'],
    soe: ['央国企名录 · 校招信息查询', '央国企与事业单位官方招聘官网入口名录，可直接跳转企业官方招聘页面。'],
    events: ['高校宣讲会日历 · 校招信息查询', '汇总北京大学、北京航空航天大学、北京理工大学等高校就业网公开的宣讲会与招聘会信息，按时间与学校浏览。'],
    docs: ['求职资料 · 校招信息查询', '面试题库与面经分享，帮助应届生完成校招投递准备。'],
    tools: ['求职工具 · 校招信息查询', 'ATS 简历匹配度检测、JD 关键词提取、简历体检、面试题生成、自我介绍润色、求职信与内推话术等免费求职工具，数据仅保存在本机浏览器。'],
    apps: ['我的投递 · 校招信息查询', '在收藏基础上跟踪投递进度：已收藏 → 已投递 → 笔试/面试 → Offer → 已拒，记录投递时间与备注，按截止时间排序，数据仅保存在本机浏览器。'],
  };

  function syncMeta() {
    const [title, desc] = VIEW_META[state.view] || VIEW_META.jobs;
    document.title = title;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute('content', desc);
  }

  async function renderListView() {
    try {
      await loadTab(state.view);
      renderFilters();
      renderResults();
      scheduleSearchIndex(state.view);
    } catch (err) {
      el.cardList.innerHTML = `<div class="empty"><strong>数据加载失败</strong>${esc(err.message)}<br>请检查网络后刷新重试。</div>`;
      el.loading.textContent = '';
    }
  }

  async function switchView(view) {
    if (view === state.view) return;
    if (view === 'tools') { openToolSheet(state.tool || 'career'); return; }
    if (el.drawer.classList.contains('open')) closeDrawer();
    state.view = view;
    if (view === 'docs') state.doc = state.doc || 'interview';
    applyView();
    writeState(true);
    if (view === 'dashboard') await renderDashboard();
    else if (view === 'soe') await renderSOE();
    else if (view === 'events') await renderEvents();
    else if (view === 'docs') renderDocs();
    else if (view === 'apps') await renderApps();
    else await renderListView();
    window.scrollTo({ top: 0 });
  }

  /* ---------- 加载 ---------- */
  // 分源对冲加载（hedged requests）：同源优先，但如果 2.5 秒内没回来，就并行开跑镜像源，
  // 谁先成功用谁。2026-12 实测部分网络到 pages.dev 的 data 文件会停滞 20s 以上，
  // 旧的串行逻辑「20s 同源 + 8s 镜像 + 8s jsDelivr」会让一次点击拖到 36s 后直接报加载超时。
  const SOURCE_HEDGE_MS = 2500;
  const SOURCE_TIMEOUT_MS = 15000;

  function fetchJSONFrom(base, name, timeout, controllers) {
    const local = base === 'data/';
    const controller = new AbortController();
    controllers.push(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    // 镜像（jsDelivr @master / GitHub Pages）会按分支缓存到旧版本，再叠加浏览器 7 天缓存：
    // 带 10 分钟粒度时间桶绕开既有缓存；同源 data/ 本身短缓存，直接取
    const url = local ? `${base}${name}` : `${base}${name}?t=${Math.floor(Date.now() / 600000)}`;
    return fetch(url, { signal: controller.signal, cache: local ? 'default' : 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`${name} 加载失败: ${res.status}`);
        return res.json();
      })
      .then((data) => { clearTimeout(timer); return { data, base }; })
      .catch((err) => {
        clearTimeout(timer);
        throw err.name === 'AbortError' ? new Error(`${name} 加载超时`) : err;
      });
  }

  function loadJSON(name, timeout = 8000) {
    const bases = [dataBase, ...DATA_SOURCES.filter((base) => base !== dataBase)];
    const perSource = Math.max(timeout, SOURCE_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const controllers = [];
      const timers = [];
      let next = 0;
      let failed = 0;
      let settled = false;
      let lastErr;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        controllers.forEach((c) => c.abort());
        fn(value);
      };
      const start = () => {
        if (settled || next >= bases.length) return;
        const base = bases[next++];
        fetchJSONFrom(base, name, perSource, controllers).then(({ data }) => {
          dataBase = base;
          settle(resolve, data);
        }, (err) => {
          lastErr = err;
          failed += 1;
          if (settled) return;
          if (failed >= bases.length) settle(reject, lastErr);
          else if (next < bases.length) start(); // 某个源快速失败（404/断网）就不等对冲计时器
        });
      };
      start();
      for (let i = 1; i < bases.length; i++) {
        timers.push(setTimeout(() => { if (!settled) start(); }, SOURCE_HEDGE_MS * i));
      }
    });
  }

  // 专供本站自有数据（season-history / season-timeline）：镜像站同步有延迟，
  // 走 CDN 会先吃两跳 404 再回退，直接同源一次到位
  async function loadLocalJSON(name, timeout = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`data/${name}`, { signal: controller.signal });
      if (!res.ok) throw new Error(`${name} 加载失败: ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadFacets() {
    if (cache.facets) return cache.facets;
    cache.facets = await loadJSON('facets.json');
    const openJobs = cache.facets.jobs.open ?? cache.facets.jobs.total;
    const openInterns = cache.facets.internships.open ?? cache.facets.internships.total;
    el.countJobs.textContent = openJobs;
    el.countInternships.textContent = openInterns;
    el.footerTotal.textContent = (openJobs + openInterns).toLocaleString('zh-CN');
    return cache.facets;
  }

  // 列表计数只算未截止岗位，与默认展示口径一致
  const openCount = (rows) => rows.filter((r) => !r.expired).length;

  async function loadTab(tab) {
    if (cache[tab]) return cache[tab];
    if (state.view === tab) el.loading.textContent = '正在加载数据…';
    const raw = await loadJSON(`${tab}.json`);
    cache[tab] = decodeRows(raw);
    if (tab === 'jobs') {
      el.countJobs.textContent = openCount(cache.jobs);
      const internN = cache.internships ? openCount(cache.internships) : (cache.facets.internships.open ?? cache.facets.internships.total);
      el.footerTotal.textContent = (openCount(cache.jobs) + internN).toLocaleString('zh-CN');
    }
    if (tab === 'internships') {
      el.countInternships.textContent = openCount(cache.internships);
      const jobN = cache.jobs ? openCount(cache.jobs) : (cache.facets.jobs.open ?? cache.facets.jobs.total);
      el.footerTotal.textContent = (jobN + openCount(cache.internships)).toLocaleString('zh-CN');
    }
    return cache[tab];
  }

  async function loadSearchIndex(tab) {
    if (cache.search[tab] || !cache[tab]) return;
    const index = await loadJSON(`${tab}-search.json`);
    if (!Array.isArray(index)) throw new Error(`${tab}-search.json 格式无效`);
    cache.search[tab] = index;
    cache[tab].forEach((row, i) => {
      row.__search = index[i] || '';
      row.__s = null;
    });
    invalidateResumeScores();
  }

  function scheduleSearchIndex(tab) {
    loadSearchIndex(tab).catch(() => {}).then(() => {
      if (state.view === tab && (state.q || profile.major || resumeKeywords())) renderResults();
    });
  }

  /* ---------- 外部热榜：加载牛客等第三方热度数据源（Phase 1） ---------- */
  async function loadExternalHot() {
    if (cache.externalHot) return cache.externalHot;
    cache.externalHot = new Map();
    try {
      const d = await loadJSON('external-hot.json');
      for (const e of (d && d.entries) || []) {
        if (!e || e.hot !== true) continue;
        const k = companyKey(e.company);
        if (k && !cache.externalHot.has(k)) cache.externalHot.set(k, e);
      }
    } catch (err) { /* 外部热榜文件缺失时降级为纯内部打分 */ }
    return cache.externalHot;
  }

  async function loadDetail(tab, id) {
    const shard = shardOf(id);
    const bucket = cache.detail[tab];
    if (!bucket[shard]) bucket[shard] = await loadJSON(`${tab}-detail-${shard}.json`);
    return bucket[shard][id] || {};
  }

  /* ---------- 筛选面板 ---------- */
  function chip(label, count, active, onClick, extraClass = '', meta = null) {
    const btn = document.createElement('button');
    btn.className = `chip ${extraClass}`.trim();
    btn.type = 'button';
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.innerHTML = `${esc(label)}${count != null ? `<span class="chip-count">${count}</span>` : ''}`;
    if (meta) {
      if (meta.group) btn.dataset.group = meta.group;
      if (meta.value != null) btn.dataset.value = meta.value;
    }
    btn.addEventListener('click', onClick);
    return btn;
  }

  function toggle(set, value) { if (set.has(value)) set.delete(value); else set.add(value); onFilterChange(); }

  function fillChips(container, items, selected, { limit = Infinity, group = '' } = {}) {
    container.innerHTML = '';
    for (const item of items.slice(0, limit)) {
      container.appendChild(chip(item.name, item.count, selected.has(item.name), () => toggle(selected, item.name), '', { group, value: item.name }));
    }
    if (items.length > limit) {
      container.appendChild(chip(`更多 ${items.length - limit} 项`, null, items.slice(limit).some((r) => selected.has(r.name)), () => {
        container.innerHTML = '';
        fillChips(container, items, selected, { group });
        container.appendChild(chip('收起', null, false, () => { container.innerHTML = ''; fillChips(container, items, selected, { limit, group }); }));
      }, 'more'));
    }
  }

  function renderFilters() {
    const facets = cache.facets[state.view];
    el.years.innerHTML = '';
    for (const y of [...facets.gradYears].sort((a, b) => b - a)) {
      el.years.appendChild(chip(`${String(y).slice(2)}届`, null, state.years.has(String(y)), () => toggle(state.years, String(y)), '', { group: 'years', value: String(y) }));
    }
    el.years.appendChild(chip('不限届', null, state.years.has('unlimited'), () => toggle(state.years, 'unlimited'), '', { group: 'years', value: 'unlimited' }));

    el.cities.innerHTML = '';
    const nationwideCount = (cache[state.view] || []).filter((r) => r.nationwide).length;
    if (nationwideCount) el.cities.appendChild(chip('全国多地', nationwideCount, state.cities.has(NATIONWIDE), () => toggle(state.cities, NATIONWIDE), '', { group: 'cities', value: NATIONWIDE }));
    for (const city of facets.cities.slice(0, 9)) {
      el.cities.appendChild(chip(city.name, city.count, state.cities.has(city.name), () => toggle(state.cities, city.name), '', { group: 'cities', value: city.name }));
    }
    const moreBtn = chip(`全部 ${facets.cities.length} 个城市`, null, false, () => {
      const open = el.cityMoreList.classList.toggle('open');
      moreBtn.textContent = open ? '收起城市列表' : `全部 ${facets.cities.length} 个城市`;
      if (open) { renderCityList(''); document.querySelector('.city-search')?.focus(); }
    }, 'more');
    el.cities.appendChild(moreBtn);

    if (!document.querySelector('.city-search')) {
      const search = document.createElement('input');
      search.className = 'city-search';
      search.placeholder = '输入城市名过滤…';
      search.style.display = 'none';
      search.addEventListener('input', () => renderCityList(search.value));
      el.cityMoreList.parentElement.insertBefore(search, el.cityMoreList);
    }

    fillChips(el.batches, facets.batches, state.batches, { limit: 8, group: 'batches' });
    fillChips(el.industries, facets.industries, state.industries, { limit: 9, group: 'industries' });
    fillChips(el.ownership, facets.ownership, state.ownership, { limit: 9, group: 'ownership' });
    fillChips(el.degrees, facets.degree, state.degrees, { limit: 6, group: 'degrees' });

    el.status.innerHTML = '';
    for (const item of [
      { name: 'urgent', label: '7 天内截止' }, { name: 'asap', label: '尽快投递' },
      { name: 'test', label: '有笔试' }, { name: 'over', label: '已截止' },
    ]) {
      el.status.appendChild(chip(item.label, null, state.status.has(item.name), () => toggle(state.status, item.name), '', { group: 'status', value: item.name }));
    }
    ui.filtersView = state.view;
    applyDynamicCounts();
    renderQuickFilters();
    updateActiveCount();
  }

  function renderCityList(keyword) {
    const facets = cache.facets[state.view];
    const list = keyword ? facets.cities.filter((c) => c.name.includes(keyword)) : facets.cities;
    el.cityMoreList.innerHTML = '';
    for (const city of list.slice(0, 400)) {
      el.cityMoreList.appendChild(chip(city.name, city.count, state.cities.has(city.name), () => toggle(state.cities, city.name), '', { group: 'cities', value: city.name }));
    }
    if (!list.length) { const p = document.createElement('p'); p.style.cssText = 'color:#7a8293;font-size:12px;margin:4px 0'; p.textContent = '没有匹配的城市'; el.cityMoreList.appendChild(p); }
    const search = document.querySelector('.city-search');
    if (search) search.style.display = el.cityMoreList.classList.contains('open') ? 'block' : 'none';
    if (el.cityMoreList.classList.contains('open')) applyDynamicCounts();
  }

  function renderQuickFilters() {
    if (!el.quickFilters) return;
    el.quickFilters.innerHTML = '';
    for (const f of QUICK_FILTERS) {
      let count = null;
      if (f.key === 'fav') count = favorites.size;
      else if (f.key === 'hot') {
        const n = ensureHot(state.view).size;
        count = n || null;
      }
      const btn = chip(f.label, count, state.status.has(f.key), () => onQuickFilter(f.key), 'quick');
      if (f.key === 'hot') btn.title = '综合更新时间、截止状态、招聘规模、企业性质排序的头部岗位';
      el.quickFilters.appendChild(btn);
      if (f.key === 'resume') {
        const ready = !!resumeKeywords();
        btn.title = ready ? `只看与你保存的简历关键词匹配度 ≥ ${resumeThreshold}% 的岗位` : '先在「求职工具 → ATS 匹配度检测」里粘贴一次简历';
        if (!ready) btn.classList.add('disabled');
        else {
          const sel = document.createElement('select');
          sel.className = 'resume-th';
          sel.title = '简历匹配阈值';
          sel.setAttribute('aria-label', '简历匹配阈值');
          sel.innerHTML = RESUME_TH_OPTIONS.map((v) => `<option value="${v}"${v === resumeThreshold ? ' selected' : ''}>≥${v}%</option>`).join('');
          sel.addEventListener('click', (e) => e.stopPropagation());
          sel.addEventListener('change', () => {
            setResumeThreshold(Number(sel.value));
            if (!state.status.has('resume')) { state.status.add('resume'); state.sort = 'resume'; el.sortSelect.value = state.sort; }
            onFilterChange();
          });
          el.quickFilters.appendChild(sel);
        }
      }
    }
  }

  function setResumeThreshold(v) {
    if (!RESUME_TH_OPTIONS.includes(v)) return;
    resumeThreshold = v;
    try { localStorage.setItem(RESUME_TH_KEY, String(v)); } catch { /* ignore */ }
    syncResumeLabel();
  }
  function syncResumeLabel() {
    const label = `简历匹配 ≥${resumeThreshold}%`;
    STATUS_LABELS.resume = label;
    const qf = QUICK_FILTERS.find((x) => x.key === 'resume');
    if (qf) qf.label = '简历匹配';
  }
  syncResumeLabel();

  function onQuickFilter(key) {
    if (key === 'resume') {
      if (!resumeKeywords() && !state.status.has('resume')) {
        toast('还没有保存简历：先去「求职工具」粘贴一次简历');
        openToolSheet('career');
        return;
      }
      // 打开时顺带按简历匹配排序，关闭时恢复
      const on = !state.status.has('resume');
      if (on) { state.status.add('resume'); state.sort = 'resume'; }
      else { state.status.delete('resume'); if (state.sort === 'resume') state.sort = 'updated'; }
      el.sortSelect.value = state.sort;
      onFilterChange();
      return;
    }
    if (key !== 'hot') {
      toggle(state.status, key);
      return;
    }
    // 热门是排序型筛选：打开时按热度排序，关闭时恢复按更新时间
    const on = !state.status.has('hot');
    if (on) state.status.add('hot');
    else state.status.delete('hot');
    if (on) state.sort = 'hot';
    else if (state.sort === 'hot') state.sort = 'updated';
    el.sortSelect.value = state.sort;
    onFilterChange();
  }

  const GROUP_PICK = {
    years: (r) => [...r.gradYears.map(String), ...(r.gradUnlimited ? ['unlimited'] : [])],
    cities: (r) => [...r.cities, ...(r.nationwide ? [NATIONWIDE] : [])],
    batches: (r) => r.batches,
    industries: (r) => r.industries,
    ownership: (r) => [r.ownership],
    degrees: (r) => r.degree,
  };

  // 计算某组选项时排除该组已选条件，得到“选了这个之后还剩多少”
  function applyDynamicCounts() {
    if (!cache.facets || !cache[state.view]) return;
    const containers = {
      years: el.years, cities: el.cities, batches: el.batches,
      industries: el.industries, ownership: el.ownership, degrees: el.degrees,
    };
    const sets = {
      years: state.years, cities: state.cities, batches: state.batches,
      industries: state.industries, ownership: state.ownership, degrees: state.degrees,
    };
    for (const group of FILTER_GROUPS) {
      const map = new Map();
      for (const row of cache[state.view]) {
        if (!matchRow(row, group)) continue;
        for (const v of GROUP_PICK[group](row)) map.set(v, (map.get(v) || 0) + 1);
      }
      const targets = [containers[group]];
      if (group === 'cities') targets.push(el.cityMoreList);
      for (const container of targets) {
        for (const btn of container.querySelectorAll('.chip[data-group]')) {
          const value = btn.dataset.value;
          const n = map.get(value) || 0;
          btn.setAttribute('aria-pressed', sets[group].has(value) ? 'true' : 'false');
          const cnt = btn.querySelector('.chip-count');
          if (cnt) cnt.textContent = String(n);
          btn.classList.toggle('zero', n === 0 && !sets[group].has(value));
        }
      }
    }
    // 投递状态由快捷筛选和侧栏共用，同步高亮
    for (const btn of el.status.querySelectorAll('.chip[data-group="status"]')) {
      btn.setAttribute('aria-pressed', state.status.has(btn.dataset.value) ? 'true' : 'false');
    }
  }

  function updateActiveCount() {
    const n = state.years.size + state.cities.size + state.batches.size + state.industries.size + state.ownership.size + state.degrees.size + state.status.size;
    el.activeCount.textContent = n ? n : '';
  }

  /* ---------- 筛选匹配 ---------- */
  // exclude: 统计某组选项计数时跳过该组已选条件（动态计数用）
  function matchRow(row, exclude = '') {
    // 默认不展示已截止岗位，只有主动勾选“已截止”时才显示
    if (row.expired && !state.status.has('over')) return false;
    if (exclude !== 'years' && state.years.size) {
      const hitYear = row.gradYears.some((y) => state.years.has(String(y)));
      const hitUnlimited = state.years.has('unlimited') && row.gradUnlimited;
      if (!hitYear && !hitUnlimited) return false;
    }
    if (exclude !== 'cities' && state.cities.size) {
      const selected = [...state.cities].filter((c) => c !== NATIONWIDE);
      let hit = row.cities.some((c) => selected.some((sel) => c === sel || c.includes(sel) || sel.includes(c)));
      if (!hit && state.cities.has(NATIONWIDE) && row.nationwide) hit = true;
      if (!hit) return false;
    }
    if (exclude !== 'batches' && state.batches.size && !row.batches.some((b) => state.batches.has(b))) return false;
    if (exclude !== 'industries' && state.industries.size && !row.industries.some((i) => state.industries.has(i))) return false;
    if (exclude !== 'ownership' && state.ownership.size && !state.ownership.has(row.ownership)) return false;
    if (exclude !== 'degrees' && state.degrees.size && !row.degree.some((d) => state.degrees.has(d))) return false;

    // 排除型快捷条件：无论其他状态如何都单独生效
    const meta = state.status.size ? deadlineMeta(row) : null;
    if (state.status.has('open') && meta.days != null && meta.days < 0) return false;
    if (state.status.has('official') && row.source !== 'official') return false;
    if (state.status.has('soe') && row.ownership !== '央国企') return false;
    if (state.status.has('private') && row.ownership !== '民企') return false;
    if (state.status.has('fav') && !favorites.has(row.id)) return false;
    if (state.status.has('hot') && !ensureHot(state.view).has(row.id)) return false;
    if (state.status.has('resume')) {
      if (!resumeKeywords()) return false;
      if (!((resumeScore(row) ?? -1) >= resumeThreshold)) return false;
    }

    const includeStatus = ['urgent', 'over', 'asap', 'test'].filter((k) => state.status.has(k));
    if (includeStatus.length) {
      let hit = false;
      for (const key of includeStatus) {
        if (key === 'urgent' && meta.days != null && meta.days >= 0 && meta.days <= 7) hit = true;
        if (key === 'over' && meta.days != null && meta.days < 0) hit = true;
        if (key === 'asap' && meta.days == null && /尽快/.test(row.deadlineText || '')) hit = true;
        if (key === 'test' && row.writtenTest === true) hit = true;
      }
      if (!hit) return false;
    }

    // 多关键词：空格分隔后要求全部命中
    const q = state.q.trim().toLowerCase();
    if (q) {
      const text = searchText(row);
      const tokens = q.split(/\s+/).filter(Boolean);
      if (!tokens.every((t) => text.includes(t))) return false;
    }
    // F9 只看专业匹配：输入专业后只保留有命中的岗位
    if (profile.majorOnly && !matchScore(row)) return false;
    return true;
  }

  function highlight(text) {
    const safe = esc(text);
    const tokens = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return safe;
    const pattern = tokens.map((t) => escRe(esc(t))).sort((a, b) => b.length - a.length).join('|');
    try { return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>'); } catch { return safe; }
  }

  function sortRows(rows) {
    const copy = rows.slice();
    if (state.sort === 'hot') {
      const hot = ensureHot(state.view);
      copy.sort((a, b) => (hot.get(b.id) || 0) - (hot.get(a.id) || 0) || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    } else if (state.sort === 'resume') {
      const v = (r) => { const x = resumeScore(r); return x == null ? -1 : x; };
      copy.sort((a, b) => v(b) - v(a) || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    } else if (state.sort === 'company') copy.sort((a, b) => a.company.localeCompare(b.company, 'zh'));
    else if (state.sort === 'deadline') {
      const group = (r) => { const d = daysUntil(r.deadline); if (d == null) return 1; return d >= 0 ? 0 : 2; };
      copy.sort((a, b) => {
        const ga = group(a), gb = group(b);
        if (ga !== gb) return ga - gb;
        if (ga === 0) { const diff = daysUntil(a.deadline) - daysUntil(b.deadline); if (diff) return diff; }
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });
    } else copy.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.company.localeCompare(b.company, 'zh'));
    return copy;
  }

  /* ---------- 列表渲染 ---------- */
  function cardHtml(row) {
    const meta = deadlineMeta(row);
    const years = row.gradUnlimited ? ['不限届', ...row.gradYears.map((y) => `${y}届`)] : row.gradYears.map((y) => `${y}届`);
    const yearLabels = years.slice(0, 3).join(' · ');
    const cities = row.cities.length ? row.cities.slice(0, 3).join(' / ') : (row.nationwide ? '全国多地' : '未注明');
    const cityText = row.nationwide && row.cities.length ? `${cities} 等 · 全国多地` : cities;
    // 同公司已合并成一条，岗位可能很多，卡片上只列前几个
    const positionCount = row.positionCount ?? row.positions.length;
    const positionText = row.positions.length
      ? (positionCount > 4
        ? `${row.positions.slice(0, 4).join(' / ')} 等 ${positionCount} 个岗位`
        : row.positions.join(' / '))
      : '岗位信息详见公告';
    const score = matchScore(row);
    const appSt = appStatusOf(row.id);
    return `<article class="job-card" data-id="${esc(row.id)}" tabindex="0">
      <div class="job-card-top">
        <span class="job-company">${highlight(row.company)}</span>
        ${row.source === 'official' ? '<span class="badge official">官网</span>' : ''}
        ${ensureHot(state.view).has(row.id) ? '<span class="badge hot">热门</span>' : ''}
        <span class="badge ownership">${esc(row.ownership)}</span>
        ${score ? matchBadge(score) : ''}
        ${resumeBadge(resumeScore(row))}
        ${appSt && appSt !== 'saved' ? `<span class="badge st-${appSt}">${APP_STATUS_LABELS[appSt]}</span>` : ''}
        ${positionCount > 1 ? `<span class="badge positions">${positionCount} 个岗位</span>` : ''}
        ${yearLabels ? `<span class="badge year">${esc(yearLabels)}</span>` : ''}
        <span class="deadline ${meta.cls}">${esc(meta.text)}</span>
        <button class="compare-toggle${ui.compare.has(row.id) ? ' active' : ''}" data-compare="${esc(row.id)}" aria-label="加入对比" title="加入对比">⇄</button>
        <button class="fav-btn${favorites.has(row.id) ? ' active' : ''}" data-fav="${esc(row.id)}" aria-pressed="${favorites.has(row.id)}" aria-label="收藏岗位" title="${favorites.has(row.id) ? '取消收藏' : '收藏'}">★</button>
      </div>
      <div class="job-positions">${highlight(positionText)}</div>
      <div class="job-meta">
        <span>城市 <b>${highlight(cityText)}</b></span>
        ${row.batches.length ? `<span>批次 <b>${esc(row.batches.slice(0, 2).join(' / '))}</b></span>` : ''}
        ${row.degree.length ? `<span>学历 <b>${esc(row.degree.join('/'))}</b></span>` : ''}
        ${row.writtenTest ? '<span class="badge test">有笔试</span>' : ''}
        ${row.industries.length ? `<span>${esc(row.industries.slice(0, 2).join(' / '))}</span>` : ''}
      </div>
    </article>`;
  }

  function renderPage() {
    const next = ui.filtered.slice(ui.rendered, ui.rendered + PAGE_SIZE);
    if (!next.length) return;
    const frag = document.createElement('div');
    frag.innerHTML = next.map(cardHtml).join('');
    while (frag.firstChild) el.cardList.appendChild(frag.firstChild);
    ui.rendered += next.length;
    el.loading.textContent = ui.rendered >= ui.filtered.length ? '' : '继续下滑加载更多…';
  }

  function renderResults() {
    const rows = sortRows((cache[state.view] || []).filter(matchRow));
    ui.filtered = rows;
    ui.rendered = 0;
    el.cardList.innerHTML = '';
    el.loading.textContent = '';
    el.resultCount.innerHTML = `筛选后 <b>${rows.length}</b> 条 / 共 ${(cache[state.view] || []).length} 条`;
    el.mobileCount.textContent = `${rows.length} 条`;
    renderActiveTags();
    if (!rows.length) {
      if (state.status.has('resume')) {
        if (!resumeKeywords()) {
          el.cardList.innerHTML = `<div class="empty"><strong>还没有保存简历</strong>先到「求职工具 → ATS 匹配度检测」粘贴一次简历，之后列表会自动显示匹配分。<div><button id="emptyResumeGo">去粘贴简历</button></div></div>`;
          $('emptyResumeGo')?.addEventListener('click', () => openToolSheet('career'));
        } else {
          const lower = RESUME_TH_OPTIONS.filter((v) => v < resumeThreshold).pop();
          el.cardList.innerHTML = `<div class="empty"><strong>没有匹配度 ≥${resumeThreshold}% 的岗位</strong>当前简历与这批岗位的关键词重合较少，可以降低阈值看看。${lower ? `<div><button id="emptyResumeLower">降到 ≥${lower}%</button><button id="emptyResumeOff">关闭简历筛选</button></div>` : '<div><button id="emptyResumeOff">关闭简历筛选</button></div>'}</div>`;
          $('emptyResumeLower')?.addEventListener('click', () => { setResumeThreshold(lower); onFilterChange(); });
          $('emptyResumeOff')?.addEventListener('click', () => {
            state.status.delete('resume');
            if (state.sort === 'resume') { state.sort = 'updated'; el.sortSelect.value = 'updated'; }
            onFilterChange();
          });
        }
        return;
      }
      el.cardList.innerHTML = `<div class="empty"><strong>没有符合条件的岗位</strong>试试减少筛选条件，或者加选「全国多地」——很多企业只在公告里写代表性城市。<div><button id="emptyNationwide">加选「全国多地」</button></div></div>`;
      $('emptyNationwide')?.addEventListener('click', () => { state.cities.add(NATIONWIDE); onFilterChange(); });
      return;
    }
    renderPage();
  }

  function renderActiveTags() {
    const groups = [
      ['years', state.years, (v) => (v === 'unlimited' ? '不限届' : `${String(v).slice(2)}届`)],
      ['cities', state.cities, (v) => (v === NATIONWIDE ? '全国多地' : v)],
      ['batches', state.batches, (v) => v], ['industries', state.industries, (v) => v],
      ['ownership', state.ownership, (v) => v], ['degrees', state.degrees, (v) => v],
      ['status', state.status, (v) => STATUS_LABELS[v] || v],
    ];
    el.activeFilters.innerHTML = '';
    for (const [, set, label] of groups) {
      for (const value of set) {
        const tag = document.createElement('span');
        tag.className = 'active-tag';
        tag.innerHTML = `${esc(label(value))}<button aria-label="移除">×</button>`;
        tag.querySelector('button').addEventListener('click', () => { set.delete(value); onFilterChange(); });
        el.activeFilters.appendChild(tag);
      }
    }
  }

  function onFilterChange() {
    writeState();
    if (LIST_VIEWS.has(state.view)) {
      // 同一视图内只更新 chip 状态与计数，避免整块筛选面板重绘
      if (ui.filtersView === state.view && cache.facets) {
        applyDynamicCounts();
        renderQuickFilters();
      } else {
        renderFilters();
      }
      renderResults();
      if (el.cityMoreList.classList.contains('open')) renderCityList(document.querySelector('.city-search')?.value || '');
      updateActiveCount();
    } else if (state.view === 'soe') renderSOE();
  }

  function toggleFavorite(id) {
    if (!favorites.has(id)) {
      favorites.add(id);
      // F1：收藏即建立投递记录（状态“已收藏”），记录与备注独立于收藏保留
      if (!apps[id]) { apps[id] = { status: 'saved', appliedAt: '', note: '', updatedAt: new Date().toISOString() }; saveApps(); }
      // F2：首次收藏时请求通知权限，用于截止提醒
      if (!sessionStorage.getItem('notif-asked')) { sessionStorage.setItem('notif-asked', '1'); ensureNotificationPermission(); }
    } else {
      favorites.delete(id);
    }
    saveFavorites();
    updateAppsCount();
    for (const btn of document.querySelectorAll(`.fav-btn[data-fav="${id}"]`)) {
      const active = favorites.has(id);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.title = active ? '取消收藏' : '收藏';
    }
    if (ui.current && ui.current.id === id) syncDrawerFav();
    renderQuickFilters();
    if (state.status.has('fav')) renderResults();
    if (state.view === 'apps') renderApps();
  }

  function syncDrawerFav() {
    if (!el.drawerFav) return;
    const active = !!ui.current && favorites.has(ui.current.id);
    el.drawerFav.classList.toggle('active', active);
    el.drawerFav.textContent = active ? '★' : '☆';
    el.drawerFav.setAttribute('aria-pressed', String(active));
    el.drawerFav.title = active ? '取消收藏' : '收藏';
  }

  /* ---------- 详情抽屉 ---------- */
  async function openDrawer(row, tab, { history: historyMode = true } = {}) {
    ui.current = row;
    el.drawerTitle.textContent = row.company;
    const sub = [row.ownership, (row.industries || []).join(' / ')].filter(Boolean).join(' · ');
    el.drawerSub.textContent = sub;
    el.drawerBody.innerHTML = '<div class="loading">加载详情…</div>';
    el.drawer.classList.add('open');
    el.drawerMask.classList.add('open');
    document.body.style.overflow = 'hidden';
    syncDrawerFav();
    if (historyMode) syncJobParam(row.id);

    try {
      // 官网正文也已移到详情分片，所有来源统一按需加载。
      const detail = await loadDetail(tab, row.id);
      renderDrawerBody({ ...row, ...detail }, tab);
    } catch (e) {
      const msg = /Failed to fetch|NetworkError|503/.test(e.message) ? '网络请求失败，请检查网络后重试' : e.message;
      el.drawerBody.innerHTML = `<div class="empty">详情加载失败：${esc(msg)}<button class="retry-btn" type="button">重试</button></div>`;
      el.drawerBody.querySelector('.retry-btn').addEventListener('click', () => openDrawer(row, tab, { history: false }));
    }
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function buildIcs(row) {
    const [y, m, d] = row.deadline.split('-').map(Number);
    const start = `${y}${pad2(m)}${pad2(d)}`;
    const next = new Date(y, m - 1, d + 1);
    const end = `${next.getFullYear()}${pad2(next.getMonth() + 1)}${pad2(next.getDate())}`;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    const escIcs = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
    const desc = [...(row.positions || []).slice(0, 6), row.apply && row.apply.url].filter(Boolean).join('\n');
    return [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//campus-jobs//CN', 'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      `UID:${row.id}@campus-jobs`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${escIcs(`${row.company} 投递截止`)}`,
      `DESCRIPTION:${escIcs(desc)}`,
      'BEGIN:VALARM', 'TRIGGER:-P3D', 'ACTION:DISPLAY', `DESCRIPTION:${escIcs('还有 3 天截止')}`, 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n');
  }

  function downloadFile(name, content, type) {
    const blob = new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* 历年校招时间：scripts/fetch-season-history.mjs 抓自按届维护的社区校招汇总仓库，
   * 给出同一家企业 2024/2025/2026 届各批次的真实启动日期，能看出「往年几月开秋招」。
   * bulk=true 的是维护者批量登记日（几十家共用同一天），只展示到月份，不假装是精确启动日。 */
  const SH_ORDER = ['提前批', '秋招', '春招', '暑期实习', '日常实习', '寒假实习', '实习'];

  function seasonHistoryFor(company) {
    const table = cache.seasonHistory?.companies;
    const key = companyKey(company || '');
    if (!table || !key) return null;
    if (table[company]) return table[company];
    let hit = Object.keys(table).find((name) => companyKey(name) === key);
    // 岗位上的公司名常带业务后缀（「字节跳动 Data」），退一步做前缀包含匹配
    if (!hit) {
      hit = Object.keys(table).find((name) => {
        const k = companyKey(name);
        return k.length >= 2 && (key.startsWith(k) || k.startsWith(key));
      });
    }
    return hit ? table[hit] : null;
  }

  function seasonHistoryHtml(company) {
    const list = seasonHistoryFor(company);
    if (!list?.length) return '';
    const years = [...new Set(list.map((x) => x.gradYear))].sort((a, b) => b - a);
    const rows = years.map((y) => {
      const items = list.filter((x) => x.gradYear === y)
        .sort((a, b) => ((SH_ORDER.indexOf(a.batch) + 1) || 99) - ((SH_ORDER.indexOf(b.batch) + 1) || 99));
      const chips = items.map((t) => {
        const [, m, d] = t.date.split('-');
        const when = t.bulk ? `${Number(m)} 月` : `${Number(m)}-${Number(d)}`;
        const title = t.bulk ? ` title="该日期有 ${t.shared} 家企业共用，属批量登记日，仅月份可信"` : '';
        return `<span class="season-chip${t.bulk ? ' bulk' : ''}"${title}><b>${esc(t.batch)}</b>${esc(when)}</span>`;
      }).join('');
      return `<div class="season-year"><span class="season-year-label">${y} 届</span><span class="season-chips">${chips}</span></div>`;
    }).join('');
    const span = years.length > 1 ? `${years[years.length - 1]}–${years[0]} 届` : `${years[0]} 届`;
    return `<section class="detail-section"><h3>历年校招时间<span class="section-source">来源：社区校招汇总仓库 · ${esc(span)}</span></h3>
        <div class="season-history">${rows}</div>
        <p class="season-tip">可按往届时间推断今年节奏（秋招多在 7–8 月开、春招多在 2–3 月开）。浅色日期为维护者批量登记日，仅月份可信；以企业官方公告为准。</p></section>`;
  }

  /* 校招日程：scripts/fetch-season-timeline.mjs 抓自牛客的一手网申起止日期，能直接判断「现在还能不能投」。 */
  function seasonTimelineFor(company) {
    const table = cache.seasonTimeline?.companies;
    const key = companyKey(company || '');
    if (!table || !key) return null;
    if (table[company]) return table[company];
    const hit = Object.keys(table).find((name) => companyKey(name) === key);
    return hit ? table[hit] : null;
  }

  function seasonTimelineHtml(company) {
    const list = seasonTimelineFor(company);
    if (!list?.length) return '';
    const rows = list.map((t) => {
      const span = t.start || t.end ? `${t.start || '?'} ~ ${t.end || '?'}` : '待公告';
      const extra = t.supplementStart ? `（补录 ${t.supplementStart} 起）` : '';
      return `<div class="season-row"><span class="season-label">${esc(t.batchName || '')}</span><span>${esc(span)}${esc(extra)}</span></div>`;
    }).join('');
    return `<section class="detail-section"><h3>校招日程<span class="section-source">来源：牛客校招日程 · 官方公告网申起止</span></h3>
        <div class="season-list">${rows}</div>
        <p class="season-tip">为该企业公告中写明的网申起止日期，可直接判断当前是否还能投递；以企业官方公告为准。</p></section>`;
  }

  function renderDrawerBody(r, tab) {
    const meta = deadlineMeta(r);
    const years = r.gradUnlimited ? ['不限届', ...r.gradYears.map((y) => `${y}届`)] : r.gradYears.map((y) => `${y}届`);
    const links = [];
    if (r.announce && r.announce.url) links.push(`<a class="link-btn" href="${esc(r.announce.url)}" target="_blank" rel="noopener">查看公告原文 ↗</a>`);
    if (r.apply && r.apply.url) {
      links.push(`<a class="link-btn primary" href="${esc(r.apply.url)}" target="_blank" rel="noopener">${r.apply.email ? '投递邮箱' : '立即投递 ↗'}</a>`);
      if (r.apply.email) links.push(`<button class="copy-btn" id="copyEmail">复制邮箱</button>`);
    }
    const noteLinks = (r.noteLinks || []).map((l) => `<a class="link-btn" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('');
    const row = (label, value) => value ? `<div class="detail-row"><dt>${esc(label)}</dt><dd>${value}</dd></div>` : '';
    const tags = (list) => list.length ? `<span class="detail-tags">${list.map((x) => `<span class="badge">${esc(x)}</span>`).join('')}</span>` : '—';
    const icsBtn = r.deadline ? '<button class="copy-btn" id="exportIcs">导出日历 (.ics)</button>' : '';
    const positions = r.positions || [];
    const POSITION_PAGE_SIZE = 50;
    const positionPageHtml = (page) => positions
      .slice(page * POSITION_PAGE_SIZE, (page + 1) * POSITION_PAGE_SIZE)
      .map((p) => `<div>· ${esc(p)}</div>`).join('');
    const positionPager = positions.length > POSITION_PAGE_SIZE
      ? `<div style="display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap">
          <button class="copy-btn" type="button" id="positionPrev">上一页</button>
          <span id="positionPage" class="muted"></span>
          <button class="copy-btn" type="button" id="positionNext">下一页</button>
        </div>`
      : '';

    el.drawerBody.innerHTML = `
      ${appStatusSectionHtml(r)}
      <section class="detail-section"><h3>投递入口</h3>${links.length || icsBtn ? `${links.join('')}${icsBtn}` : '<span style="color:#7a8293;font-size:13px">公告未提供直接链接</span>'}</section>
      <div id="seasonSlot"></div>
      <section class="detail-section"><h3>基本信息</h3><dl class="detail-rows">
        ${row('企业性质', esc(r.ownership))}
        ${row('行业分类', tags(r.industries || []))}
        ${row('届次', tags(years))}
        ${row('批次', tags(r.batches || []))}
        ${row('学历要求', tags(r.degree || []))}
        ${row('专业要求', esc(r.majors || '—'))}
        ${row('是否笔试', r.writtenTest === true ? '有笔试' : r.writtenTest === false ? '无笔试' : '未注明')}
      </dl></section>
      <section class="detail-section"><h3>岗位与地点</h3><dl class="detail-rows">
        ${row('招聘岗位', positions.length ? `<div id="positionList">${positionPageHtml(0)}</div>${positionPager}` : '—')}
        ${row('工作地点', `${esc((r.cities || []).join(' / ') || '未注明')}${r.nationwide ? ' <span class="badge">含全国多地</span>' : ''}`)}
        ${row('截止时间', `${esc(r.deadline || r.deadlineText || '未注明')} <span class="deadline ${meta.cls}">${esc(meta.text)}</span>`)}
        ${row('更新时间', esc(r.updatedAt || '—'))}
        ${row('公告来源', r.sourceName ? `<a href="${esc(r.sourceUrl || '#')}" target="_blank" rel="noopener">${esc(r.sourceName)} ↗</a>` : esc(r.source || '—'))}
      </dl></section>
      ${r.note ? `<section class="detail-section"><h3>备注</h3><div class="note-box">${esc(r.note)}</div>${noteLinks ? `<div style="margin-top:8px">${noteLinks}</div>` : ''}</section>` : ''}
    `;
    if (positions.length > POSITION_PAGE_SIZE) {
      let currentPage = 0;
      const pageCount = Math.ceil(positions.length / POSITION_PAGE_SIZE);
      const updatePositions = () => {
        $('positionList').innerHTML = positionPageHtml(currentPage);
        $('positionPage').textContent = `第 ${currentPage + 1} / ${pageCount} 页 · 共 ${positions.length} 个岗位`;
        $('positionPrev').disabled = currentPage === 0;
        $('positionNext').disabled = currentPage === pageCount - 1;
      };
      $('positionPrev').addEventListener('click', () => {
        if (currentPage > 0) { currentPage -= 1; updatePositions(); }
      });
      $('positionNext').addEventListener('click', () => {
        if (currentPage < pageCount - 1) { currentPage += 1; updatePositions(); }
      });
      updatePositions();
    }
    $('copyEmail')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(r.apply.email); $('copyEmail').textContent = '已复制'; }
      catch { $('copyEmail').textContent = '复制失败，请手动选择'; }
    });
    $('exportIcs')?.addEventListener('click', () => {
      downloadFile(`${r.company}-投递截止.ics`, buildIcs(r), 'text/calendar;charset=utf-8');
    });
    // F1 投递进度区交互
    bindDrawerAppStatus(r);
    // 求职工具联动：一键把本岗位 JD 送进 ATS 匹配度检测
    appendDrawerSection(atsSectionHtml(r), () => {
      el.drawerBody.querySelector('#atsFromJob')?.addEventListener('click', () => openATSWithJob(r));
      el.drawerBody.querySelector('#ivFromJob')?.addEventListener('click', () => openIVWithJob(r));
      el.drawerBody.querySelector('#riskFromJob')?.addEventListener('click', () => openRiskWithCompany(r));
    });
    // F4/F7/F8/F10 异步加载并追加：相似推荐 / 近期宣讲会 / 面试题 / 面经
    renderDrawerExtras(r, tab);
  }

  function closeDrawer() {
    el.drawer.classList.remove('open');
    el.drawerMask.classList.remove('open');
    document.body.style.overflow = '';
    ui.current = null;
    syncDrawerFav();
    syncJobParam(null);
  }

  function findRowById(id) {
    for (const tab of ['jobs', 'internships']) {
      const row = cache[tab]?.find((r) => r.id === id);
      if (row) return { row, tab };
    }
    return null;
  }

  async function openJobById(id, opts) {
    const found = findRowById(id);
    if (found) return openDrawer(found.row, found.tab, opts);
    for (const tab of ['jobs', 'internships']) {
      try {
        await loadTab(tab);
        const hit = cache[tab] && cache[tab].find((r) => r.id === id);
        if (hit) return openDrawer(hit, tab, opts);
      } catch { /* 忽略，继续找下个列表 */ }
    }
    closeDrawer();
  }

  /* ---------- 宣讲会日历 ---------- */
  const EVENT_WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function eventDayLabel(date, today) {
    const d = new Date(`${date}T00:00:00`);
    const diff = Math.round((d - new Date(`${today}T00:00:00`)) / 86400000);
    const base = `${d.getMonth() + 1}月${d.getDate()}日 ${EVENT_WEEK[d.getDay()]}`;
    if (diff === 0) return `${base} · 今天`;
    if (diff === 1) return `${base} · 明天`;
    return diff > 1 ? `${base} · 还有 ${diff} 天` : base;
  }

  async function renderEvents() {
    try {
      if (!cache.events) cache.events = await loadJSON('events.json');
    } catch (err) {
      el.eventsList.innerHTML = `<div class="empty"><strong>宣讲会加载失败</strong>${esc(err.message)}</div>`;
      return;
    }
    const data = cache.events;
    const all = data.events || [];
    el.countEvents.textContent = all.length || '';
    el.eventsTotal.textContent = all.length;
    el.eventsSchools.textContent = new Set(all.map((e) => e.schoolKey)).size;
    // F7 宣讲会 ↔ 岗位联动：预加载岗位列表以统计同企业岗位数
    await Promise.all([loadTab('jobs').catch(() => {}), loadTab('internships').catch(() => {})]);

    el.eventsSchoolChips.innerHTML = '';
    const mk = (label, key, count) => chip(label, count, ui.eventSchool === key, () => {
      ui.eventSchool = ui.eventSchool === key ? '' : key;
      renderEvents();
    }, 'chip-sm');
    el.eventsSchoolChips.appendChild(mk('全部高校', '', all.length));
    for (const s of data.schools || []) {
      const n = all.filter((e) => e.schoolKey === s.key).length;
      if (n) el.eventsSchoolChips.appendChild(mk(s.name, s.key, n));
    }

    const rows = ui.eventSchool ? all.filter((e) => e.schoolKey === ui.eventSchool) : all;
    if (!rows.length) {
      el.eventsList.innerHTML = '<div class="empty">近期暂无宣讲会，秋招结束后会逐步更新。</div>';
      return;
    }
    const today = data.today || new Date().toISOString().slice(0, 10);
    const groups = new Map();
    for (const e of rows) {
      if (!groups.has(e.date)) groups.set(e.date, []);
      groups.get(e.date).push(e);
    }
    el.eventsList.innerHTML = [...groups.entries()].map(([date, list]) => `
      <section class="event-day">
        <h3>${esc(eventDayLabel(date, today))}<span>${list.length} 场</span></h3>
        <div class="event-items">
          ${list.map((e) => {
            const n = findRowsByCompany(e.company).length;
            return `<a class="event-item" href="${esc(e.url)}" target="_blank" rel="noopener">
            <div class="event-time">${esc(e.start.slice(11, 16))}${e.end ? `–${esc(e.end.slice(11, 16))}` : ''}</div>
            <div class="event-main">
              <div class="event-title">${esc(e.title)}</div>
              <div class="event-meta">${esc(e.company || '—')} · ${esc(e.place || (e.online ? '线上' : '地点待定'))}</div>
              ${n ? `<div class="event-link-badge"><button type="button" data-company="${esc(e.company)}">该企业 ${n} 个校招岗位 →</button></div>` : ''}
            </div>
            <span class="event-school">${esc(e.school)}</span>
          </a>`;
          }).join('')}
        </div>
      </section>
    `).join('');
    // F7：点击徽章跳转到岗位列表并按企业名筛选
    el.eventsList.querySelectorAll('.event-link-badge button').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        state.q = btn.dataset.company;
        el.searchInput.value = state.q;
        el.searchClear.style.display = state.q ? 'block' : 'none';
        switchView('jobs');
      });
    });
  }

  /* ---------- 看板 ---------- */
  async function renderDashboard() {
    if (!cache.dashboard) cache.dashboard = await loadJSON('dashboard.json');
    if (!cache.changelog) {
      try { cache.changelog = await loadJSON('changelog.json'); } catch { cache.changelog = { addedCount: 0 }; }
    }
    const d = cache.dashboard;
    const c = d.cards;
    el.lastUpdated.textContent = new Date(d.generatedAt).toLocaleString('zh-CN');
    const addedN = cache.changelog.addedCount || 0;

    const pills = [
      ['26 届可投', c.grad26],
      ['27 届可投', c.grad27],
      ['央国企', c.soe],
      ['外企', c.foreign],
      ['7 天内截止', c.upcoming7],
      ['本周更新', c.updatedThisWeek],
    ];
    if (addedN) pills.push(['本次抓取新增', addedN]);
    const pillHtml = pills.map(([label, val]) => `<div class="dh-pill"><span class="dh-pill-val">${val.toLocaleString('zh-CN')}</span><span class="dh-pill-label">${esc(label)}</span></div>`).join('');

    const wc = (items) => {
      const max = items[0]?.count || 1;
      const colors = ['#2b59ff', '#6b3fd4', '#0ea5e9', '#067647', '#d97706', '#d92d20', '#0891b2', '#7c3aed'];
      return items.map((it, i) => {
        const size = 12 + (it.count / max) * 22;
        return `<span class="wc-word" style="font-size:${size.toFixed(1)}px;color:${colors[i % colors.length]}" title="${it.name}: ${it.count}">${esc(it.name)}</span>`;
      }).join('');
    };

    const countdown = d.upcoming.map((u) => {
      const urgent = u.days <= 1 ? ' urgent' : '';
      const label = u.days === 0 ? '今天' : `${u.days} 天`;
      return `<button class="cd-item" data-id="${esc(u.id)}"><span class="cd-days${urgent}">${esc(label)}</span><span class="cd-main"><strong>${esc(u.company)}</strong><small>截止 ${esc(u.deadline)}</small></span><span class="cd-arrow">→</span></button>`;
    }).join('');

    // F6 今日新发布：来自 changelog 的新增记录，点击可打开岗位详情
    const addedList = (cache.changelog.added || []).slice(0, 40).map((it) => {
      const meta = it.deadline ? deadlineMeta({ deadline: it.deadline }) : { text: '', cls: '' };
      return `<div class="rec-item" data-added="${esc(it.id)}"><span>${esc(it.company)} <span class="rec-sub">${esc((it.positions || []).slice(0, 2).join('/') || '')}</span></span>${it.deadline ? `<span class="deadline ${meta.cls}">${esc(meta.text)}</span>` : ''}</div>`;
    }).join('');

    el.dashboardPane.innerHTML = `
      <div class="dash-v2">
        <div class="dash-hero">
          <span class="dh-kicker">CAMPUS JOBS · 数据概览</span>
          <h2>岗位数据速览</h2>
          <div class="dh-numbers">
            <div class="dh-num"><strong>${c.jobsTotal.toLocaleString('zh-CN')}</strong><span>校招岗位</span></div>
            <div class="dh-num"><strong>${c.internTotal.toLocaleString('zh-CN')}</strong><span>实习岗位</span></div>
          </div>
          <div class="dh-pills">${pillHtml}</div>
        </div>
        <div class="dash-v2-grid">
          <section class="dash-block">
            <header class="dash-block-head"><h3>即将截止倒计时</h3><span class="dash-mini">点击查看岗位</span></header>
            <div class="cd-timeline">${countdown || '<p class="muted">暂无</p>'}</div>
          </section>
          <section class="dash-block">
            <header class="dash-block-head"><h3>岗位词云</h3><span class="dash-mini">按岗位数</span></header>
            <div class="wordcloud">${wc(d.positions)}</div>
          </section>
          <section class="dash-block">
            <header class="dash-block-head"><h3>城市词云</h3><span class="dash-mini">按岗位数</span></header>
            <div class="wordcloud">${wc(d.cities)}</div>
          </section>
        </div>
        ${addedList ? `<section class="dash-block dash-added"><header class="dash-block-head"><h3>本次新发布岗位（${addedN} 条）</h3><span class="dash-mini">点击查看详情 · 订阅 feeds.xml 可每日自动获取</span></header><div class="rec-list">${addedList}</div></section>` : ''}
        <p class="muted dash-v2-tip">提示：点击「即将截止」的公司可直接打开岗位详情。数据生成于 ${esc(el.lastUpdated.textContent)}。</p>
      </div>
    `;
    el.dashboardPane.querySelectorAll('.cd-item').forEach((row) => {
      row.addEventListener('click', () => {
        const found = findRowById(row.dataset.id);
        if (found) openDrawer(found.row, found.tab);
      });
    });
    el.dashboardPane.querySelectorAll('.rec-item[data-added]').forEach((it) => {
      it.addEventListener('click', () => openJobById(it.dataset.added));
    });
  }

  /* ---------- 名录 ---------- */
  async function renderSOE() {
    if (!cache.soe) cache.soe = await loadJSON('soe.json');
    el.soeTotal.textContent = cache.soe.length;
    const q = state.view === 'soe' ? state.q.trim().toLowerCase() : '';
    const list = q ? cache.soe.filter((s) => s.company.toLowerCase().includes(q)) : cache.soe;
    ui.soeFiltered = list;
    el.soeGrid.innerHTML = list.map((s) =>
      s.url
        ? `<a class="soe-card" href="${esc(s.url)}" target="_blank" rel="noopener"><span class="soe-name">${highlight(s.company)}</span><span class="soe-go">访问官网 ↗</span></a>`
        : `<div class="soe-card soe-card--nolink"><span class="soe-name">${highlight(s.company)}</span><span class="soe-go muted">暂无链接</span></div>`
    ).join('') || `<div class="empty">没有匹配「${esc(q)}」的公司</div>`;
  }

  /* ---------- 资料 ---------- */
  async function renderDocs() {
    if (!cache.docs) cache.docs = await loadJSON('docs.json');
    if (!cache.docs[state.doc]) state.doc = 'interview';
    const doc = cache.docs[state.doc];
    el.docBody.innerHTML = doc
      ? `<h2 class="doc-title">${esc(doc.title)}</h2><div class="doc-content">${doc.html}</div>`
      : '<div class="empty">文档加载失败</div>';
  }

  /* ---------- 新增功能：投递 / 对比 / 推荐 / 匹配 / 面经 / 日历 / PWA ---------- */

  /* ---- F9 专业匹配 ---- */
  function majorTokens() {
    return (profile.major || '').toLowerCase().split(/[\s,，、/／]+/).filter((t) => t.length >= 2);
  }
  function matchScore(row) {
    const tokens = majorTokens();
    if (!tokens.length) return 0;
    const hay = [row.majors || '', (row.positions || []).join(' '), row.note || '', (row.industries || []).join(' '), row.__search || row.sm || '']
      .join(' ').toLowerCase();
    let hit = 0;
    for (const t of tokens) if (hay.includes(t)) hit++;
    return Math.round((hit / tokens.length) * 100);
  }
  function matchBadge(score) {
    if (!score) return '';
    const cls = score >= 70 ? 'match-high' : score >= 40 ? 'match-mid' : 'match-low';
    return `<span class="badge ${cls}" title="与「我的专业」的匹配度">专业 ${score}%</span>`;
  }

  /* ---- 列表卡片 · 简历匹配分（轻量版 ATS，复用求职工具箱保存的简历） ----
   * 词表分三档：硬技能 1.0、职能 0.6、专业/行业 0.5。
   * 分数 = 岗位关键词的加权覆盖率；英文按整词边界、中文按包含匹配，同义词归并。
   * 岗位关键词每行只抽取一次（WeakMap 缓存）；简历变更时只重算命中情况。
   */
  const RESUME_TERMS = [
    // [展示名, 权重, 同义词...] —— 硬技能
    ['Python', 1, 'python'],
    ['Java', 1, 'java'],
    ['JavaScript', 1, 'javascript', 'js'],
    ['TypeScript', 1, 'typescript'],
    ['Go', 1, 'golang'],
    ['Rust', 1, 'rust'],
    ['C++', 1, 'c++'],
    ['C#', 1, 'c#'],
    ['PHP', 1, 'php'],
    ['Kotlin', 1, 'kotlin'],
    ['Swift', 1, 'swift'],
    ['Scala', 1, 'scala'],
    ['MATLAB', 1, 'matlab'],
    ['React', 1, 'react', 'reactjs'],
    ['Vue', 1, 'vue', 'vue2', 'vue3'],
    ['Angular', 1, 'angular'],
    ['Next.js', 1, 'next.js', 'nextjs'],
    ['Node.js', 1, 'node.js', 'nodejs'],
    ['Spring', 1, 'spring', 'spring boot', 'springboot'],
    ['Django', 1, 'django'],
    ['Flask', 1, 'flask'],
    ['MySQL', 1, 'mysql'],
    ['PostgreSQL', 1, 'postgresql', 'postgres'],
    ['MongoDB', 1, 'mongodb'],
    ['Redis', 1, 'redis'],
    ['Elasticsearch', 1, 'elasticsearch'],
    ['Oracle', 1, 'oracle'],
    ['SQL', 1, 'sql'],
    ['Linux', 1, 'linux'],
    ['Docker', 1, 'docker'],
    ['Kubernetes', 1, 'kubernetes', 'k8s'],
    ['AWS', 1, 'aws'],
    ['Hadoop', 1, 'hadoop'],
    ['Spark', 1, 'spark'],
    ['Flink', 1, 'flink'],
    ['Kafka', 1, 'kafka'],
    ['PyTorch', 1, 'pytorch'],
    ['TensorFlow', 1, 'tensorflow'],
    ['OpenCV', 1, 'opencv'],
    ['LLM / 大模型', 1, 'llm', '大模型'],
    ['机器学习', 1, '机器学习', 'machine learning'],
    ['深度学习', 1, '深度学习', 'deep learning'],
    ['自然语言处理', 1, 'nlp', '自然语言处理'],
    ['计算机视觉', 1, '计算机视觉'],
    ['前端', 1, '前端'],
    ['后端', 1, '后端'],
    ['全栈', 1, '全栈'],
    ['客户端', 1, '客户端'],
    ['Android', 1, 'android', '安卓'],
    ['iOS', 1, 'ios'],
    ['测试', 1, '测试'],
    ['运维', 1, '运维'],
    ['算法', 1, '算法'],
    ['数据分析', 1, '数据分析', 'data analysis'],
    ['数据挖掘', 1, '数据挖掘'],
    ['大数据', 1, '大数据'],
    ['人工智能', 1, '人工智能'],
    ['嵌入式', 1, '嵌入式'],
    ['网络安全', 1, '网络安全'],
    ['信息安全', 1, '信息安全'],
    ['芯片', 1, '芯片'],
    ['集成电路', 1, '集成电路'],
    ['半导体', 1, '半导体'],
    ['射频', 1, '射频'],
    ['单片机', 1, '单片机'],
    ['FPGA', 1, 'fpga'],
    ['Verilog', 1, 'verilog'],
    ['PLC', 1, 'plc'],
    ['CAD', 1, 'cad'],
    ['SolidWorks', 1, 'solidworks'],
    ['Excel', 1, 'excel'],
    ['SPSS', 1, 'spss'],
    ['SAS', 1, 'sas'],
    // 职能
    ['产品经理', 0.6, '产品经理', 'product manager'],
    ['运营', 0.6, '运营'],
    ['销售', 0.6, '销售'],
    ['市场营销', 0.6, '市场营销'],
    ['人力资源', 0.6, '人力资源'],
    ['财务', 0.6, '财务'],
    ['会计', 0.6, '会计'],
    ['审计', 0.6, '审计'],
    ['法务', 0.6, '法务', '法律', '法学'],
    ['视觉设计', 0.5, '视觉设计', '视觉'],
    ['交互设计', 0.5, '交互设计', '交互'],
    ['供应链', 0.6, '供应链'],
    ['物流', 0.6, '物流'],
    ['采购', 0.6, '采购'],
    ['咨询', 0.6, '咨询'],
    ['客户经理', 0.6, '客户经理'],
    ['翻译', 0.6, '翻译'],
    ['新闻传播', 0.5, '新闻传播', '新闻', '传播'],
    // 专业 / 行业（权重较低，避免“计算机相关专业”把分数整体拉高）
    ['计算机', 0.5, '计算机'],
    ['软件工程', 0.5, '软件工程'],
    ['电子信息', 0.5, '电子'],
    ['通信', 0.5, '通信'],
    ['电气', 0.5, '电气'],
    ['自动化', 0.5, '自动化'],
    ['机械', 0.5, '机械'],
    ['车辆', 0.5, '车辆'],
    ['材料', 0.5, '材料'],
    ['化工', 0.5, '化工'],
    ['化学', 0.5, '化学'],
    ['物理', 0.5, '物理'],
    ['数学', 0.5, '数学'],
    ['统计', 0.5, '统计'],
    ['土木', 0.5, '土木'],
    ['建筑', 0.5, '建筑'],
    ['测绘', 0.5, '测绘'],
    ['地质', 0.5, '地质'],
    ['采矿', 0.5, '采矿'],
    ['能源', 0.5, '能源'],
    ['动力', 0.5, '动力'],
    ['水利', 0.5, '水利'],
    ['交通', 0.5, '交通'],
    ['航空', 0.5, '航空'],
    ['航天', 0.5, '航天'],
    ['船舶', 0.5, '船舶'],
    ['环境', 0.5, '环境'],
    ['生物', 0.5, '生物'],
    ['医学', 0.5, '医学'],
    ['药学', 0.5, '药学'],
    ['护理', 0.5, '护理'],
    ['食品', 0.5, '食品'],
    ['金融', 0.5, '金融'],
    ['经济', 0.5, '经济'],
    ['税务', 0.5, '税务'],
    ['工商管理', 0.5, '工商管理'],
    ['英语', 0.5, '英语'],
    ['日语', 0.5, '日语'],
    ['教育', 0.5, '教育'],
    ['师范', 0.5, '师范'],
  ];
  const RESUME_VARIANTS = [];
  RESUME_TERMS.forEach((term, idx) => {
    for (const v of term.slice(2)) RESUME_VARIANTS.push([v, idx]);
  });
  const RESUME_ASCII_MAP = new Map(RESUME_VARIANTS.filter(([v]) => /^[a-z0-9+#. ]+$/.test(v)));
  const RESUME_CN_MAP = new Map(RESUME_VARIANTS.filter(([v]) => !/^[a-z0-9+#. ]+$/.test(v)));
  const altOf = (map) => [...map.keys()].sort((a, b) => b.length - a.length).map(escRe).join('|');
  const RESUME_ASCII_RE = RESUME_ASCII_MAP.size
    ? new RegExp(`(?:^|[^a-z0-9+#.])(${altOf(RESUME_ASCII_MAP)})(?![a-z0-9+#])`, 'gi')
    : null;
  const RESUME_CN_RE = RESUME_CN_MAP.size ? new RegExp(altOf(RESUME_CN_MAP), 'g') : null;

  const resumeCache = { raw: null, terms: null, scores: new Map(), jd: new WeakMap() };
  // 搜索索引补齐 __search 后，岗位关键词会变化：清空分数与行级关键词缓存
  function invalidateResumeScores() {
    resumeCache.scores.clear();
    resumeCache.jd = new WeakMap();
  }
  function extractResumeTerms(text) {
    const out = new Map();
    if (!text) return out;
    const add = (idx) => out.set(idx, (out.get(idx) || 0) + 1);
    if (RESUME_ASCII_RE) {
      RESUME_ASCII_RE.lastIndex = 0;
      let m;
      while ((m = RESUME_ASCII_RE.exec(text))) {
        const idx = RESUME_ASCII_MAP.get(m[1].toLowerCase());
        if (idx != null) add(idx);
        if (m.index === RESUME_ASCII_RE.lastIndex) RESUME_ASCII_RE.lastIndex += 1;
      }
    }
    if (RESUME_CN_RE) {
      RESUME_CN_RE.lastIndex = 0;
      let m;
      while ((m = RESUME_CN_RE.exec(text))) {
        const idx = RESUME_CN_MAP.get(m[0]);
        if (idx != null) add(idx);
        if (m.index === RESUME_CN_RE.lastIndex) RESUME_CN_RE.lastIndex += 1;
      }
    }
    return out;
  }
  function jdTextOf(row) {
    const note = String(row.note || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .slice(0, 4000);
    // __search 是完整的搜索文本（含被列表截断的专业/岗位），优先使用它让卡片与详情分数一致
    return [(row.positions || []).join(' '), row.majors || '', (row.industries || []).join(' '), row.sm || '', String(row.__search || '').slice(0, 8000), note]
      .join(' ').toLowerCase();
  }
  function jdTerms(row) {
    let cached = resumeCache.jd.get(row);
    if (!cached) {
      cached = extractResumeTerms(jdTextOf(row));
      resumeCache.jd.set(row, cached);
    }
    return cached;
  }
  function resumeKeywords() {
    let raw = '';
    try { raw = localStorage.getItem(RESUME_KEY) || ''; } catch { /* ignore */ }
    if (raw !== resumeCache.raw) {
      resumeCache.raw = raw;
      resumeCache.scores.clear();
      resumeCache.terms = raw.trim() ? extractResumeTerms(raw.toLowerCase()) : null;
    }
    return resumeCache.terms;
  }
  // JD 关键词出现频次会轻微加权（最多 1.2 倍），体现“反复强调”的要求
  function termWeight(idx, freq) {
    return RESUME_TERMS[idx][1] * (1 + Math.min(freq - 1, 2) * 0.1);
  }
  // 返回 0~100；JD 侧可识别关键词少于 2 个或权重过低时返回 null（信息不足不打分）
  function scoreFromTerms(counts, resumeSet) {
    let totalW = 0, hitW = 0, totalN = 0;
    counts.forEach((freq, idx) => {
      const w = termWeight(idx, freq);
      totalW += w;
      totalN += 1;
      if (resumeSet.has(idx)) hitW += w;
    });
    if (totalN < 2 || totalW < 1) return null;
    return Math.max(0, Math.min(100, Math.round((hitW / totalW) * 100)));
  }
  function resumeScore(row) {
    const resume = resumeKeywords();
    if (!resume || !resume.size) return null;
    if (resumeCache.scores.has(row.id)) return resumeCache.scores.get(row.id);
    const score = scoreFromTerms(jdTerms(row), resume);
    resumeCache.scores.set(row.id, score);
    return score;
  }
  // 详情抽屉用：返回分数 + 已命中 / 待补充关键词（按权重排序）
  function resumeDetail(row) {
    const resume = resumeKeywords();
    if (!resume || !resume.size) return null;
    const counts = jdTerms(row);
    const score = scoreFromTerms(counts, resume);
    if (score == null) return null;
    const matched = [], missing = [];
    counts.forEach((freq, idx) => {
      const item = { label: RESUME_TERMS[idx][0], w: termWeight(idx, freq) };
      (resume.has(idx) ? matched : missing).push(item);
    });
    const byWeight = (a, b) => b.w - a.w || a.label.localeCompare(b.label, 'zh');
    matched.sort(byWeight);
    missing.sort(byWeight);
    return { score, matched: matched.map((x) => x.label), missing: missing.map((x) => x.label), total: counts.size };
  }
  function resumeBadge(score) {
    if (score == null) return '';
    const cls = score >= resumeThreshold ? 'match-high' : score >= Math.round(resumeThreshold * 0.6) ? 'match-mid' : 'match-low';
    return `<span class="badge resume-match ${cls}" title="按岗位关键词与你保存的简历估算，当前筛选阈值 ≥${resumeThreshold}%">简历 ${score}%</span>`;
  }
  // 在求职工具里修改简历后（同源 iframe 会触发 storage 事件），刷新列表上的分数
  window.addEventListener('storage', (e) => {
    if (e.key !== RESUME_KEY) return;
    resumeKeywords();
    if (LIST_VIEWS.has(state.view)) { renderQuickFilters(); if (ui.filtersView === state.view) applyDynamicCounts(); renderResults(); }
  });

  /* ---- F1 我的投递视图 ---- */
  /* ---- 站外投递（合并自求职工具箱的「求职追踪看板」） ---- */
  const TRACKER_KEY = 'careerKit_tracker';
  const TRACKER_MIGRATED_KEY = 'campus-jobs-tracker-migrated';
  const isExtId = (id) => String(id).startsWith('ext-');
  function addExternalApp({ company, role, platform = '', salary = '', status = 'applied', date = '', note = '' }, idSeed) {
    const id = `ext-${idSeed || Date.now().toString(36) + Math.random().toString(36).slice(2, 6)}`;
    if (apps[id]) return false;
    const now = new Date().toISOString();
    apps[id] = {
      status: APP_STATUS_LABELS[status] ? status : 'applied',
      appliedAt: date || todayStr(), note, updatedAt: now,
      external: true, company: company || '', role: role || '', platform, salary,
    };
    return true;
  }
  // 一次性迁移：把 career-tools 旧看板（localStorage: careerKit_tracker）导入「我的投递」
  function migrateCareerTracker() {
    try {
      if (localStorage.getItem(TRACKER_MIGRATED_KEY)) return;
      const list = JSON.parse(localStorage.getItem(TRACKER_KEY) || '[]');
      let n = 0;
      if (Array.isArray(list)) {
        for (const it of list) {
          if (!it || !it.company) continue;
          if (addExternalApp({ company: it.company, role: it.role, platform: it.platform, salary: it.salary, status: it.status, date: it.date }, `ct${it.id}`)) n++;
        }
      }
      localStorage.setItem(TRACKER_MIGRATED_KEY, new Date().toISOString());
      if (n) { saveApps(); setTimeout(() => toast(`已把求职工具箱里的 ${n} 条投递记录合并到「我的投递」`), 800); }
    } catch { /* ignore */ }
  }
  function externalRow(id) {
    const a = apps[id];
    return {
      id, external: true, company: a.company || '未命名公司', positions: a.role ? [a.role] : [],
      ownership: a.platform || '站外投递', cities: [], degree: [], deadline: null,
      deadlineText: a.salary ? `薪资 ${a.salary}K` : '站外投递', updatedAt: a.updatedAt || '',
    };
  }
  function bindExternalForm() {
    const form = document.getElementById('extAppForm');
    if (!form || form.dataset.bound) return;
    form.dataset.bound = '1';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const company = String(fd.get('company') || '').trim();
      const role = String(fd.get('role') || '').trim();
      if (!company || !role) { toast('公司和岗位必填'); return; }
      addExternalApp({ company, role, platform: String(fd.get('platform') || ''), salary: String(fd.get('salary') || '').trim(), status: String(fd.get('status') || 'applied') });
      saveApps(); updateAppsCount(); form.reset(); toast('已添加站外投递'); renderApps();
    });
  }

  async function renderApps() {
    await Promise.all([loadTab('jobs').catch(() => {}), loadTab('internships').catch(() => {})]);
    bindExternalForm();
    const rows = Object.keys(apps).map((id) => (isExtId(id) ? externalRow(id) : findRowById(id)?.row)).filter(Boolean);
    const rank = (r) => { const d = daysUntil(r.deadline); if (d == null) return 2; return d < 0 ? 3 : d <= 7 ? 0 : 1; };
    rows.sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      const da = daysUntil(a.deadline), db = daysUntil(b.deadline);
      if (da != null && db != null) return da - db;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
    const counts = Object.fromEntries(APP_STATUSES.map((s) => [s.key, 0]));
    for (const r of rows) { const st = appStatusOf(r.id); if (counts[st] != null) counts[st]++; }
    if (el.appsStats) el.appsStats.innerHTML = APP_STATUSES.map((s) => `<span class="app-stat"><b>${counts[s.key]}</b>${s.label}</span>`).join('');
    if (!rows.length) {
      el.appsList.innerHTML = `<div class="empty"><strong>还没有投递记录</strong>先在「校招汇总 / 实习汇总」里收藏感兴趣的岗位，再来这里跟踪进度。<div style="margin-top:10px"><button class="copy-btn primary" id="goJobsBtn">去看看岗位</button></div></div>`;
      const g = document.getElementById('goJobsBtn');
      if (g) g.addEventListener('click', () => switchView('jobs'));
      return;
    }
    el.appsList.innerHTML = `<div class="app-list">${rows.map(appCardHtml).join('')}</div>`;
    bindAppCards();
  }
  function appCardHtml(row) {
    const st = appStatusOf(row.id);
    const rec = getApp(row.id);
    const meta = deadlineMeta(row);
    const positions = (row.positions || []).slice(0, 4).join(' / ') || '岗位详见公告';
    const statusPick = APP_STATUSES.map((s) => `<button type="button" data-status="${s.key}" class="${s.key === st ? 'active' : ''}">${s.label}</button>`).join('');
    const cityText = (row.cities || []).slice(0, 3).join('/') || (row.nationwide ? '全国多地' : '—');
    return `<div class="app-card" data-id="${esc(row.id)}" tabindex="0">
      <div class="app-card-top">
        <span class="company">${esc(row.company)}</span>
        <span class="badge ownership">${esc(row.ownership)}</span>
        ${st ? `<span class="badge st-${st}">${APP_STATUS_LABELS[st]}</span>` : ''}
        <span class="deadline ${meta.cls}">${esc(meta.text)}</span>
      </div>
      <div class="job-positions" style="margin:0">${esc(positions)}</div>
      <div class="app-card-meta">
        <span>城市 <b>${esc(cityText)}</b></span>
        <span>学历 <b>${esc((row.degree || []).join('/') || '—')}</b></span>
        ${rec?.appliedAt ? `<span>投递于 <b>${rec.appliedAt}</b></span>` : ''}
        ${row.external ? `<span class="badge ext">站外</span><button type="button" class="app-del" data-del="${esc(row.id)}" title="删除这条记录">删除</button>` : ''}
      </div>
      <div class="app-status-pick">${statusPick}</div>
      <div class="app-note" contenteditable="true" data-note="${esc(row.id)}" data-empty="${rec?.note ? 'false' : 'true'}">${esc(rec?.note || NOTE_PLACEHOLDER)}</div>
    </div>`;
  }
  function bindAppCards() {
    el.appsList.querySelectorAll('.app-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.app-status-pick') || e.target.closest('.app-note')) return;
        const del = e.target.closest('[data-del]');
        if (del) {
          if (window.confirm('删除这条站外投递记录？')) { delete apps[del.dataset.del]; saveApps(); updateAppsCount(); renderApps(); }
          return;
        }
        if (isExtId(card.dataset.id)) return;
        const found = findRowById(card.dataset.id);
        if (found) openDrawer(found.row, found.tab);
      });
      card.querySelectorAll('.app-status-pick button').forEach((btn) => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); setAppStatus(card.dataset.id, btn.dataset.status); renderApps(); });
      });
      const note = card.querySelector('.app-note');
      if (note) bindNoteField(note, note.dataset.note);
    });
  }

  /* ---- F1 详情抽屉内的投递进度区 ---- */
  function appStatusSectionHtml(r) {
    const st = appStatusOf(r.id);
    const rec = getApp(r.id);
    const pick = APP_STATUSES.map((s) => `<button type="button" class="app-pick ${s.key === st ? 'active' : ''}" data-status="${s.key}">${s.label}</button>`).join('');
    return `<section class="detail-section" style="background:#f8f9fb;border-radius:10px;padding:10px 12px">
      <h3 style="margin:0 0 6px">投递进度</h3>
      <div class="app-status-pick">${pick}</div>
      <div class="app-note" contenteditable="true" data-note="${esc(r.id)}" data-empty="${rec?.note ? 'false' : 'true'}" style="margin-top:6px">${esc(rec?.note || NOTE_PLACEHOLDER)}</div>
    </section>`;
  }
  function bindDrawerAppStatus(r) {
    el.drawerBody.querySelectorAll('.app-pick').forEach((btn) => {
      btn.addEventListener('click', () => {
        setAppStatus(r.id, btn.dataset.status);
        el.drawerBody.querySelectorAll('.app-pick').forEach((b) => b.classList.toggle('active', b.dataset.status === btn.dataset.status));
        updateAppsCount();
        if (state.view === 'apps') renderApps();
      });
    });
    const note = el.drawerBody.querySelector(`.app-note[data-note="${CSS.escape ? CSS.escape(r.id) : r.id}"]`);
    if (note) bindNoteField(note, r.id);
  }

  /* ---- F3 岗位对比 ---- */
  function toggleCompare(id) {
    if (ui.compare.has(id)) ui.compare.delete(id);
    else {
      if (ui.compare.size >= COMPARE_MAX) { toast(`最多对比 ${COMPARE_MAX} 个岗位`); return; }
      ui.compare.add(id);
    }
    renderCompareBar();
    document.querySelectorAll(`.compare-toggle[data-compare="${CSS.escape ? CSS.escape(id) : id}"]`).forEach((b) => b.classList.toggle('active', ui.compare.has(id)));
  }
  function renderCompareBar() {
    if (!el.compareBar) return;
    const n = ui.compare.size;
    el.compareBar.hidden = n === 0;
    if (el.compareCount) el.compareCount.textContent = n;
  }
  async function openCompareModal() {
    if (ui.compare.size < 2) { toast('至少勾选 2 个岗位'); return; }
    const found = [...ui.compare].map((id) => findRowById(id)).filter(Boolean);
    if (found.length < 2) { toast('请先加载岗位列表'); return; }
    const rows = await Promise.all(found.map(async ({ row, tab }) => {
      try { return { ...row, ...await loadDetail(tab, row.id) }; }
      catch { return row; }
    }));
    const cols = Math.min(4, rows.length);
    const cells = rows.map((r) => {
      const meta = deadlineMeta(r);
      return `<div class="compare-cell">
        <h4>${esc(r.company)}</h4>
        <div class="cc-meta">
          <span>地点：${esc((r.cities || []).join(' / ') || (r.nationwide ? '全国多地' : '—'))}</span>
          <span>学历：${esc((r.degree || []).join('/') || '—')}</span>
          <span>届次：${esc((r.gradYears || []).map((y) => y + '届').join('/') || (r.gradUnlimited ? '不限届' : '—'))}</span>
          <span>行业：${esc((r.industries || []).join('/') || '—')}</span>
          <span>截止：${esc(r.deadline || r.deadlineText || '—')} · ${esc(meta.text)}</span>
          ${r.writtenTest ? '<span>有笔试</span>' : ''}
        </div>
        <div class="cc-positions">${esc((r.positions || []).slice(0, 30).join('\n') || '岗位详见公告')}</div>
        <div class="cc-actions">
          <button class="copy-btn primary" data-open="${esc(r.id)}">查看详情</button>
          <button class="copy-btn" data-rm="${esc(r.id)}">移出对比</button>
        </div>
      </div>`;
    }).join('');
    const overlay = document.createElement('div');
    overlay.className = 'compare-overlay';
    overlay.innerHTML = `<div class="compare-modal" role="dialog" aria-modal="true">
      <div class="compare-head"><h3>岗位对比（${rows.length} 个）</h3><button class="drawer-close" id="cmpClose" aria-label="关闭">×</button></div>
      <div class="compare-body"><div class="compare-grid cols-${cols}">${cells}</div></div>
    </div>`;
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    const close = () => { overlay.remove(); document.body.style.overflow = ''; };
    overlay.querySelector('#cmpClose').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => { const f = findRowById(b.dataset.open); if (f) { close(); openDrawer(f.row, f.tab); } }));
    overlay.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { toggleCompare(b.dataset.rm); close(); }));
  }

  /* ---- F4 相似推荐 + F7 宣讲会 + F8 面试题 + F10 面经（详情抽屉扩展） ---- */
  function recSectionHtml(title, rows) {
    const items = rows.map((r) => {
      const meta = deadlineMeta(r);
      return `<div class="rec-item" data-rec="${esc(r.id)}"><span>${esc(r.company)} <span class="rec-sub">${esc((r.positions || []).slice(0, 2).join('/') || '')}</span></span><span class="deadline ${meta.cls}">${esc(meta.text)}</span></div>`;
    }).join('');
    return `<section class="detail-section"><h3>${esc(title)}</h3><div class="rec-list">${items}</div></section>`;
  }
  function appendDrawerSection(html, bindFn) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    el.drawerBody.appendChild(tpl.content);
    if (bindFn) bindFn();
  }
  async function renderDrawerExtras(r, tab) {
    await Promise.all([
      loadTab('jobs').catch(() => {}), loadTab('internships').catch(() => {}),
      loadJSON('events.json').then((d) => { cache.events = d; }).catch(() => {}),
      loadJSON('questions.json').then((d) => { cache.questions = d; }).catch(() => {}),
      loadJSON('reviews.json').then((d) => { cache.reviews = d; }).catch(() => {}),
      cache.companyQuestions ? Promise.resolve() : loadJSON('company-questions.json').then((d) => { cache.companyQuestions = d; }).catch(() => {}),
      loadLocalJSON('season-history.json').then((d) => { cache.seasonHistory = d; }).catch(() => {}),
      loadLocalJSON('season-timeline.json').then((d) => { cache.seasonTimeline = d; }).catch(() => {}),
    ]);
    // 异步返回时若用户已切换到其它岗位，则放弃追加，避免内容串抽屉
    if (!ui.current || ui.current.id !== r.id) return;
    // 历年校招时间 + 当前批次校招日程：填到「投递入口」下的预留位，不沉到抽屉最底部
    const seasonSlot = $('seasonSlot');
    if (seasonSlot) seasonSlot.innerHTML = seasonHistoryHtml(r.company) + seasonTimelineHtml(r.company);
    const all = allRows();

    // F4 同企业其他岗位
    const rk = companyKey(r.company);
    const sameCompany = all.filter((x) => x.id !== r.id && companyKey(x.company) && companyKey(x.company) === rk).slice(0, 6);
    // F4 相似岗位：同行业 + 同城市 + 同学历 + 同届次加权
    const sim = all.filter((x) => x.id !== r.id && companyKey(x.company) !== rk)
      .map((x) => {
        let score = 0;
        if ((r.industries || []).some((i) => x.industries.includes(i))) score += 2;
        if ((r.cities || []).some((c) => x.cities.includes(c)) || (r.nationwide && x.nationwide)) score += 2;
        if ((r.degree || []).some((d) => x.degree.includes(d))) score += 1;
        if ((r.gradYears || []).some((y) => x.gradYears.includes(y))) score += 1;
        return { x, score };
      })
      .filter((o) => o.score >= 3)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((o) => o.x);

    let html = '';
    if (sameCompany.length) html += recSectionHtml('同企业其他岗位', sameCompany);
    if (sim.length) html += recSectionHtml('相似岗位推荐', sim);

    // F7 近期宣讲会（同企业）
    const evs = (cache.events?.events || []).filter((e) => companyKey(e.company) && (companyKey(e.company) === rk || e.company.includes(r.company) || r.company.includes(e.company))).slice(0, 4);
    if (evs.length) {
      const items = evs.map((e) => `<div class="rec-item" data-ev="${esc(e.url || '')}"><span>${esc(e.title)} <span class="rec-sub">${esc(e.school || '')} · ${esc(e.start ? e.start.slice(5, 16).replace('T', ' ') : e.date)}</span></span><span class="rec-sub">${esc(e.place || (e.online ? '线上' : ''))}</span></div>`).join('');
      html += `<section class="detail-section"><h3>近期宣讲会<span class="section-source">${esc(cache.events?.today ? '数据更新于 ' + cache.events.today : '')}</span></h3><div class="rec-list">${items}</div></section>`;
    }

    // 该公司公开面经题：只展示问题与原文链接，不搬运答案
    const cq = findCompanyQuestions(r.company);
    if (cq) {
      const items = cq.map((x) => `<div class="q-item"><div class="qq">${esc(x.q)}</div><div class="qa q-src">来源：<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.src)}</a></div></div>`).join('');
      html += `<section class="detail-section"><h3>该公司面经题<span class="section-source">网友回忆版 · 仅供参考 · 附原文链接</span></h3>${items}</section>`;
    }
    // F8 面试准备：题库是通用综合题，按岗位方向精选并明确标注非企业真题
    const qRec = recommendQuestions(r);
    if (qRec.list.length) {
      const trackNote = qRec.track ? `${qRec.track.key}方向` : '综合方向';
      const list = qRec.list.map((q) => `<div class="q-item"><div class="qq">${esc(q.q)}</div><div class="qa">${esc(q.a || '')}</div></div>`).join('');
      html += `<section class="detail-section"><h3>面试准备 · 通用综合题<span class="section-source">通用题库 · 非该企业真题 · ${esc(trackNote)}</span></h3>${list}</section>`;
    }

    // F10 面经 / 待遇参考
    const reviews = cache.reviews?.reviews?.[r.company] || [];
    if (reviews.length) {
      const list = reviews.map((rv) => `<div class="review-item"><div class="rv-title">${esc(rv.title)}</div>${rv.snippet ? `<div class="rv-snippet">${esc(rv.snippet)}</div>` : ''}<div class="rv-source">${esc(rv.source || cache.reviews.source || '')}</div></div>`).join('');
      html += `<section class="detail-section"><h3>面经 / 待遇参考<span class="section-source">${esc(cache.reviews?.source || '')}</span></h3>${list}</section>`;
    }

    if (html) {
      appendDrawerSection(html, () => {
        el.drawerBody.querySelectorAll('.rec-item[data-rec]').forEach((it) => {
          it.addEventListener('click', () => { const f = findRowById(it.dataset.rec); if (f) openDrawer(f.row, f.tab, { history: false }); });
        });
        el.drawerBody.querySelectorAll('.rec-item[data-ev]').forEach((it) => {
          it.addEventListener('click', () => { if (it.dataset.ev) window.open(it.dataset.ev, '_blank', 'noopener'); });
        });
      });
    }
  }
  // F8：题库只有通用综合题，按岗位方向挑类别，并用公司名做稳定偏移，避免所有公司看到同样 3 道题
  const INTERVIEW_TRACKS = [
    { key: '产品', re: /产品经理|产品专员|产品运营|产品/, cats: ['🎯 个人能力类', '🔧 问题解决类', '👥 团队合作类'] },
    { key: '设计', re: /设计|视觉|交互|美术|UI|UX/i, cats: ['🎯 个人能力类', '📚 学习成长类', '💬 其他常见问题'] },
    { key: '技术', re: /开发|研发|算法|测试|运维|数据|后端|前端|客户端|嵌入式|硬件|电子|电气|机械|结构|工艺|仿真|网络安全/i, cats: ['🔧 问题解决类', '📚 学习成长类', '🎯 个人能力类'] },
    { key: '运营', re: /运营|内容|新媒体|编辑|用户增长/, cats: ['💼 工作态度类', '👥 团队合作类', '🔧 问题解决类'] },
    { key: '市场销售', re: /市场|销售|商务|客户|渠道|营销/, cats: ['🌟 价值观念类', '🎯 个人能力类', '💬 其他常见问题'] },
    { key: '财务', re: /财务|会计|审计|税务|资金|金融|风控|理财|投资|证券|基金|银行|保险/, cats: ['💼 工作态度类', '🌟 价值观念类', '🔧 问题解决类'] },
    { key: '人力行政', re: /人力资源|人力|人事|行政|法务/, cats: ['👥 团队合作类', '💼 工作态度类', '🌟 价值观念类'] },
  ];
  function hashStr(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h;
  }
  function interviewTrack(r) {
    const pos = (r.positions || []).filter(Boolean);
    if (!pos.length) return null;
    let best = null;
    let bestCount = 0;
    for (const t of INTERVIEW_TRACKS) {
      const cnt = pos.filter((p) => t.re.test(p)).length;
      if (cnt > bestCount) { bestCount = cnt; best = t; }
    }
    // 该方向岗位占比不足 35% 时视为「综合」，不给多岗位企业乱贴方向标签
    return best && bestCount / pos.length >= 0.35 ? best : null;
  }
  // 该公司公开面经题（仅题目 + 来源链接），按公司名归一化前缀匹配
  function findCompanyQuestions(company) {
    const data = cache.companyQuestions?.companies;
    if (!data) return null;
    const k = companyKey(company);
    for (const [name, list] of Object.entries(data)) {
      const qk = companyKey(name);
      if (!qk || !list?.length || !k.startsWith(qk)) continue;
      const rest = k.slice(qk.length);
      if (qk === '京东' && rest.startsWith('方')) continue; // 排除「京东方」
      return list;
    }
    return null;
  }
  function recommendQuestions(r) {
    const all = cache.questions?.questions || [];
    if (!all.length) return { list: [], track: null };
    const track = interviewTrack(r);
    const cats = track ? track.cats : ['📋 基础信息类', '🚀 职业规划类', '🎯 个人能力类'];
    const byCat = new Map();
    for (const q of all) {
      if (!byCat.has(q.category)) byCat.set(q.category, []);
      byCat.get(q.category).push(q);
    }
    const seed = hashStr(String(r.company || r.id || ''));
    const list = [];
    const seen = new Set();
    cats.forEach((cat, i) => {
      const pool = byCat.get(cat) || [];
      if (!pool.length) return;
      const q = pool[(seed + i) % pool.length];
      if (q && !seen.has(q.id)) { seen.add(q.id); list.push(q); }
    });
    return { list, track };
  }

  /* ---- F11 批量日历 ICS ---- */
  function icsVEvent(row) {
    if (!row.deadline) return null;
    const [y, m, d] = row.deadline.split('-').map(Number);
    const start = `${y}${pad2(m)}${pad2(d)}`;
    const next = new Date(y, m - 1, d + 1);
    const end = `${next.getFullYear()}${pad2(next.getMonth() + 1)}${pad2(next.getDate())}`;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    const desc = [...(row.positions || []).slice(0, 6), row.apply && row.apply.url].filter(Boolean).join('\n');
    return [
      'BEGIN:VEVENT',
      `UID:${row.id}@campus-jobs`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${icsEsc(`${row.company} 投递截止`)}`,
      `DESCRIPTION:${icsEsc(desc)}`,
      'BEGIN:VALARM', 'TRIGGER:-P3D', 'ACTION:DISPLAY', `DESCRIPTION:${icsEsc('还有 3 天截止')}`, 'END:VALARM',
      'END:VEVENT',
    ];
  }
  function icsEsc(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;'); }
  function wrapCalendar(events, prodName) {
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//campus-jobs//${prodName}//CN`, 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR'].join('\r\n');
  }
  function buildBulkIcs(rows, prodName) {
    const events = rows.map(icsVEvent).filter(Boolean);
    return events.length ? wrapCalendar(events, prodName) : '';
  }
  function buildEventsIcs(list) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    const dt = (s) => { const m = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s || ''); return m ? `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}00` : ''; };
    const evs = list.flatMap((e, i) => {
      const ds = dt(e.start), de = dt(e.end);
      const lines = ['BEGIN:VEVENT', `UID:ev${i}@campus-jobs`, `DTSTAMP:${stamp}`];
      if (ds) lines.push(`DTSTART:${ds}`);
      if (de) lines.push(`DTEND:${de}`);
      lines.push(`SUMMARY:${icsEsc(e.title || '宣讲会')}`);
      lines.push(`DESCRIPTION:${icsEsc([e.company, e.place, e.school].filter(Boolean).join(' · '))}`);
      if (e.url) lines.push(`URL:${icsEsc(e.url)}`);
      lines.push('END:VEVENT');
      return lines;
    });
    return evs.length ? wrapCalendar(evs, 'EVENTS') : '';
  }
  function exportFavoriteIcs() {
    const rows = [...favorites].map((id) => findRowById(id)?.row).filter(Boolean);
    const ics = buildBulkIcs(rows, 'FAVORITES');
    if (!ics) { toast('暂无可导出的截止日期'); return; }
    downloadFile(`校招投递截止_${todayStr()}.ics`, ics, 'text/calendar;charset=utf-8');
    toast('已导出收藏岗位日历');
  }
  function exportEventsIcsFile() {
    if (!cache.events) { toast('宣讲会数据未加载'); return; }
    const ics = buildEventsIcs(cache.events.events || []);
    if (!ics) { toast('暂无可导出的宣讲会'); return; }
    downloadFile(`宣讲会日历_${todayStr()}.ics`, ics, 'text/calendar;charset=utf-8');
    toast('已导出宣讲会日历');
  }

  /* ---- F2 截止提醒 ---- */
  async function ensureNotificationPermission() {
    if (!('Notification' in window)) return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    try { const res = await Notification.requestPermission(); return res === 'granted'; } catch { return false; }
  }
  async function checkDeadlineReminders() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    await Promise.all([loadTab('jobs').catch(() => {}), loadTab('internships').catch(() => {})]);
    const today = todayStr();
    const done = new Set(JSON.parse(sessionStorage.getItem(`notified-${today}`) || '[]'));
    const due = allRows().filter((r) => favorites.has(r.id) && !r.expired && (() => { const d = daysUntil(r.deadline); return d != null && d >= 0 && d <= 3; })());
    for (const r of due) {
      if (done.has(r.id)) continue;
      done.add(r.id);
      try { new Notification(`${r.company} 即将截止`, { body: `${daysUntil(r.deadline)} 天后截止（${r.deadline}），点击查看`, tag: r.id }); } catch { /* ignore */ }
    }
    sessionStorage.setItem(`notified-${today}`, JSON.stringify([...done]));
  }

  /* ---- F12 PWA ---- */
  async function prefetchFavoriteDetails() {
    try {
      await Promise.all([loadTab('jobs').catch(() => {}), loadTab('internships').catch(() => {})]);
      const shards = new Set();
      for (const id of favorites) shards.add(shardOf(id));
      for (const shard of shards) {
        try { await loadJSON(`jobs-detail-${shard}.json`); } catch { /* ignore */ }
        try { await loadJSON(`internships-detail-${shard}.json`); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  function setupInstallPrompt() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      ui.deferredPrompt = e;
      if (el.installBanner && !sessionStorage.getItem('install-dismissed')) el.installBanner.hidden = false;
    });
    el.installBtn?.addEventListener('click', async () => {
      const p = ui.deferredPrompt;
      if (!p) return;
      p.prompt();
      await p.userChoice;
      ui.deferredPrompt = null;
      if (el.installBanner) el.installBanner.hidden = true;
    });
    el.installDismiss?.addEventListener('click', () => {
      sessionStorage.setItem('install-dismissed', '1');
      if (el.installBanner) el.installBanner.hidden = true;
    });
    window.addEventListener('appinstalled', () => { if (el.installBanner) el.installBanner.hidden = true; });
  }

  // 一键到底 / 回到顶部：右下角上下箭头，Alt + ↓ / Alt + ↑ 也可触发
  // 详情抽屉 / 对比弹层是内部滚动，需以当前活动滚动容器为准
  function setupScrollJump() {
    const btn = document.getElementById('scrollJump');
    const btnTop = document.getElementById('scrollTop');
    if (!btn || !btnTop) return;
    const scroller = () => {
      if (el.drawer.classList.contains('open')) return el.drawerBody;
      return document.querySelector('.compare-body');
    };
    const measure = () => {
      const s = scroller();
      if (s) return { remain: s.scrollHeight - s.clientHeight - s.scrollTop, at: s.scrollTop, top: s.scrollHeight };
      return { remain: document.documentElement.scrollHeight - window.innerHeight - window.scrollY, at: window.scrollY, top: document.documentElement.scrollHeight };
    };
    let raf = 0;
    const update = () => {
      const m = measure();
      btn.classList.toggle('show', m.remain > 160);
      btnTop.classList.toggle('show', m.at > 160);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; update(); });
    };
    const jump = (toTop) => {
      const s = scroller();
      if (s) s.scrollTo({ top: toTop ? 0 : s.scrollHeight, behavior: 'smooth' });
      else window.scrollTo({ top: toTop ? 0 : document.documentElement.scrollHeight, behavior: 'smooth' });
    };
    btn.addEventListener('click', () => jump(false));
    btnTop.addEventListener('click', () => jump(true));
    document.addEventListener('scroll', schedule, { passive: true, capture: true });
    window.addEventListener('resize', schedule);
    document.addEventListener('keydown', (e) => {
      if (!e.altKey) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); jump(false); }
      if (e.key === 'ArrowUp') { e.preventDefault(); jump(true); }
    });
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    update();
  }

  /* ---------- 事件 ---------- */
  let searchTimer = null;

  async function onPopState() {
    parseUrlState();
    el.searchInput.value = state.q;
    el.searchClear.style.display = state.q ? 'block' : 'none';
    el.sortSelect.value = state.sort;
    applyView();
    try {
      if (LIST_VIEWS.has(state.view)) {
        await loadTab(state.view);
        renderFilters();
        renderResults();
      } else if (state.view === 'dashboard') await renderDashboard();
      else if (state.view === 'soe') await renderSOE();
      else if (state.view === 'events') await renderEvents();
      else if (state.view === 'docs') renderDocs();
      else if (state.view === 'apps') await renderApps();
    } catch (err) {
      el.cardList.innerHTML = `<div class="empty"><strong>数据加载失败</strong>${esc(err.message)}</div>`;
    }
    const jobId = new URLSearchParams(location.search).get('job');
    if (jobId) await openJobById(jobId, { history: false });
    else if (el.drawer.classList.contains('open')) closeDrawer();
    writeState();
    if (pendingToolSheet) { openToolSheet(pendingToolSheet); pendingToolSheet = null; }
    window.scrollTo({ top: 0 });
  }

  function bindEvents() {
    window.addEventListener('popstate', onPopState);
    for (const tab of el.tabs) tab.addEventListener('click', (e) => {
      if (tab.dataset.external !== undefined) return; // 外链型导航（如 /daily/）：交还浏览器默认跳转
      if (tab.dataset.view === 'tools') { e.preventDefault(); openToolSheet(state.tool || 'career'); return; }
      if (state.view !== tab.dataset.view) switchView(tab.dataset.view);
    });
    // 导航已可用：关闭 index.html 里的跳转兜底，改由弹层接管
    window.__cjToolsReady = true;
    for (const t of el.subTabs) t.addEventListener('click', () => { state.doc = t.dataset.doc; applyView(); writeState(); renderDocs(); });

    el.searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.q = el.searchInput.value;
        el.searchClear.style.display = state.q ? 'block' : 'none';
        writeState();
        if (LIST_VIEWS.has(state.view)) {
          if (ui.filtersView === state.view) applyDynamicCounts();
          renderResults();
        } else if (state.view === 'soe') renderSOE();
      }, 120);
    });
    el.searchClear.addEventListener('click', () => {
      el.searchInput.value = ''; state.q = ''; el.searchClear.style.display = 'none';
      writeState();
      if (LIST_VIEWS.has(state.view)) {
        if (ui.filtersView === state.view) applyDynamicCounts();
        renderResults();
      } else if (state.view === 'soe') renderSOE();
      el.searchInput.focus();
    });

    el.resetFilters.addEventListener('click', () => {
      state.years.clear(); state.cities.clear(); state.batches.clear(); state.industries.clear();
      state.ownership.clear(); state.degrees.clear(); state.status.clear(); state.q = ''; state.sort = 'updated';
      el.searchInput.value = ''; el.searchClear.style.display = 'none'; el.sortSelect.value = 'updated';
      el.cityMoreList.classList.remove('open'); onFilterChange();
    });
    el.sortSelect.addEventListener('change', () => { state.sort = el.sortSelect.value; writeState(); renderResults(); });

    el.cardList.addEventListener('click', (e) => {
      const cmpBtn = e.target.closest('.compare-toggle');
      if (cmpBtn) { e.stopPropagation(); toggleCompare(cmpBtn.dataset.compare); return; }
      const favBtn = e.target.closest('.fav-btn');
      if (favBtn) { e.stopPropagation(); toggleFavorite(favBtn.dataset.fav); return; }
      const card = e.target.closest('.job-card');
      if (!card) return;
      const row = ui.filtered.find((r) => r.id === card.dataset.id);
      if (row) openDrawer(row, state.view);
    });
    el.cardList.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('.fav-btn') || e.target.closest('.compare-toggle')) return;
      const card = e.target.closest('.job-card');
      if (!card) return;
      e.preventDefault();
      const row = ui.filtered.find((r) => r.id === card.dataset.id);
      if (row) openDrawer(row, state.view);
    });
    el.drawerFav.addEventListener('click', () => { if (ui.current) toggleFavorite(ui.current.id); });

    el.drawerClose.addEventListener('click', closeDrawer);
    el.drawerMask.addEventListener('click', () => {
      if (el.sidebar.classList.contains('open')) { el.sidebar.classList.remove('open'); el.drawerMask.classList.remove('open'); document.body.style.overflow = ''; return; }
      closeDrawer();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { if (el.drawer.classList.contains('open')) closeDrawer(); else if (el.sidebar.classList.contains('open')) closeSidebar(); }
    });

    el.filterToggle.addEventListener('click', () => { el.sidebar.classList.add('open'); el.drawerMask.classList.add('open'); document.body.style.overflow = 'hidden'; });
    el.sidebarDone.addEventListener('click', closeSidebar);

    ui.observer = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) renderPage(); }, { rootMargin: '600px 0px' });
    ui.observer.observe(el.sentinel);

    // F5 复制当前筛选链接
    el.shareBtn?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(location.href); toast('筛选链接已复制'); }
      catch { toast('复制失败，请手动复制地址栏'); }
    });
    // F3 岗位对比栏
    el.compareOpen?.addEventListener('click', openCompareModal);
    el.compareClear?.addEventListener('click', () => {
      ui.compare.clear();
      renderCompareBar();
      document.querySelectorAll('.compare-toggle').forEach((b) => b.classList.remove('active'));
    });
    // F1 / F11 我的投递工具
    el.exportFavIcs?.addEventListener('click', exportFavoriteIcs);
    el.exportEventsIcs?.addEventListener('click', exportEventsIcsFile);
    el.clearApps?.addEventListener('click', () => { if (window.confirm('确定清空全部投递记录？此操作不可恢复。')) clearApps(); });
    // F9 我的专业
    el.majorInput?.addEventListener('input', () => {
      profile.major = el.majorInput.value; saveProfile();
      if (LIST_VIEWS.has(state.view)) renderResults();
    });
    el.majorOnly?.addEventListener('change', () => {
      profile.majorOnly = el.majorOnly.checked; saveProfile();
      if (LIST_VIEWS.has(state.view)) renderResults();
    });
  }

  function closeSidebar() { el.sidebar.classList.remove('open'); el.drawerMask.classList.remove('open'); document.body.style.overflow = ''; }

  /* ---------- 初始化 ---------- */
  async function loadChangelog() {
    try {
      const log = await loadJSON('changelog.json');
      const added = (log.added || []).length;
      const removed = (log.removed || []).length;
      if (log.generatedAt) el.lastUpdated.textContent = new Date(log.generatedAt).toLocaleString('zh-CN');
      el.changelogNote.textContent = added || removed ? ` · 本次更新 +${added}${removed ? ` / -${removed}` : ''}` : '';
    } catch { el.changelogNote.textContent = ''; }
  }

  async function init() {
    loadFavorites();
    loadApps();
    migrateCareerTracker();
    loadProfile();
    updateAppsCount();
    // F1：刷新/关页前把正在编辑的备注落盘，避免未失焦就丢失
    window.addEventListener('beforeunload', flushActiveNote);
    if (el.majorInput) el.majorInput.value = profile.major;
    if (el.majorOnly) el.majorOnly.checked = profile.majorOnly;
    readState();
    el.searchInput.value = state.q;
    el.searchClear.style.display = state.q ? 'block' : 'none';
    el.sortSelect.value = state.sort;
    // 先绑定导航和视图：即使数据接口失败，求职工具等入口仍然可用
    bindEvents();
    applyView();
    if (pendingToolSheet) { openToolSheet(pendingToolSheet); pendingToolSheet = null; }

    let facetsOk = true;
    try { await loadFacets(); }
    catch (err) {
      facetsOk = false;
      el.listPane.innerHTML = `<div class="empty"><strong>数据加载失败</strong>${esc(err.message)}<br>请检查网络后刷新重试。</div>`;
    }

    loadJSON('events.json')
      .then((d) => { cache.events = d; el.countEvents.textContent = (d.events || []).length || ''; })
      .catch(() => { /* 宣讲会为增量模块，失败不影响主列表 */ });

    const hotReady = loadExternalHot().catch(() => {});

    if (facetsOk) {
      if (LIST_VIEWS.has(state.view)) await renderListView();
      else if (state.view === 'dashboard') await renderDashboard();
      else if (state.view === 'soe') await renderSOE();
      else if (state.view === 'events') await renderEvents();
    } else if (state.view === 'docs') {
      renderDocs();
    } else if (state.view === 'apps') {
      await renderApps();
    }

    hotReady.then(() => {
      cache.hot.jobs = null;
      cache.hot.internships = null;
      if (facetsOk && LIST_VIEWS.has(state.view)) {
        renderQuickFilters();
        if (state.status.has('hot')) renderResults();
      }
    });

    const jobId = new URLSearchParams(location.search).get('job');
    if (jobId && facetsOk) await openJobById(jobId, { history: false });

    writeState();
    loadChangelog();

    // F12 离线可用：预取已收藏岗位的详情分片，断网时也能查看收藏详情
    prefetchFavoriteDetails();
    // F2 截止提醒：对临近截止的收藏岗位弹出浏览器通知
    checkDeadlineReminders();
    // F12 PWA：监听安装提示
    setupInstallPrompt();
    // 全站一键到底
    setupScrollJump();

    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      const hadController = !!navigator.serviceWorker.controller;
      // updateViaCache: none 让 sw.js 每次都绕过 HTTP 缓存校验，避免旧缓存长期驻留
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => { /* 离线缓存非关键路径 */ });
      if (hadController) {
        let reloaded = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (reloaded) return;
          reloaded = true;
          if (!sessionStorage.getItem('sw-reloaded')) {
            sessionStorage.setItem('sw-reloaded', '1');
            location.reload();
          }
        });
      }
    }
  }

  init();
})();
