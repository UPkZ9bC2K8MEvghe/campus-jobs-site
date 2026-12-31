// 静态信源层：岗位详情页（/jobs/<id>、/internships/<id>）+ 每日更新页（/daily/、/daily/<日期>/）
// 产物：dist/jobs/*.html、dist/internships/*.html、dist/daily/**，并往 dist/sitemap.xml、
// dist/llms-full.txt 追加条目（这两个文件由 build-company-pages.mjs 先生成，本脚本必须排在它之后）。
// 只给「在招」岗位建页——已截止岗位回落到站内查询页，否则页面数量会撞 Cloudflare Pages 20,000 文件上限。
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { decodeRows } from './lib/rows-codec.mjs';
import { siteUrl } from './lib/site-config.mjs';
import { esc, pageShell } from './lib/page-shell.mjs';
import { beijingDate, pageFileName, selectJobPages, diffSnapshotRows } from './lib/source-pages.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DATA = path.join(ROOT, 'data');
const ARCHIVE = path.join(DATA, 'archive');
const SITE = siteUrl() || 'https://campus-jobs.pages.dev';
const TODAY = beijingDate();
const SHARDS = 128;
const MAX_TOTAL_FILES = 19500; // Cloudflare Pages Free 单站点 20,000 文件上限，留 500 余量
const DAILY_RESERVE = 1400; // 给 /daily/（快照保留 90 天）和 build-source-hubs.mjs 的 ~1260 个聚合页预留

const OUT_JOBS = path.join(DIST, 'jobs');
const OUT_INTERNSHIPS = path.join(DIST, 'internships');
const OUT_DAILY = path.join(DIST, 'daily');

const enc = encodeURIComponent;
const normDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
};
const beijingTime = (iso) => {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  return new Date(t.getTime() + 8 * 3600 * 1000).toISOString().slice(11, 16);
};

