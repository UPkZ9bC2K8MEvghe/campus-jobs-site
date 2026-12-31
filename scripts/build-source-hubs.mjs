// 信源聚合层（build-source-hubs.mjs）：截止日历 / 城市页 / 行业页 / 面试题库 / 面经 / 公司真题 / 宣讲会
// 必须排在 build-source-pages.mjs 之后：依赖其生成的岗位页判断内链目标是否存在，
// 并向 dist/sitemap.xml、dist/llms-full.txt 追加本层地址（按段落标题幂等替换）。
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeRows } from './lib/rows-codec.mjs';
import { siteUrl } from './lib/site-config.mjs';
import { esc, pageShell } from './lib/page-shell.mjs';
import { beijingDate, pageFileName, selectJobPages, addDays, sanitizeHtml, stripTags } from './lib/source-pages.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DATA = path.join(ROOT, 'data');
const SITE = siteUrl() || 'https://campus-jobs.pages.dev';
const TODAY = beijingDate();
const enc = encodeURIComponent;
const TABLE_CAP = 150; // 聚合页表格最多列出的岗位数，避免单页过大；完整列表跳站内筛选

const hubUrls = [];
const addUrl = (loc, lastmod = TODAY) => { hubUrls.push({ loc, lastmod }); };

const readJson = async (name, fallback = null) => {
  try { return JSON.parse(await readFile(path.join(DATA, name), 'utf8')); } catch { return fallback; }
};

// —— 在招岗位（与岗位页同一套口径：未截止、企业名非脏数据、id 合法），按更新时间倒序 ——
const jobs = decodeRows(await readJson('jobs.json', [])).map((r) => ({ ...r, type: 'jobs' }));
const internships = decodeRows(await readJson('internships.json', [])).map((r) => ({ ...r, type: 'internships' }));
const openRows = selectJobPages([...jobs, ...internships], { today: TODAY, budget: Number.MAX_SAFE_INTEGER }).selected;

// —— 内链目标是否真实存在 ——
const staticSet = new Set();
for (const type of ['jobs', 'internships']) {
  try { for (const f of await readdir(path.join(DIST, type))) if (f.endsWith('.html')) staticSet.add(`${type}/${f.slice(0, -5)}`); }
  catch { /* 岗位页尚未生成时全部回落站内查询页 */ }
}
const jobHref = (r) => (staticSet.has(`${r.type}/${r.id}`) ? `${SITE}/${r.type}/${r.id}` : `${SITE}/?job=${enc(r.id)}`);
const companyFiles = new Set(await readdir(path.join(DIST, 'companies')).catch(() => []));
const companyHref = (name) => (companyFiles.has(`${pageFileName(name)}.html`) ? `${SITE}/companies/${enc(pageFileName(name))}` : '');

const companyName = (r) => String(r.company || '').trim();
const positionsOf = (r) => (r.positions || []).filter((p) => p && !String(p).includes('\uFFFD'));
const posBrief = (r) => {
  const list = positionsOf(r);
  if (!list.length) return '岗位详见公告';
  return list.length > 2 ? `${list.slice(0, 2).join('、')} 等 ${list.length} 个` : list.join('、');
};
const yearsOf = (r) => (r.gradYears || []).map(String).filter(Boolean);
const gradShort = (r) => (yearsOf(r).length ? `${yearsOf(r).join('、')}届` : (r.gradUnlimited ? '不限' : '—'));
const cityBrief = (r) => (r.cities || []).filter(Boolean).slice(0, 3).join('、') || (r.nationwide ? '全国多地' : '—');

const jobTable = (list) => `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>企业</th><th>岗位</th><th>地点</th><th>面向届别</th><th>投递截止</th></tr></thead><tbody>${list.map((r) => `<tr><td><a href="${esc(jobHref(r))}">${esc(companyName(r))}</a></td><td>${esc(posBrief(r))}</td><td>${esc(cityBrief(r))}</td><td>${esc(gradShort(r))}</td><td>${esc(r.deadline || '未标注')}</td></tr>`).join('')}</tbody></table></div>`;

const summarize = (rows) => {
  const companies = new Set(rows.map(companyName)).size;
  const yc = new Map();
  const cc = new Map();
  for (const r of rows) {
    for (const y of yearsOf(r)) yc.set(y, (yc.get(y) || 0) + 1);
    for (const c of (r.cities || [])) if (c) cc.set(c, (cc.get(c) || 0) + 1);
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    companies,
    yearsText: top(yc, 4).map(([y, n]) => `${y}届 ${n}`).join(' · '),
    citiesText: top(cc, 6).map(([c, n]) => `${c} ${n}`).join(' · '),
  };
};

