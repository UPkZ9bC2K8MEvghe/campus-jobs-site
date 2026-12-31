// 构建静态产物到 dist/，供 Cloudflare Pages 直接发布（避免把 node_modules 传上去）
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const FILES = ['index.html', 'sw.js', 'manifest.webmanifest', 'feeds.xml', 'icon.svg', 'icon-192.png', 'icon-512.png', '_headers', 'robots.txt', 'sitemap.xml', 'llms.txt', 'df576fc222c86257f815396018a705d5.txt', 'assets', 'data', 'tools', 'scripts/lib'];

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

// 只在构建期使用的源数据，不随站点发布（Cloudflare Pages 单文件上限 25 MiB）
// data/archive 是给人下载的数据资产（每日全量快照，90 天累计约 68 MB），站点不需要，也不该每次部署都传一遍
// data/history 是批次观测流水账（仅构建期统计用，当月明文会涨到 60+ MiB，前端与公开 API 均不读取）
// data/feishu-raw 是飞书原始记录快照（断供恢复用），data/export-status.json 是运维状态，data/ats-discovery.json 是 ATS 发现报告，都不发到站点
const SKIP = ['data/supplement.json', 'data/docs-revisions.json', 'data/bitable-revisions.json', 'data/archive', 'data/history', 'data/feishu-raw', 'data/export-status.json', 'data/ats-discovery.json', 'data/notices.json', 'data/notice-state.json', 'data/notice-sources.json'];

for (const name of FILES) {
  const from = path.join(ROOT, name);
  try {
    await stat(from);
  } catch {
    continue; // 可选文件不存在就跳过
  }
  await cp(from, path.join(DIST, name), { recursive: true });
}

for (const name of SKIP) await rm(path.join(DIST, name), { recursive: true, force: true });

// 发布前自检：Cloudflare Pages 单文件上限 25 MiB，超限会让 wrangler deploy 在流水线最后一步才失败、线上静默停更
const LIMIT = 25 * 1024 * 1024;
const oversize = [];
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(p);
    else if ((await stat(p)).size > LIMIT) oversize.push(`${path.relative(ROOT, p)} (${((await stat(p)).size / 1048576).toFixed(1)} MiB)`);
  }
}
await walk(DIST);
if (oversize.length) {
  console.error(`✘ 以下文件超过 Cloudflare Pages 25 MiB 单文件上限，请在 build-static.mjs 的 SKIP 中排除或拆分：\n  ${oversize.join('\n  ')}`);
  process.exit(1);
}

console.log(`构建完成：${FILES.join(' / ')} → dist/`);
