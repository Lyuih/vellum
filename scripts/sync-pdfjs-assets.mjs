import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcBase = path.join(root, 'node_modules', 'pdfjs-dist');
const dstBase = path.join(root, 'public', 'pdfjs');
const marker = path.join(dstBase, '.synced-version');

const pkgPath = path.join(srcBase, 'package.json');
if (!fs.existsSync(pkgPath)) {
  console.warn('[sync-pdfjs-assets] pdfjs-dist not installed yet, skipping.');
  process.exit(0);
}

const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === version) {
  process.exit(0);
}

const dirs = ['cmaps', 'standard_fonts', 'iccs', 'wasm'];
fs.mkdirSync(dstBase, { recursive: true });
for (const d of dirs) {
  const from = path.join(srcBase, d);
  const to = path.join(dstBase, d);
  if (!fs.existsSync(from)) continue;
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}
fs.writeFileSync(marker, `${version}\n`, 'utf8');
console.log(`[sync-pdfjs-assets] synced pdfjs-dist@${version} offline assets to public/pdfjs/`);
