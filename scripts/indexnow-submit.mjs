// IndexNow 一键推送：把 dist/sitemap.xml 里的全部地址（或指定前缀/最近 N 条）提交给 IndexNow（Bing / Yandex / Seznam 共用）。
// 前提：密钥文件 <key>.txt 已在站点根目录可访问（由 build-static.mjs 复制进 dist，文件名即密钥）。
// 用法:
//   node scripts/indexnow-submit.mjs                # 推送 sitemap 全部地址（每批 10000 条）
//   node scripts/indexnow-submit.mjs --new-only     # 只推 /daily/、/deadline/、/city/、/industry/、/questions/、/reviews/、/interview/、/events/
//   node scripts/indexnow-submit.mjs --limit 500    # 只推前 500 条（调试）
//   SITE_URL=https://example.com node scripts/indexnow-submit.mjs
// 注意：IndexNow 只覆盖 Bing/Yandex/Seznam 等，Google 不使用 IndexNow（需 GSC 提交 sitemap）。
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEY_FILE = 'df576fc222c86257f815396018a705d5.txt';
const KEY = KEY_FILE.replace(/\.txt$/, '');
const BASE = (process.env.SITE_URL || 'https://campus-jobs.pages.dev').replace(/\/$/, '');
const ENDPOINT = process.env.INDEXNOW_ENDPOINT || 'https://api.indexnow.org/indexnow';
const args = new Set(process.argv.slice(2));
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) || 0 : 0;
const NEW_PREFIXES = ['/daily/', '/deadline/', '/city/', '/industry/', '/questions/', '/reviews/', '/interview/', '/events/', '/jobs/', '/internships/'];

async function main() {
  const sitemap = await readFile(path.join(ROOT, 'dist', 'sitemap.xml'), 'utf8');
  let urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  if (args.has('--new-only')) urls = urls.filter((u) => NEW_PREFIXES.some((p) => u.startsWith(`${BASE}${p}`)));
  if (LIMIT > 0) urls = urls.slice(0, LIMIT);
  urls = [...new Set(urls)];
  if (!urls.length) {
    console.log('没有可提交的地址');
    return;
  }
  const keyLocation = `${BASE}/${KEY_FILE}`;
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < urls.length; i += 10000) {
    const batch = urls.slice(i, i + 10000);
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ host: new URL(BASE).host, key: KEY, keyLocation, urlList: batch }),
        signal: AbortSignal.timeout(30000),
      });
      // IndexNow 成功返回 200 或 202（已受理）
      if (res.status === 200 || res.status === 202) {
        ok += batch.length;
        console.log(`✓ 批次 ${i / 10000 + 1}：${batch.length} 条已提交（HTTP ${res.status}）`);
      } else {
        failed += batch.length;
        console.error(`✗ 批次 ${i / 10000 + 1}：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
    } catch (e) {
      failed += batch.length;
      console.error(`✗ 批次 ${i / 10000 + 1}：${e.message}`);
    }
  }
  console.log(`IndexNow 提交完成：成功 ${ok} / 失败 ${failed}（共 ${urls.length} 条，keyLocation=${keyLocation}）`);
  if (failed) process.exitCode = 1;
}

main();
