/**
 * 同公司合并逻辑（原内联在 export-data.mjs 中）抽取成的公共模块。
 *
 * 背景：export-data.mjs 的主流程（飞书多维表格合并）一直会在写出 jobs.json /
 * internships.json 之前调用 collapseByCompany() 把同一家公司的多条记录（不同城市、
 * 不同岗位）合并成一条，避免列表页同一家公司出现成百上千行。但 fetch-official.mjs /
 * merge-shards.mjs 写 data/supplement.json 时一直没有做这一步——官网抓取天然是
 * "一城市一岗位一行"，不合并就会线性膨胀（例如奇瑞汽车官网抓取后曾产生 2207 行，
 * 占 supplement.json 41MB 体积里的大头）。
 *
 * 现在把这份逻辑抽成共享模块，export-data.mjs 与 fetch-official.mjs /
 * merge-shards.mjs 都从这里 import，避免同一份"同公司合并"逻辑维护两份实现。
 */
import { cleanNote } from './note-clean.mjs';

// 公司名归一化：去空格、转小写，用作合并分组键（与前端去重键保持一致）
export function companyKey(name) {
  return String(name || '').replace(/\s+/g, '').toLowerCase();
}

// 把 values 中的新值去重后追加进 target（保持原有顺序，已存在的值不重复追加）
export function pushUnique(target, values) {
  for (const v of values || []) if (v != null && v !== '' && !target.includes(v)) target.push(v);
}

// 备注统一带上岗位名称：备注来自具体岗位的 JD，缺少岗位名就无法对应（幂等，重复合并不会叠加）
export function withPosLabel(note, positions) {
  if (!note) return note;
  let text = String(note).trim();
  if (!text) return note;
  const list = (positions || []).map((p) => String(p || '').trim()).filter(Boolean);
  if (!list.length) return note;
  const first = list[0];
  // 岗位过多时只展示前 3 个，避免前缀比正文还长
  let label = list.slice(0, 3).join(' / ');
  if (list.length > 3) label += ` 等${list.length}个岗位`;
  if (label.length > 44) label = `${label.slice(0, 44)}…`;
  // 已带岗位名前缀（含历史合并结果）不重复叠加
  const head = /^【([^】]*)】[ \t]*\r?\n?/.exec(text);
  if (head) {
    const matched = list.some((p) => head[1] === p || head[1].includes(p) || p.includes(head[1]));
    if (matched) {
      if (head[1].length <= 60) return note;
      // 旧版超长前缀压缩成规范格式
      return `【${label}】\n${text.slice(head[0].length).trimStart()}`;
    }
  }
  if (text.startsWith(first)) return note;
  return `【${label}】\n${text}`;
}

// 截止时间天数差：仅用于合并时判断"是否已截止"。
// 与前端 filters.js 的 daysUntil 语义一致，但各自独立实现（互不依赖，避免 Node 脚本引入浏览器代码）。
function daysUntil(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(y, m - 1, d);
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target - base) / 86400000);
}

/**
 * 把同一家公司的多条记录合并成一条：岗位/专业/城市/批次取并集，截止时间取未截止成员里最近的一个，
 * 详情字段（majors/announce/apply/noteLinks/source）从 details[row.id] 里按优先级挑一个非空值。
 *
 * @param {Array} rows 列表行（至少含 id/company 字段，结构与 jobs.json 解码后的行一致）
 * @param {Object} [details] 详情分片（id -> detail），supplement.json 场景下详情已内嵌在 row 里，可不传
 * @returns {{rows: Array, details: Object, mergedGroups: number}}
 */