async function loadDetails(tab) {
  const all = {};
  for (let i = 0; i < SHARDS; i += 1) {
    try { Object.assign(all, JSON.parse(await readFile(path.join(DATA, `${tab}-detail-${i}.json`), 'utf8'))); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return all;
}

function mergeDetail(row, d, type) {
  const declared = row.positionCount ?? row.positions.length;
  // U+FFFD 是源站编码损坏的乱码岗位名（如「���工」），展示前剔除，避免把乱码写进静态页被收录
  const positions = (d?.positions?.length >= declared ? d.positions : row.positions).filter((p) => p && !String(p).includes('\uFFFD'));
  return {
    ...row,
    type,
    positions,
    majors: row.majors || d?.majors || '',
    note: d?.note || row.note || '',
    sourceUrl: row.sourceUrl || d?.announce?.url || '',
    applyUrl: row.apply?.url || d?.apply?.url || '',
  };
}

async function loadRows(tab) {
  const payload = JSON.parse(await readFile(path.join(DATA, `${tab}.json`), 'utf8'));
  const details = await loadDetails(tab);
  return decodeRows(payload).map((row) => mergeDetail(row, details[row.id], tab));
}

async function countFiles(dir) {
  let n = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    n += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return n;
}

const posBrief = (row) => {
  const list = (row.positions || []).filter(Boolean);
  if (!list.length) return '岗位详见公告';
  return list.length > 2 ? `${list.slice(0, 2).join('、')} 等 ${list.length} 个` : list.join('、');
};
const yearsPure = (row) => (row.gradYears || []).map(String).filter(Boolean);
const gradLabel = (row) => {
  const ys = yearsPure(row);
  if (ys.length) return `${ys.join('、')}届${row.gradUnlimited ? '（不限届别）' : ''}`;
  return row.gradUnlimited ? '不限届别' : '';
};
const cityLabel = (row) => {
  const cs = (row.cities || []).filter(Boolean);
  if (cs.length) return `${cs.slice(0, 6).join('、')}${cs.length > 6 ? ' 等' : ''}${row.nationwide ? '（含全国多地）' : ''}`;
  return row.nationwide ? '全国多地' : '未注明';
};

// —— 1. 读当前全量岗位（在招/已截止都读，供链接回退到站内查询页） ——
const [jobs, internships] = await Promise.all([loadRows('jobs'), loadRows('internships')]);
const allRows = [...jobs, ...internships];
const currentIds = new Set(allRows.map((r) => r.id));

// —— 2. 读每日快照（data/archive/YYYY-MM-DD.json.gz），按日期升序做逐日对比 ——
async function loadDailyRecords() {
  const names = (await readdir(ARCHIVE)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(n)).sort();
  const records = [];
  let prev = null;
  for (const name of names) {
    const snap = JSON.parse(gunzipSync(await readFile(path.join(ARCHIVE, name))).toString('utf8'));
    const tag = (rows, type) => (rows || []).map((r) => ({ ...r, type }));
    const rows = [...tag(snap.files?.jobs, 'jobs'), ...tag(snap.files?.internships, 'internships')];
    const date = String(snap.date || name.slice(0, 10));
    const diff = prev ? diffSnapshotRows(prev.rows, rows) : { added: [], removed: [] };
    records.push({
      date,
      generatedAt: snap.generatedAt || '',
      jobsTotal: (snap.files?.jobs || []).length,
      internsTotal: (snap.files?.internships || []).length,
      hasPrev: !!prev,
      added: diff.added,
      removed: diff.removed,
      due: rows.filter((r) => r.deadline === date),
      updated: rows.filter((r) => normDate(r.updatedAt) === date),
    });
    prev = { rows };
  }
  return records;
}
const dailyRecords = await loadDailyRecords();
const dailyDates = new Set(dailyRecords.map((r) => r.date));

// —— 3. 清理旧产物、算文件名额、选在招岗位 ——
for (const d of [OUT_JOBS, OUT_INTERNSHIPS, OUT_DAILY]) await rm(d, { recursive: true, force: true });
const otherFiles = await countFiles(DIST);
const budget = Math.max(0, MAX_TOTAL_FILES - otherFiles - DAILY_RESERVE);
const { selected, openCount } = selectJobPages(allRows, { today: TODAY, budget });
const staticIds = new Set(selected.map((r) => r.id));

// 每日页列表里的链接：有静态页 → 岗位页；没有但站内数据还在 → 站内查询页；都没有 → 纯文本
const jobHref = (row) => {
  if (staticIds.has(row.id)) return `${SITE}/${row.type}/${row.id}`;
  if (currentIds.has(row.id)) return `${SITE}/?job=${enc(row.id)}`;
  return '';
};

// —— 4. 岗位详情页 ——
await mkdir(OUT_JOBS, { recursive: true });
await mkdir(OUT_INTERNSHIPS, { recursive: true });

const jobPages = [];
for (const row of selected) {
  const isIntern = row.type === 'internships';
  const kind = isIntern ? '实习' : '校招';
  const url = `${SITE}/${row.type}/${row.id}`;
  const company = String(row.company).trim();
  const companyUrl = `${SITE}/companies/${enc(pageFileName(company))}`;
  const posList = row.positions;
  const posMain = posList[0] || '招聘岗位';
  const more = posList.length > 1 ? ` 等 ${posList.length} 个岗位` : '';
  const grad = gradLabel(row);
  const batch = (row.batches || []).filter(Boolean).join('、');
  const city = cityLabel(row);
  const degree = (row.degree || []).filter(Boolean);
  const deadline = row.deadline || row.deadlineText || '未标注';
  const lastmod = normDate(row.updatedAt) || TODAY;
  const title = `${company} ${posMain}${more} · ${kind}岗位${grad ? `（${grad}）` : ''}`;
  const desc = `${company}${grad ? ` ${grad}` : ''}${kind}招聘：${posList.slice(0, 5).join('、')}${posList.length > 5 ? ` 等 ${posList.length} 个岗位` : ''}。工作地点：${city}${degree.length ? `；学历要求：${degree.join('/')}` : ''}；投递截止：${deadline}${row.sourceName ? `；信息整理自${row.sourceName}` : ''}。`;

  const externals = [];
  if (row.sourceUrl) externals.push([row.sourceUrl, '官方公告原文']);
  if (row.applyUrl && row.applyUrl !== row.sourceUrl) externals.push([row.applyUrl, '官方投递入口']);

  const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/companies/">全部企业</a> › <a href="${esc(companyUrl)}">${esc(company)}</a> › 岗位详情</nav>
<h1>${esc(company)} ${esc(posMain)}${esc(more)}</h1>
<p class="meta">${esc([`${kind}岗位`, grad, batch, city].filter(Boolean).join(' · '))} · 更新于 ${esc(lastmod)}</p>
<section class="card"><h2>岗位信息</h2><dl>
<dt>企业</dt><dd><a href="${esc(companyUrl)}">${esc(company)}</a></dd>
<dt>企业性质</dt><dd>${esc(row.ownership || '—')}</dd>
<dt>所属行业</dt><dd>${esc((row.industries || []).join('、') || '—')}</dd>
<dt>招聘岗位</dt><dd>${posList.length > 1 ? `<ul>${posList.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : esc(posList[0] || '—')}</dd>
<dt>工作地点</dt><dd>${esc((row.cities || []).filter(Boolean).join('、') || (row.nationwide ? '全国多地' : '—'))}</dd>
<dt>面向届别</dt><dd>${esc(grad || '未标注')}</dd>
<dt>招聘批次</dt><dd>${esc(batch || '—')}</dd>
<dt>学历要求</dt><dd>${esc(degree.join('、') || '—')}</dd>
<dt>专业要求</dt><dd>${esc(row.majors || '—')}</dd>
<dt>投递截止</dt><dd>${esc(deadline)}</dd>
<dt>更新时间</dt><dd>${esc(lastmod)}</dd>
${row.sourceName || row.sourceUrl ? `<dt>信息来源</dt><dd>${row.sourceUrl ? `<a href="${esc(row.sourceUrl)}" rel="nofollow noopener" target="_blank">${esc(row.sourceName || '官方公告')}</a>` : esc(row.sourceName)}</dd>` : ''}
</dl></section>
<p>${externals.map(([href, text]) => `<a class="btn" href="${esc(href)}" rel="nofollow noopener" target="_blank">${esc(text)}</a>`).join('')}${externals.length ? '' : `<a class="btn" href="${SITE}/?job=${enc(row.id)}">在站内打开本岗位</a>`}<a class="btn ghost" href="${esc(companyUrl)}">${esc(company)} 全部在招岗位</a>${dailyDates.has(lastmod) ? `<a class="btn ghost" href="${SITE}/daily/${lastmod}/">${lastmod} 每日更新</a>` : ''}</p>
${row.note ? `<section class="card"><h2>公告摘要</h2><p class="note-body">${esc(row.note)}</p></section>` : ''}
<section class="card"><h2>更多</h2><p class="rel"><a href="${esc(companyUrl)}">${esc(company)} 全部在招岗位</a><a href="${SITE}/daily/">校招每日更新</a><a href="${SITE}/companies/">全部企业</a></p></section>`;

  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '校招信息查询', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: '全部企业', item: `${SITE}/companies/` },
          { '@type': 'ListItem', position: 3, name: company, item: companyUrl },
          { '@type': 'ListItem', position: 4, name: `${posMain}${more}`, item: url },
        ],
      },
      {
        '@type': 'Organization',
        name: company,
        ...(row.sourceUrl ? { sameAs: [row.sourceUrl] } : {}),
        description: `${company} ${kind}招聘信息：${posBrief(row)}，工作地点：${city}。`,
      },
      {
        '@type': 'WebPage',
        '@id': url,
        url,
        name: title,
        inLanguage: 'zh-CN',
        dateModified: `${lastmod}T00:00:00+08:00`,
        isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` },
      },
      ...(posList.length > 1 ? [{
        '@type': 'ItemList',
        name: `${company} ${kind}岗位列表`,
        numberOfItems: posList.length,
        itemListElement: posList.slice(0, 50).map((p, i) => ({ '@type': 'ListItem', position: i + 1, name: p })),
      }] : []),
    ],
  };

  await writeFile(path.join(isIntern ? OUT_INTERNSHIPS : OUT_JOBS, `${row.id}.html`), pageShell({ title, desc, body, ld, canonical: url, site: SITE, today: TODAY }), 'utf8');
  // updatedAt 早于 2024 年的记录是历史导入数据，把 2021/2023 的旧日期写进 sitemap lastmod 会被当成低质信号，干脆不写
  jobPages.push({ url, lastmod: lastmod < '2024-01-01' ? '' : lastmod });
}

// —— 5. 每日更新页 + 索引 ——
const rowTable = (list, withLink) => `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>类型</th><th>企业</th><th>岗位</th><th>地点</th><th>面向届别</th><th>投递截止</th></tr></thead><tbody>${list.map((r) => {
  const href = withLink ? jobHref(r) : '';
  const company = esc(String(r.company || '').trim());
  return `<tr><td>${r.type === 'internships' ? '实习' : '校招'}</td><td>${href ? `<a href="${esc(href)}">${company}</a>` : company}</td><td>${esc(posBrief(r))}</td><td>${esc((r.cities || []).slice(0, 3).join('、') || (r.nationwide ? '全国多地' : '—'))}</td><td>${esc(yearsPure(r).length ? `${yearsPure(r).join('、')}届` : (r.gradUnlimited ? '不限' : '—'))}</td><td>${esc(r.deadline || '未标注')}</td></tr>`;
}).join('')}</tbody></table></div>`;

const countType = (list, type) => list.filter((r) => r.type === type).length;

for (let i = 0; i < dailyRecords.length; i += 1) {
  const rec = dailyRecords[i];
  const prevRec = i > 0 ? dailyRecords[i - 1] : null;
  const nextRec = i < dailyRecords.length - 1 ? dailyRecords[i + 1] : null;
  const url = `${SITE}/daily/${rec.date}/`;
  const total = rec.jobsTotal + rec.internsTotal;
  const time = beijingTime(rec.generatedAt);
  const title = `${rec.date} 校招与实习每日更新 · 在招 ${total} 个岗位${rec.hasPrev ? `（新增 ${rec.added.length} / 下线 ${rec.removed.length}）` : ''}`;
  const desc = `${rec.date} 快照：在招校招岗位 ${rec.jobsTotal} 个、实习岗位 ${rec.internsTotal} 个${rec.hasPrev ? `；较前一日新增 ${rec.added.length} 个、下线 ${rec.removed.length} 个` : ''}；当日截止 ${rec.due.length} 个。数据来自企业官方招聘公告汇总。`;
  const sections = [
    rec.added.length ? `<section class="card"><h2>新增岗位（${rec.added.length}）</h2>${rowTable(rec.added, true)}</section>` : '',
    rec.due.length ? `<section class="card"><h2>当日截止岗位（${rec.due.length}）</h2><p class="meta">投递截止日期为 ${rec.date} 的岗位，当天过后不再接受投递。</p>${rowTable(rec.due, true)}</section>` : '',
    rec.updated.length ? `<section class="card"><h2>当日更新（${rec.updated.length}）</h2><p class="meta">更新时间戳为 ${rec.date} 的岗位记录。</p>${rowTable(rec.updated, true)}</section>` : '',
    rec.removed.length ? `<section class="card"><h2>下线岗位（${rec.removed.length}）</h2><p class="meta">前一日快照中仍在、当日快照已消失的岗位记录（公告下线 / 已截止 / 被合并）。</p>${rowTable(rec.removed, false)}</section>` : '',
  ];
  const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/daily/">每日更新</a> › ${rec.date}</nav>
<h1>${rec.date} 校招与实习每日更新</h1>
<p class="meta">快照于 ${rec.date}${time ? ` ${time}` : ''}（北京时间）· 在招校招 ${rec.jobsTotal} 个 · 实习 ${rec.internsTotal} 个</p>
<section class="card"><h2>当日概览</h2><dl>
<dt>在招校招</dt><dd>${rec.jobsTotal} 个</dd>
<dt>在招实习</dt><dd>${rec.internsTotal} 个</dd>
<dt>较前一日</dt><dd>${rec.hasPrev ? `新增 ${rec.added.length} 个（校招 ${countType(rec.added, 'jobs')} · 实习 ${countType(rec.added, 'internships')}）· 下线 ${rec.removed.length} 个（校招 ${countType(rec.removed, 'jobs')} · 实习 ${countType(rec.removed, 'internships')}）` : '归档首日，无前一日快照可对比'}</dd>
<dt>当日截止</dt><dd>${rec.due.length} 个岗位的投递截止日期为当日</dd>
<dt>当日更新</dt><dd>${rec.updated.length} 条岗位记录于当日更新</dd>
</dl></section>
${sections.join('\n')}
<nav class="pager">
${prevRec ? `<a href="${SITE}/daily/${prevRec.date}/">‹ ${prevRec.date}</a>` : '<span></span>'}
<a href="${SITE}/daily/">全部日期</a>
${nextRec ? `<a href="${SITE}/daily/${nextRec.date}/">${nextRec.date} ›</a>` : '<span></span>'}
</nav>`;

  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '校招信息查询', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: '每日更新', item: `${SITE}/daily/` },
          { '@type': 'ListItem', position: 3, name: `${rec.date} 每日更新`, item: url },
        ],
      },
      {
        '@type': 'WebPage',
        '@id': url,
        url,
        name: `${rec.date} 校招与实习每日更新`,
        inLanguage: 'zh-CN',
        dateModified: `${rec.date}T00:00:00+08:00`,
        isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` },
      },
      ...(rec.added.length ? [{
        '@type': 'ItemList',
        name: `${rec.date} 新增岗位`,
        numberOfItems: rec.added.length,
        itemListElement: rec.added.slice(0, 100).map((r, j) => ({ '@type': 'ListItem', position: j + 1, name: `${String(r.company || '').trim()} ${posBrief(r)}` })),
      }] : []),
    ],
  };

  const dir = path.join(OUT_DAILY, rec.date);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.html'), pageShell({ title, desc, body, ld, canonical: url, site: SITE, today: TODAY }), 'utf8');
}

const latest = dailyRecords[dailyRecords.length - 1];
const dailyIndexBody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 每日更新</nav>
<h1>校招每日更新（每日新增 / 下线 / 截止岗位）</h1>
<p class="meta">数据来自企业官方招聘公告汇总的每日构建快照：共 ${dailyRecords.length} 天，最新 ${latest ? latest.date : '—'}，在招岗位 ${latest ? latest.jobsTotal + latest.internsTotal : 0} 个（校招 ${latest ? latest.jobsTotal : 0} · 实习 ${latest ? latest.internsTotal : 0}）。</p>
${latest ? `<p><a class="btn" href="${SITE}/daily/${latest.date}/">查看最新一日（${latest.date}）</a></p>` : ''}
<section class="card"><h2>每日快照</h2>
<div class="tbl-wrap"><table class="tbl"><thead><tr><th>日期</th><th>在招校招</th><th>在招实习</th><th>新增</th><th>下线</th><th>当日截止</th><th>当日更新</th></tr></thead><tbody>
${dailyRecords.slice().reverse().map((r) => `<tr><td><a href="${SITE}/daily/${r.date}/">${r.date}</a></td><td>${r.jobsTotal}</td><td>${r.internsTotal}</td><td>${r.hasPrev ? r.added.length : '—'}</td><td>${r.hasPrev ? r.removed.length : '—'}</td><td>${r.due.length}</td><td>${r.updated.length}</td></tr>`).join('\n')}
</tbody></table></div></section>
<section class="card"><h2>说明</h2><ul>
<li>每日快照在每天构建站点时生成，记录当日全量在招岗位，并与前一日快照对比得出新增与下线。</li>
<li>「当日截止」是投递截止日期为快照当天的岗位；「当日更新」是更新时间戳为当天的岗位记录。</li>
<li>每家企业、每个岗位的最新详情请回到对应岗位页或站内查询查看。</li>
</ul></section>`;

await mkdir(OUT_DAILY, { recursive: true });
await writeFile(path.join(OUT_DAILY, 'index.html'), pageShell({
  title: '校招每日更新 · 每日新增 / 下线 / 截止岗位快照',
  desc: `校招与实习岗位每日更新记录：共 ${dailyRecords.length} 天快照，最新 ${latest ? latest.date : '—'}，每日新增、下线、当日截止与当日更新岗位清单。`,
  body: dailyIndexBody,
  canonical: `${SITE}/daily/`,
  site: SITE,
  today: TODAY,
  ld: {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'CollectionPage',
        name: '校招每日更新',
        url: `${SITE}/daily/`,
        inLanguage: 'zh-CN',
        isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '校招信息查询', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: '每日更新', item: `${SITE}/daily/` },
        ],
      },
    ],
  },
}), 'utf8');