const breadcrumb = (items) => ({ '@type': 'BreadcrumbList', itemListElement: items.map(([name, item], i) => ({ '@type': 'ListItem', position: i + 1, name, item })) });
const webPage = (url, name, date) => ({ '@type': 'WebPage', '@id': url, url, name, inLanguage: 'zh-CN', dateModified: `${date}T00:00:00+08:00`, isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } });
const itemList = (name, names) => ({ '@type': 'ItemList', name, numberOfItems: names.length, itemListElement: names.slice(0, 100).map((n, i) => ({ '@type': 'ListItem', position: i + 1, name: n })) });
const writePage = async (rel, html) => {
  const file = path.join(DIST, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, html, 'utf8');
};

// 清掉上次构建的聚合页目录，单独重跑本脚本时不留旧页面
for (const d of ['deadline', 'city', 'industry', 'questions', 'reviews', 'interview', 'events']) {
  await rm(path.join(DIST, d), { recursive: true, force: true });
}

// ============ 1. 截止日历 /deadline/ ============
{
  const withDl = openRows.filter((r) => r.deadline).sort((a, b) => a.deadline.localeCompare(b.deadline) || companyName(a).localeCompare(companyName(b), 'zh-CN'));
  const buckets = [
    ['今天截止', `投递截止日期为今天（${TODAY}）的岗位，过期后不再接受投递。`, withDl.filter((r) => r.deadline === TODAY)],
    ['3 天内截止', `${addDays(TODAY, 1)} ~ ${addDays(TODAY, 3)}`, withDl.filter((r) => r.deadline > TODAY && r.deadline <= addDays(TODAY, 3))],
    ['4 ~ 7 天内截止', `${addDays(TODAY, 4)} ~ ${addDays(TODAY, 7)}`, withDl.filter((r) => r.deadline > addDays(TODAY, 3) && r.deadline <= addDays(TODAY, 7))],
    ['8 ~ 30 天内截止', `${addDays(TODAY, 8)} ~ ${addDays(TODAY, 30)}`, withDl.filter((r) => r.deadline > addDays(TODAY, 7) && r.deadline <= addDays(TODAY, 30))],
  ];
  const later = withDl.filter((r) => r.deadline > addDays(TODAY, 30));
  const todayN = buckets[0][2].length;
  const weekN = buckets.slice(0, 3).reduce((n, b) => n + b[2].length, 0);
  const url = `${SITE}/deadline/`;
  const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 截止日历</nav>
<h1>校招截止日历（${TODAY}）</h1>
<p class="meta">按投递截止日期汇总的在招岗位 · 数据更新于 ${TODAY}</p>
<section class="card"><h2>概览</h2><dl>
<dt>今天截止</dt><dd>${todayN} 个</dd>
<dt>3 天内</dt><dd>${buckets[1][2].length} 个（累计 ${todayN + buckets[1][2].length}）</dd>
<dt>7 天内</dt><dd>${weekN} 个</dd>
<dt>30 天内</dt><dd>${buckets.reduce((n, b) => n + b[2].length, 0)} 个</dd>
<dt>30 天以后</dt><dd>${later.length} 个（不逐条列出，可在站内按截止时间排序查看）</dd>
</dl><p class="meta">未标注截止日期的岗位（长期有效）不在此页统计内。</p></section>
${buckets.map(([title, note, rows]) => `<section class="card"><h2>${esc(title)}（${rows.length}）</h2><p class="meta">${esc(note)}</p>${rows.length ? jobTable(rows.slice(0, 200)) : '<p>当前没有符合条件的岗位。</p>'}</section>`).join('\n')}
<p class="rel"><a href="${SITE}/daily/">校招每日更新</a><a href="${SITE}/city/">按城市浏览</a><a href="${SITE}/industry/">按行业浏览</a></p>`;
  await writePage('deadline/index.html', pageShell({
    title: `校招截止日历（${TODAY}）：今天截止 ${todayN} 个岗位，7 天内 ${weekN} 个`,
    desc: `${TODAY} 校招与实习岗位投递截止日历：今天截止 ${todayN} 个、3 天内 ${buckets[1][2].length} 个、7 天内 ${weekN} 个、30 天内 ${buckets.reduce((n, b) => n + b[2].length, 0)} 个；按截止日期列出企业、岗位、地点与届别。`,
    body, canonical: url, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['截止日历', url]]), webPage(url, `校招截止日历（${TODAY}）`, TODAY), itemList(`${TODAY} 起近期截止岗位`, buckets.flatMap((b) => b[2]).slice(0, 100).map((r) => `${companyName(r)} ${posBrief(r)}（${r.deadline} 截止）`))] },
  }));
  addUrl(url);
  console.log(`截止日历：今天 ${todayN} · 3 天内 ${buckets[1][2].length} · 7 天内 ${weekN} · 30 天内 ${buckets.reduce((n, b) => n + b[2].length, 0)}`);
}

// ============ 2. 城市页 /city/ (+ /city/<城市>/<届别>/) ============
{
  const cityMap = new Map();
  for (const r of openRows) for (const c of (r.cities || [])) {
    if (!c || /[:：]/.test(c)) continue; // 「境内:西安」这类带冒号的异常写法不建页（与「西安」重复）
    if (!cityMap.has(c)) cityMap.set(c, []);
    cityMap.get(c).push(r);
  }
  const cities = [...cityMap.entries()].map(([name, rows]) => ({ name, slug: pageFileName(name), rows, count: rows.length }))
    .filter((c) => c.count >= 30).sort((a, b) => b.count - a.count);
  const wrote = new Set();
  for (const c of cities) {
    const h = companyHref(c.name);
    const yearLinks = [];
    if (cities.indexOf(c) < 15) {
      const yc = new Map();
      for (const r of c.rows) for (const y of yearsOf(r)) yc.set(y, (yc.get(y) || 0) + 1);
      for (const [y, n] of [...yc.entries()].sort((a, b) => Number(b[0]) - Number(a[0]))) {
        if (n < 80) continue;
        const yrows = c.rows.filter((r) => yearsOf(r).includes(String(y)));
        const yurl = `${SITE}/city/${enc(c.slug)}/${y}/`;
        const ybody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/city/">按城市浏览</a> › <a href="${SITE}/city/${enc(c.slug)}/">${esc(c.name)}</a> › ${y}届</nav>
<h1>${esc(c.name)} ${y}届 校园招聘与实习岗位</h1>
<p class="meta">面向 ${y} 届的在招岗位 ${n} 个 · 更新于 ${TODAY}</p>
<section class="card"><h2>概览</h2><dl><dt>在招岗位</dt><dd>${n} 个</dd><dt>覆盖企业</dt><dd>${summarize(yrows).companies} 家</dd><dt>届别分布</dt><dd>${esc(summarize(yrows).yearsText || '—')}</dd></dl></section>
<section class="card"><h2>岗位列表（按更新时间，最多列 ${TABLE_CAP} 条）</h2>${jobTable(yrows.slice(0, TABLE_CAP))}</section>
<p><a class="btn" href="${SITE}/?c=${enc(c.name)}&y=${y}">在站内筛选 ${esc(c.name)} ${y}届 全部岗位</a><a class="btn ghost" href="${SITE}/city/${enc(c.slug)}/">${esc(c.name)} 全部届别</a></p>`;
        await writePage(`city/${c.slug}/${y}/index.html`, pageShell({
          title: `${c.name} ${y}届 校园招聘与实习岗位（在招 ${n} 个）`,
          desc: `${c.name} 面向 ${y} 届的校招与实习岗位 ${n} 个，覆盖 ${summarize(yrows).companies} 家企业；按更新时间列出企业、岗位、地点与投递截止。`,
          body: ybody, canonical: yurl, site: SITE, today: TODAY,
          ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['按城市浏览', `${SITE}/city/`], [c.name, `${SITE}/city/${enc(c.slug)}/`], [`${y}届`, yurl]]), webPage(yurl, `${c.name} ${y}届 校园招聘与实习岗位`, TODAY), itemList(`${c.name} ${y}届 在招岗位`, yrows.slice(0, 100).map((r) => `${companyName(r)} ${posBrief(r)}`))] },
        }));
        addUrl(yurl);
        wrote.add(yurl);
        yearLinks.push([y, yurl, n]);
      }
    }
    const s = summarize(c.rows);
    const url = `${SITE}/city/${enc(c.slug)}/`;
    const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/city/">按城市浏览</a> › ${esc(c.name)}</nav>
