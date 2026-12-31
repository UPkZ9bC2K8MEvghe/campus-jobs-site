/**
 * 静态信源层（build-source-pages.mjs）的纯函数工具：日期、文件名额、快照对比。
 * 抽成独立模块是为了能被 node --test 直接测，构建脚本本身 import 即执行、不便测。
 */
import { isExpiredRow, isJunkCompanyName } from './company-filter.mjs';

/** 与 archive-daily.mjs 的 beijingDate 同一口径：CI runner 是 UTC，直接取本地日期会差 8 小时 */
export function beijingDate(value = new Date()) {
  return new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 企业页 slug 规则：必须与 build-company-pages.mjs 的 fileName 一致，否则岗位页里的企业内链会 404 */
export function pageFileName(name) {
  return String(name).replace(/[\\/:*?"<>|#%]/g, '-').replace(/\s+/g, ' ').trim();
}

/** 岗位 id 的合法字符集；不在其中就无法同时满足「文件名」与「URL 编码后路径」一致 */
export const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 挑出值得生成静态岗位页的在招岗位，并按更新时间倒序截断到预算内。
 * 预算存在的背景：Cloudflare Pages 免费版单站点 20,000 文件上限，企业页已占 ~7,800，
 * 全量岗位页会把总量顶到边缘，超出部分优先保留最近更新的，历史老岗位回落到站内查询页。
 */
export function selectJobPages(rows, { today, budget }) {
  const open = rows.filter((r) => !isExpiredRow(r, today) && !isJunkCompanyName(r.company) && SAFE_ID_RE.test(String(r.id || '')));
  open.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(a.id).localeCompare(String(b.id)));
  return { selected: open.slice(0, Math.max(0, budget)), openCount: open.length };
}

/** YYYY-MM-DD 加减天数（按 UTC 正午计算，避开时区/夏令时） */
export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const SAFE_TAGS = new Set(['p', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'br', 'h3']);

/** 信源聚合页要内嵌 docs.json 里的富文本：只保留排版标签、去掉全部属性与脚本 */
export function sanitizeHtml(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(\/?)([a-zA-Z0-9]+)[^>]*>/g, (m, slash, tag) => (SAFE_TAGS.has(tag.toLowerCase()) ? `<${slash}${tag.toLowerCase()}>` : ''));
}

/** 富文本转纯文本（用于 JSON-LD 的 text 字段与摘要） */
export function stripTags(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 两个快照按 id 集合做差：added = curr 有 prev 没有，removed = prev 有 curr 没有 */
export function diffSnapshotRows(prev, curr) {
  const prevIds = new Set(prev.map((r) => r.id));
  const currIds = new Set(curr.map((r) => r.id));
  return {
    added: curr.filter((r) => !prevIds.has(r.id)),
    removed: prev.filter((r) => !currIds.has(r.id)),
  };
}
