/**
 * 每日数据快照归档：把当日全量数据固化成一个可下载的 .json.gz 文件。
 *
 * 为什么需要单独归档：jobs.json / internships.json 是滚动覆盖的实时快照，
 * 每天的完整形态只存在于 git 提交历史里——想拿"上个周三的全量岗位"得会 git show，
 * 且仓库体积随提交数持续膨胀。这里每天压成一个文件，一个文件就是一天的全部数据，
 * 直接下载、解压、喂给 Excel/pandas 都能用。
 *
 * 保留策略（默认 90 天）：
 *   仓库内只保留最近 ARCHIVE_KEEP_DAYS 天，更早的由 archive-to-release.mjs
 *   上传到 GitHub Release 长期保存，再从仓库里删掉，避免撞 GitHub 1 GB 仓库软限制。
 *   单日 gzip 实测约 750 KB，90 天约 68 MB，在安全范围内。
 *
 * 输出：
 *   data/archive/YYYY-MM-DD.json.gz   当日全量快照
 *   data/archive/index.json           可用归档清单（日期 / 大小 / 条数）
 *
 * 用法：
 *   node scripts/archive-daily.mjs
 *   ARCHIVE_KEEP_DAYS=180 node scripts/archive-daily.mjs
 */
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRows, SUPPORTED_VERSIONS } from './lib/rows-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');

// 与 export-data.mjs / build-batch-history.mjs 的 beijingDate 保持一致：
// CI runner 是 UTC，直接取 toISOString 会在北京时间早上 8 点前记成"昨天"。
const KEEP_DAYS = Math.max(7, Number(process.env.ARCHIVE_KEEP_DAYS) || 90);

// 进快照的文件：全量主表 + 筛选项 + 看板 + 当日变更明细。
// changelog.json 是「本次构建 vs 上一次」的对比结果，每次构建被整体覆盖、仓库里只留最新一份，
// 不归档就永久丢失——而它恰好是「今天新增/撤下了哪些岗位」的直接记录，属于每日更新数据的核心部分。
// 明细分片（jobs-detail-*）体积大且能由主表还原，不重复存。
const SNAPSHOT_FILES = ['jobs.json', 'internships.json', 'facets.json', 'dashboard.json', 'changelog.json'];

function beijingDate(value = new Date()) {
  return new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function dayOffset(days) {
  return beijingDate(Date.now() - days * 86400 * 1000);
}

async function readJsonIfExists(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// 原站 data/jobs.json、internships.json 是 v3 列式编码（{v,d,r}），直接归档的话解压出来是一堆列索引，
// 没法当数据用。这里先解码成明文行数组，归档文件拿出去就能直接读。
const ENCODED = new Set(['jobs.json', 'internships.json']);

function unpack(name, payload) {
  if (!ENCODED.has(name)) return payload;
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.r) && SUPPORTED_VERSIONS.includes(payload.v)) return decodeRows(payload);
  return payload;
}

function countRows(payload) {
  if (!payload) return 0;
  if (Array.isArray(payload)) return payload.length;
  if (Array.isArray(payload.rows)) return payload.rows.length;
  if (Array.isArray(payload.items)) return payload.items.length;
  if (Array.isArray(payload.r)) return payload.r.length;
  return null; // facets / dashboard 是键值结构，没有「行数」概念
}

async function main() {
  const date = beijingDate();
  await mkdir(ARCHIVE_DIR, { recursive: true });

  const files = {};
  const counts = {};
  for (const name of SNAPSHOT_FILES) {
    const raw = await readJsonIfExists(path.join(DATA_DIR, name));
    if (!raw) {
      console.log(`⚠ data/${name} 不存在，跳过本次归档（不写入半套快照）`);
      return;
    }
    const payload = unpack(name, raw);
    const key = name.replace(/\.json$/, '');
    files[key] = payload;
    if (key === 'changelog') {
      // changelog 是键值结构，记条数没意义；真正有用的是当天新增/撇下了多少岗位
      counts.changelogAdded = (payload.added || []).length;
      counts.changelogRemoved = (payload.removed || []).length;
    } else {
      const n = countRows(payload);
      if (n !== null) counts[key] = n;
    }
  }

  const outFile = path.join(ARCHIVE_DIR, `${date}.json.gz`);
  const body = JSON.stringify({
    date,
    generatedAt: new Date().toISOString(),
    note: 'jobs / internships 已从原站 v3 列式编码解码为明文行数组，可直接当 JSON 数据用；facets / dashboard 为原样快照；changelog 为当日「相比上一次构建」的新增/移除明细。',
    counts,
    files,
  });
  const gz = gzipSync(Buffer.from(body), { level: 9 });
  await writeFile(outFile, gz);
  console.log(`→ 已归档 ${date} 全量快照：${(gz.length / 1024).toFixed(0)} KB（原始 ${(body.length / 1024 / 1024).toFixed(2)} MB）`);

  // 重建清单：按日期倒序，附带大小，方便前端/人工查哪天有数据
  const names = (await readdir(ARCHIVE_DIR)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(n)).sort().reverse();
  const snapshots = [];
  for (const name of names) {
    const s = await stat(path.join(ARCHIVE_DIR, name));
    snapshots.push({ date: name.slice(0, 10), bytes: s.size, kb: Math.round(s.size / 1024) });
  }
  const index = {
    updatedAt: new Date().toISOString(),
    keepDays: KEEP_DAYS,
    note: '每日全量快照（jobs + internships + facets + dashboard，gzip 后的 JSON）。仓库内只保留最近 keepDays 天，更早的在 GitHub Release 的 data-archive 里。',
    count: snapshots.length,
    snapshots,
  };
  await writeFile(path.join(ARCHIVE_DIR, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  console.log(`→ 清单已更新：共 ${snapshots.length} 个快照，保留策略 ${KEEP_DAYS} 天`);

  // 超期快照不在这里删：archive-to-release.mjs 要先上传到 Release 才能删，否则数据就丢了
  const cutoff = dayOffset(KEEP_DAYS);
  const expired = names.filter((n) => n.slice(0, 10) < cutoff).length;
  if (expired) console.log(`→ 有 ${expired} 个快照超出 ${KEEP_DAYS} 天，等 archive-to-release.mjs 上传到 Release 后再清理`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('每日快照归档失败:', err);
    process.exitCode = 1;
  });
}

export { beijingDate, countRows, SNAPSHOT_FILES };