<h1>${esc(c.name)} 校园招聘与实习岗位</h1>
<p class="meta">在招 ${c.count} 个岗位 · ${s.companies} 家企业 · 更新于 ${TODAY}</p>
<section class="card"><h2>概览</h2><dl>
<dt>在招岗位</dt><dd>${c.count} 个</dd>
<dt>覆盖企业</dt><dd>${s.companies} 家</dd>
<dt>届别分布</dt><dd>${esc(s.yearsText || '—')}</dd>
<dt>投递截止</dt><dd>7 天内截止 ${c.rows.filter((r) => r.deadline && r.deadline >= TODAY && r.deadline <= addDays(TODAY, 7)).length} 个</dd>
</dl>${yearLinks.length ? `<p class="rel" style="margin-top:10px">按届别查看：${yearLinks.map(([y, u, n]) => `<a href="${u}">${y}届（${n}）</a>`).join('')}</p>` : ''}</section>
<section class="card"><h2>岗位列表（按更新时间，最多列 ${TABLE_CAP} 条）</h2><p class="meta">共 ${c.count} 个在招岗位，此处列出最近更新的 ${Math.min(c.count, TABLE_CAP)} 个。</p>${jobTable(c.rows.slice(0, TABLE_CAP))}</section>
<p><a class="btn" href="${SITE}/?c=${enc(c.name)}">在站内筛选 ${esc(c.name)} 全部岗位</a>${h ? `<a class="btn ghost" href="${h}">${esc(c.name)} 企业页</a>` : ''}<a class="btn ghost" href="${SITE}/deadline/">截止日历</a></p>
<p class="rel"><a href="${SITE}/city/">全部城市</a><a href="${SITE}/industry/">按行业浏览</a><a href="${SITE}/daily/">每日更新</a></p>`;
    await writePage(`city/${c.slug}/index.html`, pageShell({
      title: `${c.name} 校园招聘与实习岗位汇总（在招 ${c.count} 个）`,
      desc: `${c.name} 在招校招与实习岗位 ${c.count} 个，覆盖 ${s.companies} 家企业，面向 ${s.yearsText || '各届'}；按更新时间列出企业、岗位、地点与投递截止。`,
      body, canonical: url, site: SITE, today: TODAY,
      ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['按城市浏览', `${SITE}/city/`], [c.name, url]]), webPage(url, `${c.name} 校园招聘与实习岗位`, TODAY), itemList(`${c.name} 在招岗位`, c.rows.slice(0, 100).map((r) => `${companyName(r)} ${posBrief(r)}`))] },
    }));
    addUrl(url);
  }
  // 城市索引
  const idxUrl = `${SITE}/city/`;
  const idxBody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 按城市浏览</nav>
<h1>按城市浏览校招岗位（${cities.length} 个城市）</h1>
<p class="meta">仅列出在招岗位数 ≥ 30 的城市，数据更新于 ${TODAY}；其他城市请用站内城市筛选。</p>
<section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>城市</th><th>在招岗位</th><th>覆盖企业</th></tr></thead><tbody>
${cities.map((c) => `<tr><td><a href="${SITE}/city/${enc(c.slug)}/">${esc(c.name)}</a></td><td>${c.count}</td><td>${summarize(c.rows).companies}</td></tr>`).join('\n')}
</tbody></table></div></section>
<p class="rel"><a href="${SITE}/industry/">按行业浏览</a><a href="${SITE}/deadline/">截止日历</a><a href="${SITE}/daily/">每日更新</a></p>`;
  await writePage('city/index.html', pageShell({
    title: `按城市浏览校招与实习岗位（${cities.length} 个城市）`,
    desc: `按城市汇总在招校招与实习岗位：${cities.slice(0, 8).map((c) => `${c.name} ${c.count}`).join('、')} 等 ${cities.length} 个城市。`,
    body: idxBody, canonical: idxUrl, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['按城市浏览', idxUrl]]), { '@type': 'CollectionPage', name: '按城市浏览校招岗位', url: idxUrl, inLanguage: 'zh-CN', isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } }] },
  }));
  addUrl(idxUrl);
  console.log(`城市页：${cities.length} 个城市 + ${wrote.size} 个城市×届别 + 索引`);
}

