// Assembles public/ for Vercel and local runs:
//   the document site, the core modules it runs, the PGlite files the browser
//   needs, a pre-seeded database snapshot (so the demo starts in about a
//   second instead of running initdb), the estimate data and the workbook.
import { cp, mkdir, rm, copyFile, writeFile, readdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { migrate, seed } from '../core/ledger.js';

const PG = 'node_modules/@electric-sql/pglite/dist';
await rm('public', { recursive: true, force: true });
await cp('site', 'public', { recursive: true });
await cp('core', 'public/core', { recursive: true });

await mkdir('public/vendor/pglite/fs', { recursive: true });
const keep = (f) => f === 'index.js' || /^chunk-[A-Z0-9]+\.js$/.test(f) || ['pglite.wasm', 'pglite.data', 'initdb.wasm'].includes(f);
for (const f of (await readdir(PG)).filter(keep)) await copyFile(join(PG, f), join('public/vendor/pglite', f));
for (const f of ['nodefs.js', 'opfs-ahp.js']) await copyFile(join(PG, 'fs', f), join('public/vendor/pglite/fs', f));

const db = await PGlite.create();
await migrate(db);
await seed(db);
const snapshot = await db.dumpDataDir('gzip');
await db.close();
await mkdir('public/demo', { recursive: true });
await writeFile('public/demo/seed.tar.gz', Buffer.from(await snapshot.arrayBuffer()));

await mkdir('public/files', { recursive: true });
for (const [from, to] of [['docs/estimate.json', 'public/estimate.json'], ['docs/faturon_accounting_estimate.xlsx', 'public/files/faturon_accounting_estimate.xlsx']]) {
  try { await access(from); await copyFile(from, to); } catch (_) { process.stdout.write(`missing ${from}\n`); }
}
process.stdout.write(`public/ ready (snapshot ${(snapshot.size / 1e6).toFixed(1)} MB)\n`);
process.exit(0);
