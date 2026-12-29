// 本地预览静态站：node scripts/preview.mjs（默认 4173，可传 PORT 环境变量）
// 会解析仓库根目录的 _headers 并套用到响应上（支持 /* 通配、前缀 /* 与 "! Header" 解除），
// 让本地能提前验证 CSP / 安全响应头；语义与 Cloudflare Pages 一致，但同名头取最后一条而非逗号拼接。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT) || 4173;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseHeadersFile(text) {
  const rules = [];
  let cur = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(raw)) { cur = { pattern: trimmed, ops: [] }; rules.push(cur); continue; }
    if (!cur) continue;
    const detach = /^!\s*([^:]+):/.exec(trimmed);
    if (detach) { cur.ops.push({ detach: detach[1].trim().toLowerCase() }); continue; }
    const idx = trimmed.indexOf(':');
    if (idx < 0) continue;
    cur.ops.push({ name: trimmed.slice(0, idx).trim(), value: trimmed.slice(idx + 1).trim() });
  }
  return rules;
}

function matchPattern(pattern, pathname) {
  if (pattern === '/*') return pathname.startsWith('/');
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2);
    return pathname === base || pathname.startsWith(`${base}/`);
  }
  return pathname === pattern;
}

let headerRules = [];
try {
  headerRules = parseHeadersFile(await readFile(path.join(ROOT, '_headers'), 'utf8'));
} catch { /* 没有 _headers 就按纯静态预览 */ }

function applyRuleHeaders(headers, pathname) {
  const applied = new Map();
  for (const rule of headerRules) {
    if (!matchPattern(rule.pattern, pathname)) continue;
    for (const op of rule.ops) {
      if (op.detach) { applied.delete(op.detach); continue; }
      applied.set(op.name.toLowerCase(), [op.name, op.value]);
    }
  }
  for (const [, [name, value]] of applied) {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
    headers[name] = value;
  }
}

http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  let pathname = urlPath;
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = path.join(ROOT, pathname);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403); res.end('403');
    return;
  }
  try {
    const body = await readFile(file);
    const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    applyRuleHeaders(headers, urlPath);
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}).listen(PORT, () => {
  console.log(`预览地址：http://127.0.0.1:${PORT}/`);
});