// ============ 3. 行业页 /industry/ ============
{
  const indMap = new Map();
  for (const r of openRows) for (const i of (r.industries || [])) {
    if (!i || i === '其他') continue;
    if (!indMap.has(i)) indMap.set(i, []);
    indMap.get(i).push(r);
  }
  const inds = [...indMap.entries()].map(([name, rows]) => ({ name, slug: pageFileName(name), rows, count: rows.length })).sort((a, b) => b.count - a.count);
  const linked = inds.filter((x) => x.count >= 50);
  for (const ind of linked) {
    const s = summarize(ind.rows);
    const url = `${SITE}/industry/${enc(ind.slug)}/`;
    const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/industry/">按行业浏览</a> › ${esc(ind.name)}</nav>
<h1>${esc(ind.name)} 校园招聘与实习岗位</h1>
<p class="meta">在招 ${ind.count} 个岗位 · ${s.companies} 家企业 · 更新于 ${TODAY}</p>
<section class="card"><h2>概览</h2><dl>
<dt>在招岗位</dt><dd>${ind.count} 个</dd>
<dt>覆盖企业</dt><dd>${s.companies} 家</dd>
<dt>届别分布</dt><dd>${esc(s.yearsText || '—')}</dd>
<dt>热门城市</dt><dd>${esc(s.citiesText || '—')}</dd>
</dl></section>
<section class="card"><h2>岗位列表（按更新时间，最多列 ${TABLE_CAP} 条）</h2><p class="meta">共 ${ind.count} 个在招岗位，此处列出最近更新的 ${Math.min(ind.count, TABLE_CAP)} 个。</p>${jobTable(ind.rows.slice(0, TABLE_CAP))}</section>
<p><a class="btn" href="${SITE}/?i=${enc(ind.name)}">在站内筛选 ${esc(ind.name)} 全部岗位</a><a class="btn ghost" href="${SITE}/industry/">全部行业</a></p>`;
    await writePage(`industry/${ind.slug}/index.html`, pageShell({
      title: `${ind.name} 校园招聘与实习岗位汇总（在招 ${ind.count} 个）`,
      desc: `${ind.name} 行业在招校招与实习岗位 ${ind.count} 个，覆盖 ${s.companies} 家企业，热门城市：${s.citiesText || '—'}。`,
      body, canonical: url, site: SITE, today: TODAY,
      ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['按行业浏览', `${SITE}/industry/`], [ind.name, url]]), webPage(url, `${ind.name} 校园招聘与实习岗位`, TODAY), itemList(`${ind.name} 在招岗位`, ind.rows.slice(0, 100).map((r) => `${companyName(r)} ${posBrief(r)}`))] },
    }));
    addUrl(url);
  }
  const idxUrl = `${SITE}/industry/`;
  const idxBody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 按行业浏览</nav>
<h1>按行业浏览校招岗位（${inds.length} 个行业）</h1>
<p class="meta">数据更新于 ${TODAY}；岗位数 ≥ 50 的行业有独立汇总页，其余行业请用站内行业筛选。</p>
<section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>行业</th><th>在招岗位</th><th>覆盖企业</th></tr></thead><tbody>
${inds.map((ind) => {
  const linkedPage = linked.some((x) => x.name === ind.name);
  return `<tr><td>${linkedPage ? `<a href="${SITE}/industry/${enc(ind.slug)}/">${esc(ind.name)}</a>` : `<a href="${SITE}/?i=${enc(ind.name)}">${esc(ind.name)}</a>`}</td><td>${ind.count}</td><td>${summarize(ind.rows).companies}</td></tr>`;
}).join('\n')}
</tbody></table></div></section>
<p class="rel"><a href="${SITE}/city/">按城市浏览</a><a href="${SITE}/deadline/">截止日历</a><a href="${SITE}/daily/">每日更新</a></p>`;
  await writePage('industry/index.html', pageShell({
    title: `按行业浏览校招与实习岗位（${inds.length} 个行业）`,
    desc: `按行业汇总在招校招与实习岗位：${inds.slice(0, 8).map((x) => `${x.name} ${x.count}`).join('、')} 等 ${inds.length} 个行业。`,
    body: idxBody, canonical: idxUrl, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['按行业浏览', idxUrl]]), { '@type': 'CollectionPage', name: '按行业浏览校招岗位', url: idxUrl, inLanguage: 'zh-CN', isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } }] },
  }));
  addUrl(idxUrl);
  console.log(`行业页：${linked.length} 个行业页 + 索引（共 ${inds.length} 个行业）`);
}