// —— 6. 追加 sitemap / llms-full（文件由 build-company-pages.mjs 生成，排在其后执行） ——
const extraUrls = [
  { loc: `${SITE}/daily/`, lastmod: TODAY },
  ...dailyRecords.map((r) => ({ loc: `${SITE}/daily/${r.date}/`, lastmod: r.date })),
  ...jobPages.map((p) => ({ loc: p.url, lastmod: p.lastmod })),
];
const addXml = extraUrls.map((u) => `  <url><loc>${u.loc.replace(/&/g, '&amp;')}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n');
const sitemapFile = path.join(DIST, 'sitemap.xml');
try {
  const sitemap = await readFile(sitemapFile, 'utf8');
  if (sitemap.includes('</urlset>')) {
    await writeFile(sitemapFile, sitemap.replace(/<\/urlset>\s*$/, `${addXml}\n</urlset>`), 'utf8');
  } else {
    console.warn('⚠ sitemap.xml 缺少 </urlset>，未追加新地址');
  }
} catch {
  console.warn('⚠ dist/sitemap.xml 不存在，跳过追加（请确认 build-company-pages.mjs 已先执行）');
}

const nJobsPage = jobPages.filter((p) => p.url.includes('/jobs/')).length;
const nIntPage = jobPages.length - nJobsPage;
const llmsFullFile = path.join(DIST, 'llms-full.txt');
try {
  const base = await readFile(llmsFullFile, 'utf8');
  const head = base.split('\n## 每日更新（校招信源）')[0].trimEnd();
  const section = `

## 每日更新（校招信源）

- 每日更新索引：${SITE}/daily/ —— 每个构建快照日的对比（新增 / 下线 / 当日截止 / 当日更新），共 ${dailyRecords.length} 天
- 最新一日：${SITE}/daily/${latest.date}/ —— 在招 ${latest.jobsTotal + latest.internsTotal} 个（校招 ${latest.jobsTotal} / 实习 ${latest.internsTotal}）；较前一日新增 ${latest.added.length}、下线 ${latest.removed.length}；当日截止 ${latest.due.length}
- 每日页地址规则：${SITE}/daily/YYYY-MM-DD/
- 岗位详情页地址规则：${SITE}/jobs/<岗位id>（校招，共 ${nJobsPage} 个）、${SITE}/internships/<岗位id>（实习，共 ${nIntPage} 个）；每页含岗位列表、工作地点、面向届别、招聘批次、学历、专业要求、投递截止、信息来源与官方投递入口
`;
  await writeFile(llmsFullFile, `${head}${section}`, 'utf8');
} catch {
  console.warn('⚠ dist/llms-full.txt 不存在，跳过追加（请确认 build-company-pages.mjs 已先执行）');
}

const totalFiles = otherFiles + nJobsPage + nIntPage + dailyRecords.length + 1;
console.log(`岗位页生成完成：校招 ${nJobsPage} + 实习 ${nIntPage}（在招 ${openCount}，名额 ${budget}）→ dist/jobs/ dist/internships/`);
console.log(`每日页生成完成：${dailyRecords.length} 天 + 索引 → dist/daily/`);
console.log(`sitemap 追加 ${extraUrls.length} 个地址；dist 共 ${totalFiles} 个文件（自设上限 ${MAX_TOTAL_FILES}）`);