export function collapseByCompany(rows, details = {}) {
  const groups = new Map();
  for (const row of rows) {
    const k = companyKey(row.company);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(row);
  }
  if (groups.size === rows.length) return { rows, details, mergedGroups: 0 };

  const outRows = [];
  const outDetails = {};
  let mergedGroups = 0;

  for (const members of groups.values()) {
    if (members.length === 1) {
      const row = members[0];
      outRows.push(row);
      const detail = { ...(details[row.id] || {}) };
      // 单岗位公司也必须把正文留在详情分片，列表编码时再移除重复正文。
      // 备注统一补上岗位名称（幂等，重复合并不会叠加）
      const singleNote = cleanNote(withPosLabel(detail.note || row.note, row.positions));
      if (singleNote) detail.note = singleNote;
      if (Object.keys(detail).length) outDetails[row.id] = detail;
      continue;
    }
    mergedGroups += 1;

    // 主记录优先挑有详情的、更新时间最新的，保证深链与详情稳定
    const primary = [...members].sort((a, b) => {
      const da = details[a.id] ? 1 : 0;
      const db = details[b.id] ? 1 : 0;
      if (da !== db) return db - da;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    })[0];
    const officialMember = members.find((m) => m.source === 'official') || null;

    const positions = [];
    const cities = [];
    const industries = [];
    const batches = [];
    const degree = [];
    const gradYears = [];
    const notes = [];
    const smParts = [];
    const majorParts = [];
    const noteLinks = [];
    let nationwide = false;
    let gradUnlimited = false;
    let writtenTest = null;
    let updatedAt = '';
    let asap = false;
    let announce = null;
    let apply = null;
    let sourceText = '';

    for (const m of members) {
      pushUnique(positions, m.positions);
      pushUnique(cities, m.cities);
      pushUnique(industries, m.industries);
      pushUnique(batches, m.batches);
      pushUnique(degree, m.degree);
      pushUnique(gradYears, m.gradYears);
      if (m.nationwide) nationwide = true;
      if (m.gradUnlimited) gradUnlimited = true;
      if (m.writtenTest === true) writtenTest = true;
      else if (m.writtenTest === false && writtenTest == null) writtenTest = false;
      if (String(m.updatedAt || '') > updatedAt) updatedAt = String(m.updatedAt || '');
      if (m.sm && !smParts.includes(m.sm)) smParts.push(m.sm);
      if (m.majors && !majorParts.includes(m.majors)) majorParts.push(m.majors);
      if (m.note) {
        const block = withPosLabel(m.note, m.positions);
        if (block && !notes.includes(block)) notes.push(block);
      }
      if (/尽快/.test(m.deadlineText || '')) asap = true;
      if (!sourceText && m.source) sourceText = m.source;
      if (!apply && m.apply) apply = m.apply;

      const d = details[m.id];
      if (!d) continue;
      if (d.majors && !majorParts.includes(d.majors)) majorParts.push(d.majors);
      if (!announce && d.announce) announce = d.announce;
      if (!apply && d.apply) apply = d.apply;
      if (!sourceText && d.source) sourceText = d.source;
      for (const l of d.noteLinks || []) {
        if (l && l.url && !noteLinks.some((x) => x.url === l.url)) noteLinks.push(l);
      }
    }

    // 截止时间取未截止成员里最早的一个；全都已截止时保留最早的日期，整条会按已截止隐藏
    const openMembers = members.filter((m) => {
      const dd = daysUntil(m.deadline);
      return !(dd != null && dd < 0);
    });
    let deadline = null;
    let deadlineText = '';
    for (const m of openMembers.length ? openMembers : members) {
      if (!m.deadline) continue;
      if (!deadline || m.deadline < deadline) {
        deadline = m.deadline;
        deadlineText = m.deadlineText || m.deadline;
      }
    }
    if (!deadline && asap) deadlineText = '尽快投递';

    const row = {
      id: primary.id,
      company: primary.company,
      ownership: primary.ownership,
      industries,
      positions,
      cities,
      nationwide,
      gradYears: gradYears.sort((a, b) => a - b),
      gradUnlimited,
      batches,
      degree,
      writtenTest,
      deadline: deadline || null,
      deadlineText,
      updatedAt,
      sm: smParts.join(' '),
      source: primary.source || (officialMember ? 'official' : ''),
      sourceName: (officialMember && officialMember.sourceName) || primary.sourceName || '',
      sourceUrl: (officialMember && officialMember.sourceUrl) || primary.sourceUrl || '',
      note: cleanNote(notes.join('\n')),
      majors: majorParts.join('；'),
    };
    if (!row.source) delete row.source;
    if (!row.sourceName) { delete row.sourceName; delete row.sourceUrl; }
    if (!row.note) delete row.note;
    if (!row.majors) delete row.majors;
    outRows.push(row);

    const detail = {};
    if (row.majors) detail.majors = row.majors;
    if (announce) detail.announce = announce;
    if (apply) detail.apply = apply;
    if (row.note) detail.note = row.note;
    if (noteLinks.length) detail.noteLinks = noteLinks;
    if (sourceText) detail.source = sourceText;
    if (Object.keys(detail).length) outDetails[primary.id] = detail;
  }

  return { rows: outRows, details: outDetails, mergedGroups };
}