// ============ 4. 面试题库 /questions/（docs.json 的 interview 富文本拆成一题一页） ============
{
  const docs = await readJson('docs.json', {});
  const html = docs?.interview?.html || '';
  const matches = [...html.matchAll(/<(h1|h2)>([\s\S]*?)<\/\1>/g)];
  const categories = [];
  let category = '';
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (m[1] === 'h1') { category = stripTags(m[2]); continue; }
    const q = stripTags(m[2]);
    if (!/^\d+\./.test(q)) continue; // 跳过非题目型小标题（如「面试准备建议」下的条目）
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    const answer = sanitizeHtml(html.slice(start, end).trim());
    categories.push({ category, q, answer });
  }
  const total = categories.length;
  const idxUrl = `${SITE}/questions/`;
  const groups = new Map();
  categories.forEach((it, i) => {
    const id = `q${i + 1}`;
    it.id = id;
    if (!groups.has(it.category)) groups.set(it.category, []);
    groups.get(it.category).push(it);
  });
  let n = 0;
  for (const [cat, items] of groups) {
    for (const it of items) {
      const idx = n;
      const prev = idx > 0 ? `q${idx}` : '';
      const next = idx < total - 1 ? `q${idx + 2}` : '';
      const url = `${SITE}/questions/${it.id}/`;
      const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/questions/">面试题库</a> › ${esc(cat)}</nav>
<h1>${esc(it.q)}</h1>
<p class="meta">面试题库 · ${esc(cat)} · 第 ${idx + 1} / ${total} 题</p>
<section class="card"><h2>参考答案</h2><div class="answer">${it.answer}</div></section>
<nav class="pager">
${prev ? `<a href="${SITE}/questions/${prev}/">‹ 上一题</a>` : '<span></span>'}
<a href="${SITE}/questions/">全部题目</a>
${next ? `<a href="${SITE}/questions/${next}/">下一题 ›</a>` : '<span></span>'}
</nav>
<p class="rel"><a href="${SITE}/reviews/">面经分享</a><a href="${SITE}/interview/">公司面经真题</a><a href="${SITE}/?view=tools&ct=iv">按公司/岗位生成面试题</a></p>`;
      await writePage(`questions/${it.id}/index.html`, pageShell({
        title: `${it.q.replace(/^\d+\.\s*/, '')} · 校招面试题库`,
        desc: `校招面试题「${it.q.replace(/^\d+\.\s*/, '')}」的考查意图、回答思路与参考答案（${cat}）。`,
        body, canonical: url, site: SITE, today: TODAY,
        ld: { '@context': 'https://schema.org', '@graph': [
          breadcrumb([['校招信息查询', `${SITE}/`], ['面试题库', idxUrl], [it.q, url]]),
          { '@type': 'QAPage', '@id': url, url, name: it.q, inLanguage: 'zh-CN', mainEntity: { '@type': 'Question', name: it.q, acceptedAnswer: { '@type': 'Answer', text: stripTags(it.answer).slice(0, 3000) } }, isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } },
        ] },
      }));
      addUrl(url);
      n += 1;
    }
  }
  const idxBody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 面试题库</nav>
<h1>校招面试题库（${total} 题）</h1>
<p class="meta">覆盖 ${groups.size} 个类别的高频面试题：考查意图、回答思路要点与参考答案 · 更新于 ${TODAY}</p>
${[...groups.entries()].map(([cat, items]) => `<section class="card"><h2>${esc(cat)}（${items.length}）</h2><ul>${items.map((it) => `<li><a href="${SITE}/questions/${it.id}/">${esc(it.q.replace(/^\d+\.\s*/, ''))}</a></li>`).join('')}</ul></section>`).join('\n')}
<p class="rel"><a href="${SITE}/reviews/">面经分享汇总</a><a href="${SITE}/interview/">公司面经真题</a><a href="${SITE}/?view=tools&ct=iv">按公司/岗位生成面试题</a></p>`;
  await writePage('questions/index.html', pageShell({
    title: `校招面试题库（${total} 题）· 高频面试题与参考答案`,
    desc: `校招与实习高频面试题 ${total} 道，覆盖 ${groups.size} 个类别，每题给出考查意图、回答思路与参考答案。`,
    body: idxBody, canonical: idxUrl, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['面试题库', idxUrl]]), { '@type': 'CollectionPage', name: '校招面试题库', url: idxUrl, inLanguage: 'zh-CN', isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } }] },
  }));
  addUrl(idxUrl);
  console.log(`面试题库：${total} 题 + 索引`);
}

