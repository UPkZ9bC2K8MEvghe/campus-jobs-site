/**
 * 把超出仓库保留期的每日归档上传到 GitHub Release 长期保存，上传成功后再从仓库删掉。
 *
 * 为什么不能直接留在仓库：单日全量快照 gzip 约 1.6 MB、飞书原始快照约 1~3 MB，永久累积
 * 每年约 0.6~1.5 GB，很快会撞上 GitHub 1 GB 的仓库软限制（届时 clone/push 都会变慢甚至失败）。
 * GitHub Release 的附件不计入仓库体积，单文件上限 2 GB，适合放这类"要长期留着但不常读"的数据。
 *
 * 两类归档（文件名都是 YYYY-MM-DD.json.gz，各自独立 Release tag 与保留期）：
 *   data/archive/     每日归一化全量快照（jobs + internships + facets + dashboard）
 *                     → Release tag data-archive，保留 ARCHIVE_KEEP_DAYS 天（默认 90）
 *   data/feishu-raw/  飞书多维表格原始 records 快照（jobs / internships / soe）
 *                     → Release tag feishu-raw-archive，保留 RAW_KEEP_DAYS 天（默认 7）
 *
 * 安全顺序：先上传、校验成功、再删除本地文件。任何一步失败都保留原文件，不会丢数据。
 *
 * 用法：
 *   GH_TOKEN=xxx node scripts/archive-to-release.mjs
 *   ARCHIVE_KEEP_DAYS=180 RAW_KEEP_DAYS=14 node scripts/archive-to-release.mjs
 *
 * 下载方式（任何人都可以）：
 *   https://github.com/<owner>/<repo>/releases/tag/data-archive
 *   https://github.com/<owner>/<repo>/releases/tag/feishu-raw-archive
 */
import { readdir, unlink, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');

const TAG = process.env.ARCHIVE_RELEASE_TAG || 'data-archive';
const KEEP_DAYS = Math.max(7, Number(process.env.ARCHIVE_KEEP_DAYS) || 90);
const RAW_TAG = process.env.RAW_RELEASE_TAG || 'feishu-raw-archive';
const RAW_KEEP_DAYS = Math.max(1, Number(process.env.RAW_KEEP_DAYS) || 7);
const BATCH = 10; // gh release upload 单次文件数，避免命令行过长

const TARGETS = [
  {
    dir: path.join(DATA_DIR, 'archive'),
    tag: TAG,
    keepDays: KEEP_DAYS,
    title: '每日数据归档',
    notes: `超出仓库保留期（默认 ${KEEP_DAYS} 天）的每日全量快照，按 YYYY-MM-DD.json.gz 命名。解压后是 { date, counts, files: { 'jobs.json', 'internships.json', 'facets.json', 'dashboard.json' } }。`,
    indexNote: '每日全量快照（jobs + internships + facets + dashboard，gzip 后的 JSON）。仓库内只保留最近 keepDays 天，更早的在 GitHub Release 的 data-archive 里。',
  },
  {
    dir: path.join(DATA_DIR, 'feishu-raw'),
    tag: RAW_TAG,
    keepDays: RAW_KEEP_DAYS,
    title: '飞书原始记录归档',
    notes: `超出仓库保留期（默认 ${RAW_KEEP_DAYS} 天）的飞书多维表格原始 records 快照，按 YYYY-MM-DD.json.gz 命名。解压后是 { date, counts, tables: { jobs, internships, soe } }。`,
    indexNote: '飞书多维表格原始 records 每日快照（jobs / internships / soe，gzip 后的 JSON）。仓库内只保留最近 keepDays 天，更早的在 GitHub Release 的 feishu-raw-archive 里。',
  },
];

function beijingDate(value = new Date()) {
  return new Date(new Date(value).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function gh(args, opts = {}) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: opts.stdio || ['ignore', 'pipe', 'pipe'], env: process.env });
}

