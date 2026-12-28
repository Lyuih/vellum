import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = `v${version}`;
const repo = process.env.VELLUM_GITHUB_REPO || 'Lyuih/vellum';

const args = process.argv.slice(2);
let notes = `Vellum ${tag} 更新`;
const notesIdx = args.indexOf('--notes');
if (notesIdx >= 0 && args[notesIdx + 1]) {
  notes = args[notesIdx + 1];
}
const notesFileIdx = args.indexOf('--notes-file');
if (notesFileIdx >= 0 && args[notesFileIdx + 1] && fs.existsSync(args[notesFileIdx + 1])) {
  notes = fs.readFileSync(args[notesFileIdx + 1], 'utf8').trim();
}

const nsisDir = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const exeName = `Vellum_${version}_x64-setup.exe`;
const sigPath = path.join(nsisDir, `${exeName}.sig`);

if (!fs.existsSync(sigPath)) {
  console.error(`[generate-latest-json] Missing signature file: ${sigPath}`);
  console.error('Make sure TAURI_SIGNING_PRIVATE_KEY was set before running `pnpm tauri build`.');
  process.exit(1);
}

const signature = fs.readFileSync(sigPath, 'utf8').trim();
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature,
      url: `https://github.com/${repo}/releases/download/${tag}/${exeName}`,
    },
  },
};

const outPath = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'latest.json');
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`[generate-latest-json] Wrote ${outPath} for ${tag}`);