// ============ 5. 面经分享 /reviews/（docs.json 的 experience 富文本汇总为一页） ============
{
  const docs = await readJson('docs.json', {});
  const html = docs?.experience?.html || '';
  const matches = [...html.matchAll(/<h2>([\s\S]*?)<\/h2>/g)];
  const blocks = matches.map((m, i) => {
    const title = stripTags(m[1]);
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    return { title, html: sanitizeHtml(html.slice(start, end).trim()) };
  }).filter((b) => b.title);
  const url = `${SITE}/reviews/`;
  const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 面经分享</nav>
<h1>校招面经分享汇总（${blocks.length} 篇）</h1>
<p class="meta">整理自公开面经分享的面试流程与问题回忆，仅供参考 · 更新于 ${TODAY}</p>
${blocks.map((b) => `<section class="card"><h2 class="qa">${esc(b.title)}</h2><div class="answer">${b.html}</div></section>`).join('\n')}
<p class="rel"><a href="${SITE}/questions/">面试题库</a><a href="${SITE}/interview/">公司面经真题</a><a href="${SITE}/?view=docs&doc=experience">在原页面浏览</a></p>`;
  await writePage('reviews/index.html', pageShell({
    title: `校招面经分享汇总（${blocks.length} 篇）· 面试流程与问题回忆`,
    desc: `校招面经分享 ${blocks.length} 篇，覆盖互联网、金融、快消、游戏等行业的企业面试流程与问题回忆。`,
    body, canonical: url, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['面经分享', url]]), webPage(url, '校招面经分享汇总', TODAY), itemList('面经分享列表', blocks.map((b) => b.title))] },
  }));
  addUrl(url);
  console.log(`面经分享：${blocks.length} 篇 → /reviews/`);
}

// ============ 6. 公司面经真题 /interview/（company-questions.json：1018 家公司 8902 道回忆题） ============
{
  const cq = await readJson('company-questions.json', {});
  const map = cq?.companies || {};
  const openCount = new Map();
  for (const r of openRows) { const n = companyName(r); openCount.set(n, (openCount.get(n) || 0) + 1); }
  const all = Object.entries(map).map(([name, list]) => ({
    name,
    slug: pageFileName(name),
    list: (list || []).filter((x) => x && x.q),
    open: openCount.get(name) || 0,
  })).filter((x) => x.list.length);
  all.sort((a, b) => (b.open - a.open) || (b.list.length - a.list.length) || a.name.localeCompare(b.name, 'zh-CN'));
  // 全部公司都建独立页：在招岗位数区分度太低（多为 1~2 条），按数量截断等于按拼音随意取舍
  const picked = all;
  for (const c of picked) {
    const url = `${SITE}/interview/${enc(c.slug)}/`;
    const h = companyHref(c.name);
    const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › <a href="${SITE}/interview/">公司面经真题</a> › ${esc(c.name)}</nav>
<h1>${esc(c.name)} 面试题与面经真题（${c.list.length} 道）</h1>
<p class="meta">${c.open ? `在招岗位 ${c.open} 个 · ` : ''}题目摘录自公开面经（网友回忆版，附原文链接）· 更新于 ${TODAY}</p>
<section class="card"><h2>面试问题（${c.list.length} 道）</h2><ol>${c.list.map((x) => `<li style="margin:6px 0">${esc(x.q)}${x.url ? ` <span class="meta">（<a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.src || '面经原文')}</a>）</span>` : (x.src ? ` <span class="meta">（${esc(x.src)}）</span>` : '')}</li>`).join('')}</ol></section>
<p>${h ? `<a class="btn" href="${esc(h)}">${esc(c.name)} 在招岗位</a>` : ''}<a class="btn ghost" href="${SITE}/?view=tools&ct=iv&company=${enc(c.name)}">按岗位生成 ${esc(c.name)} 面试题</a><a class="btn ghost" href="${SITE}/interview/">全部公司</a></p>
<p class="rel"><a href="${SITE}/questions/">面试题库</a><a href="${SITE}/reviews/">面经分享</a><a href="${SITE}/daily/">每日更新</a></p>`;
    await writePage(`interview/${c.slug}/index.html`, pageShell({
      title: `${c.name} 面试题与面经真题（${c.list.length} 道）`,
      desc: `${c.name} 校招面试题 ${c.list.length} 道（网友回忆版，附原文链接）${c.open ? `，另有 ${c.open} 个在招岗位` : ''}。`,
      body, canonical: url, site: SITE, today: TODAY,
      ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['公司面经真题', `${SITE}/interview/`], [c.name, url]]), webPage(url, `${c.name} 面试题与面经真题`, TODAY), itemList(`${c.name} 面试问题`, c.list.map((x) => x.q))] },
    }));
    addUrl(url);
  }
  const idxUrl = `${SITE}/interview/`;
  const idxBody = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 公司面经真题</nav>
