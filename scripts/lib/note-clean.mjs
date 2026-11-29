/**
 * 岗位备注（官网/飞书导入的 JD 正文）清理与压缩。
 *
 * supplement.json 与详情分片里的 note 由同一家公司所有岗位的 JD 拼接而成，
 * 其中大量福利、任职要求等段落逐字重复，导致单条备注可达 1–2MB。
 * 这里按行去重（保留首次出现与段落空行），在不丢失不重复信息的前提下显著瘦身。
 *
 * 另有 truncateNote：同公司合并后备注会随岗位数线性增长（实测单条 42 万字符、
 * 10000+ 行），重复去重对此无效，只能按岗位块边界封顶。
 */

/** 单条备注字符上限。合并多岗位后远超任何人的阅读与索引收益，超出的部分截断。 */
export const DEFAULT_NOTE_MAX = 12000;

/** 截断标记。尾部带此句，页面无需额外判断；同时用作幂等标记，重复执行不会叠加。 */
export const NOTE_TRUNC_MARK = '\n\n…（篇幅较长，后续内容已省略；完整内容见上方「公告来源」）';

export function cleanNote(text) {
  if (!text) return '';
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    const line = raw.replace(/[ \t\u00a0]+$/g, '');
    const key = line.replace(/[\s\u00a0]+/g, ' ').trim();
    if (!key) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    // 只对成行的正文去重；很短的标题/编号（如“岗位职责：”）保留，避免破坏段落结构
    if (key.length >= 8) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 给超长备注封顶：优先在「【岗位名】」块边界断开，避免把一个岗位的 JD 切成两半。
 *
 * @param {string} text 备注正文
 * @param {number} max 字符上限；<=0 表示不截断
 * @returns {string} 截断后的正文（已合规的输入原样返回，保证幂等）
 */
export function truncateNote(text, max = DEFAULT_NOTE_MAX) {
  const raw = String(text == null ? '' : text);
  if (!max || max <= 0) return raw;

  // 已截断过：剥掉标记后若仍超限才重新处理，否则原样返回（幂等）
  const marked = raw.endsWith(NOTE_TRUNC_MARK);
  const body = marked ? raw.slice(0, -NOTE_TRUNC_MARK.length) : raw;
  if (body.length <= max) return marked ? raw : body;

  // 回退到最近的岗位块起始位置；回退过多（>20%）则直接按字符切，避免截断后长度失控
  let cut = max;
  const boundary = body.lastIndexOf('\n【', max);
  if (boundary >= Math.floor(max * 0.8)) cut = boundary;

  return `${body.slice(0, cut).trimEnd()}${NOTE_TRUNC_MARK}`;
}
