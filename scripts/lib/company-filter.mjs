/**
 * 「企业」的统一口径。
 *
 * 站内企业落地页（build-company-pages.mjs）与公开接口清单（build-api.mjs）都要回答
 * 「有多少家企业」，如果各自实现一次，很容易出现「站内写 7549 家、接口写 9099 家」
 * 这种对外自相矛盾的数字。这里把判定规则集中一份，两边共用。
 *
 * 两个概念要分清：
 *   - 全部企业名：数据里出现过的不同公司名（含已截止岗位的）；
 *   - 在招企业：当前仍有未截止岗位、且名字不是脏数据的公司。站内企业页只给后者建页，
 *     所以对外宣称的「N 家企业」一律指后者。
 */

/**
 * 脏数据防护：把被误当成企业名的表头、文档标题、Markdown 链接剔掉，
 * 否则会生成垃圾页被搜索引擎收录，也会把统计数字虚高。
 */
export function isJunkCompanyName(name) {
  return /\]\s*\(|https?:|www\.|必看|使用说明|表格说明/i.test(String(name || ''));
}

/** 截止日期已过（deadline 形如 YYYY-MM-DD；未标注 deadline 的视为长期有效，不算过期） */
export function isExpiredRow(row, todayStr) {
  return !!row.deadline && String(row.deadline) < todayStr;
}

/** 统计在招企业数：按公司名 trim 后去重，剔除脏名字与已截止岗位 */
export function countOpenCompanies(rows, todayStr) {
  const names = new Set();
  for (const row of rows) {
    if (isExpiredRow(row, todayStr)) continue;
    const name = String(row.company || '').trim();
    if (!name || isJunkCompanyName(name)) continue;
    names.add(name);
  }
  return names.size;
}