function hasGh() {
  try {
    gh(['--version']);
    return true;
  } catch {
    return false;
  }
}

async function ensureRelease(target) {
  try {
    gh(['release', 'view', target.tag]);
    return false;
  } catch {
    gh(['release', 'create', target.tag, '--title', target.title, '--notes', target.notes]);
    return true;
  }
}

async function rebuildIndex(target, names) {
  const snapshots = [];
  for (const name of names) {
    const s = await stat(path.join(target.dir, name));
    snapshots.push({ date: name.slice(0, 10), bytes: s.size, kb: Math.round(s.size / 1024) });
  }
  const index = {
    updatedAt: new Date().toISOString(),
    keepDays: target.keepDays,
    note: target.indexNote,
    releaseTag: target.tag,
    count: snapshots.length,
    snapshots,
  };
  await writeFile(path.join(target.dir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
}

async function processTarget(target, { canUpload }) {
  let names;
  try {
    names = (await readdir(target.dir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(n)).sort();
  } catch (e) {
    if (e.code === 'ENOENT') {
      console.log(`[${target.tag}] 无 ${path.basename(target.dir)} 目录，跳过`);
      return true;
    }
    throw e;
  }

  const cutoff = beijingDate(Date.now() - target.keepDays * 86400 * 1000);
  const expired = names.filter((n) => n.slice(0, 10) < cutoff);
  if (!expired.length) {
    console.log(`[${target.tag}] 没有超出 ${target.keepDays} 天的快照，无需上传`);
    return true;
  }
  console.log(`[${target.tag}] 待归档到 Release 的快照：${expired.length} 个（早于 ${cutoff}）`);
  if (!canUpload) {
    console.log(`[${target.tag}] ⚠ 条件不满足，跳过 Release 归档（保留本地文件，不删除）`);
    return true;
  }

  const created = await ensureRelease(target);
  if (created) console.log(`[${target.tag}] 已创建 Release ${target.tag}`);

  const uploaded = [];
  for (let i = 0; i < expired.length; i += BATCH) {
    const chunk = expired.slice(i, i + BATCH);
    try {
      gh(['release', 'upload', target.tag, ...chunk.map((n) => path.join(target.dir, n)), '--clobber']);
      uploaded.push(...chunk);
      console.log(`  ✓ 已上传 ${uploaded.length}/${expired.length}`);
    } catch (e) {
      console.error(`  ✗ 上传失败（本批保留在仓库）：${String(e.stderr || e.message).trim().split('\n')[0]}`);
    }
  }

  // 只删确认上传成功的，失败的留着下次重试
  let removed = 0;
  for (const name of uploaded) {
    await unlink(path.join(target.dir, name));
    removed += 1;
  }
  const remain = names.filter((n) => !uploaded.includes(n));
  await rebuildIndex(target, remain);
  console.log(`[${target.tag}] 已从仓库移除 ${removed} 个已归档快照，仓库内剩 ${remain.length} 个`);
  if (removed < expired.length) {
    console.log(`⚠ 有 ${expired.length - removed} 个未成功上传，已保留在仓库，下次运行会重试`);
    return false;
  }
  return true;
}

async function main() {
  let canUpload = true;
  if (!hasGh()) {
    console.log('⚠ 未找到 gh CLI，跳过 Release 归档（保留本地文件，不删除）');
    canUpload = false;
  } else if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    console.log('⚠ 未设置 GH_TOKEN / GITHUB_TOKEN，跳过 Release 归档（保留本地文件，不删除）');
    canUpload = false;
  }
  let allOk = true;
  for (const target of TARGETS) {
    const ok = await processTarget(target, { canUpload });
    if (!ok) allOk = false;
  }
  if (!allOk) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('Release 归档失败:', err);
    process.exitCode = 1;
  });
}

export { TAG, KEEP_DAYS, RAW_TAG, RAW_KEEP_DAYS };
