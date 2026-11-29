/**
 * 列表紧凑格式（v2 / v3）的解码函数——原来在 scripts/export-data.mjs 和 assets/app.js 里
 * 各自维护一份几乎相同的实现，现在抽成这一份公共模块，Node 脚本与前端模块都从这里 import，
 * 避免两处定义走漂（例如列顺序改了只改一处，另一处悄悄读错字段）。
 *
 * 行编码规则见 scripts/export-data.mjs 的 encodeRows：列顺序必须与此处保持一致。
 * 本模块只做纯粹的结构解码，不附加任何"截止/过期"之类的派生字段——
 * 那是各使用方（如前端 assets/modules/data-loader.js）按自己的需要在解码结果上再补一层。
 *
 * v3 与 v2 的列顺序完全相同，差异只有两处：
 *   1. v3 不再写第 16 列 sm（简写匹配字段），该位为空
 *   2. v3 在末尾多一列 a[22] = positionCount（岗位数，避免每次 length 统计）
 * 所以两个版本共用同一套取值逻辑，只是 v3 读 a[22]、不读 a[15]。
 * 版本号必须显式白名单，而不是"只要不是 2 就当 3 处理"——
 * 未来出现 v4 时应该明确报错/返回空，而不是静默解出一堆错字段。
 */

export const SUPPORTED_VERSIONS = [2, 3];

export function decodeRows(payload) {
  if (Array.isArray(payload)) return payload; // 兼容旧格式（无版本号的数组）
  if (!payload || !SUPPORTED_VERSIONS.includes(payload.v) || !Array.isArray(payload.r)) return [];
  const { d, r } = payload;
  const isV3 = payload.v === 3;
  // 字典可能缺项（v2 只写 o/i，b/g/c 在部分数据里不存在），缺了就返回空串而不是抛异常
  const pick = (k, i) => (i >= 0 && d[k] !== undefined && d[k][i] !== undefined ? d[k][i] : '');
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
      sm: isV3 ? '' : (a[15] || ''),
    };
    if (isV3) row.positionCount = a[22] ?? row.positions.length;
    if (a[16]) row.source = a[16];
    if (a[17]) row.sourceName = a[17];
    if (a[18]) row.sourceUrl = a[18];
    if (a[19]) row.apply = { url: a[19] };
    if (a[20]) row.note = a[20];
    if (a[21]) row.majors = a[21];
    return row;
  });
}