<h1>公司面经真题（${all.length} 家公司 · ${all.reduce((n, c) => n + c.list.length, 0)} 道题）</h1>
<p class="meta">题目摘录自公开面经中的面试问题（网友回忆版，仅供参考，版权归原作者，附原文链接）· 共 ${all.length} 家公司，每家一个独立真题页 · 更新于 ${TODAY}</p>
<section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>企业</th><th>题目数</th><th>在招岗位</th><th>入口</th></tr></thead><tbody>
${all.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.list.length}</td><td>${c.open || '—'}</td><td><a href="${SITE}/interview/${enc(c.slug)}/">真题页</a></td></tr>`).join('\n')}
</tbody></table></div></section>
<p class="rel"><a href="${SITE}/questions/">面试题库</a><a href="${SITE}/reviews/">面经分享</a><a href="${SITE}/?view=tools&ct=iv">按公司/岗位生成面试题</a></p>`;
  await writePage('interview/index.html', pageShell({
    title: `公司面经真题（${all.length} 家公司 · ${all.reduce((n, c) => n + c.list.length, 0)} 道面试题）`,
    desc: `${all.length} 家企业的校招面试题摘录（网友回忆版，附原文链接）：${all.slice(0, 8).map((c) => c.name).join('、')} 等。`,
    body: idxBody, canonical: idxUrl, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['公司面经真题', idxUrl]]), { '@type': 'CollectionPage', name: '公司面经真题', url: idxUrl, inLanguage: 'zh-CN', isPartOf: { '@type': 'WebSite', '@id': `${SITE}/#website`, name: '校招信息查询', url: `${SITE}/` } }] },
  }));
  addUrl(idxUrl);
  console.log(`公司真题：${all.length} 家 + 索引`);
}

