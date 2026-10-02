// Static server for public/ (http://localhost:3000).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
const ROOT = resolve('public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm',
  '.data': 'application/octet-stream', '.gz': 'application/gzip', '.svg': 'image/svg+xml', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
createServer(async (req, res) => {
  let p = normalize(join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
  if (!p.startsWith(ROOT)) { res.statusCode = 403; return res.end(); }
  try { if ((await stat(p)).isDirectory()) p = join(p, 'index.html'); } catch (_) { /* 404 below */ }
  try { const data = await readFile(p); res.setHeader('content-type', TYPES[extname(p)] || 'application/octet-stream'); res.end(data); }
  catch (_) { res.statusCode = 404; res.end('not found'); }
}).listen(Number(process.env.PORT || 3000), () => process.stdout.write(`http://localhost:${process.env.PORT || 3000}\n`));
