/**
 * 站点地址读取工具。
 *
 * 统一从 site.config.json 读取 siteUrl，避免各构建脚本各自硬编码域名。
 * 可用环境变量 SITE_URL 覆盖（便于本地预览、fork 后部署到自有域名）。
 *
 * 用法：import { siteUrl } from './lib/site-config.mjs';
 *       const SITE = siteUrl(); // 不含末尾斜杠
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let cached = null;

export function siteUrl() {
  if (cached !== null) return cached;
  const fromEnv = String(process.env.SITE_URL || '').trim();
  if (fromEnv) {
    cached = fromEnv.replace(/\/+$/, '');
    return cached;
  }
  try {
    const config = JSON.parse(readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));
    cached = String(config.siteUrl || '').replace(/\/+$/, '');
  } catch {
    cached = '';
  }
  return cached;
}
