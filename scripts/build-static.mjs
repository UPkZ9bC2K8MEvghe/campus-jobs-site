// 构建静态产物到 dist/，供 Cloudflare Pages 直接发布（避免把 node_modules 传上去）
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const FILES = ['index.html', 'sw.js', 'manifest.webmanifest', 'feeds.xml', 'icon.svg', 'icon-192.png', 'icon-512.png', '_headers', 'robots.txt', 'sitemap.xml', 'llms.txt', 'assets', 'data', 'tools', 'scripts/lib'];

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

// 只在构建期使用的源数据，不随站点发布（Cloudflare Pages 单文件上限 25 MiB）
// data/archive 是给人下载的数据资产（每日全量快照，90 天累计约 68 MB），站点不需要，也不该每次部署都传一遍
const SKIP = ['data/supplement.json', 'data/docs-revisions.json', 'data/bitable-revisions.json', 'data/archive'];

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

console.log(`构建完成：${FILES.join(' / ')} → dist/`);