// ============ 7. 宣讲会日程 /events/ ============
{
  const ev = await readJson('events.json', { events: [] });
  const events = (ev?.events || []).slice().sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
  const upcoming = events.filter((e) => (e.date || '') >= TODAY);
  const gen = ev?.generatedAt ? beijingDate(ev.generatedAt) : '';
  const url = `${SITE}/events/`;
  const body = `
<nav class="crumb"><a href="${SITE}/">校招信息查询</a> › 宣讲会日程</nav>
<h1>校园宣讲会日程</h1>
<p class="meta">数据抓取自各高校就业网${gen ? `（最近抓取 ${gen}）` : ''} · 共 ${events.length} 场，其中未开始 ${upcoming.length} 场 · 每日更新</p>
${events.length ? `<section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>日期</th><th>时间</th><th>学校</th><th>宣讲会</th><th>地点</th></tr></thead><tbody>
${events.slice(0, 300).map((e) => `<tr><td>${esc(e.date || '')}${(e.date || '') < TODAY ? '（已结束）' : ''}</td><td>${esc(String(e.start || '').slice(11, 16))}${e.end ? `–${esc(String(e.end).slice(11, 16))}` : ''}</td><td>${esc(e.school || '')}</td><td>${esc(e.title || '')}</td><td>${esc(e.place || (e.online ? '线上' : '—'))}</td></tr>`).join('\n')}
</tbody></table></div></section>` : '<section class="card"><p>近期暂无新的宣讲会记录，宣讲会日程每日从各高校就业网抓取更新。</p></section>'}
<p><a class="btn" href="${SITE}/?view=events">在站内看宣讲会日历</a><a class="btn ghost" href="${SITE}/daily/">每日校招更新</a></p>`;
  await writePage('events/index.html', pageShell({
    title: `校园宣讲会日程（${events.length} 场）`,
    desc: `各高校就业网校园宣讲会日程汇总：${events.length} 场，其中未开始 ${upcoming.length} 场，每日更新。`,
    body, canonical: url, site: SITE, today: TODAY,
    ld: { '@context': 'https://schema.org', '@graph': [breadcrumb([['校招信息查询', `${SITE}/`], ['宣讲会日程', url]]), webPage(url, '校园宣讲会日程', TODAY)] },
  }));
  addUrl(url);
  console.log(`宣讲会日程：${events.length} 场（未开始 ${upcoming.length}）→ /events/`);
}

// ============ 8. 追加 sitemap / llms-full（与 build-source-pages.mjs 同一套幂等写法） ============
{
  const addXml = hubUrls.map((u) => `  <url><loc>${u.loc.replace(/&/g, '&amp;')}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n');
  const sitemapFile = path.join(DIST, 'sitemap.xml');
  try {
    const sitemap = await readFile(sitemapFile, 'utf8');
    if (sitemap.includes('</urlset>')) {
      await writeFile(sitemapFile, sitemap.replace(/<\/urlset>\s*$/, `${addXml}\n</urlset>`), 'utf8');
      console.log(`sitemap 追加 ${hubUrls.length} 个聚合页地址`);
    } else {
      console.warn('⚠ sitemap.xml 缺少 </urlset>，未追加聚合页地址');
    }
  } catch {
    console.warn('⚠ dist/sitemap.xml 不存在，跳过聚合页地址追加');
  }
  const llmsFullFile = path.join(DIST, 'llms-full.txt');
  try {
    const base = await readFile(llmsFullFile, 'utf8');
    const head = base.split('\n## 信源聚合页（校招信源）')[0].trimEnd();
    const section = `

## 信源聚合页（校招信源）

- 截止日历：${SITE}/deadline/ —— 按投递截止日期汇总今天 / 3 天内 / 7 天内 / 30 天内截止的在招岗位
- 按城市浏览：${SITE}/city/ —— 100+ 个城市独立汇总页，热门城市另有 /city/<城市>/<届别>/ 分届别页
- 按行业浏览：${SITE}/industry/ —— 主要行业独立汇总页
- 面试题库：${SITE}/questions/ —— 高频面试题一题一页（考查意图、回答思路、参考答案），/questions/q<N>/
- 面经分享：${SITE}/reviews/ —— 面经分享汇总
- 公司面经真题：${SITE}/interview/ —— 企业面经问题摘录（网友回忆版，附原文链接），独立页 /interview/<企业>/
- 宣讲会日程：${SITE}/events/ —— 各高校就业网宣讲会日程
`;
    await writeFile(llmsFullFile, `${head}${section}`, 'utf8');
  } catch {
    console.warn('⚠ dist/llms-full.txt 不存在，跳过聚合页索引追加');
  }
}

console.log(`信源聚合层完成：共 ${hubUrls.length} 个页面（截止日历 1 / 城市与行业 / 题库 / 面经 / 公司真题 / 宣讲会）`);
