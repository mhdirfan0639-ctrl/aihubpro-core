// Restore an AIHubPro backup.
//   node tools/restore.mjs latest --to D:\some\empty\folder     trial restore into another folder (safe, changes nothing live)
//   node tools/restore.mjs latest --live --yes                  replace the live files (both services must be stopped)
// A live restore first copies the current live files into ..\backups\pre-restore-<date-time>.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, CORE_DIR } from '../src/config.mjs';
import { ITEMS, resolveBackup, verifyBackup, sha256 } from './backup.mjs';

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const valueOf = n => { const i = args.indexOf(n); return i === -1 ? null : args[i + 1]; };
const source = args.find(a => !a.startsWith('--') && a !== valueOf('--to'));

async function isUp(url) { try { await fetch(url, { signal: AbortSignal.timeout(1200) }); return true; } catch { return false; } }
function copyTree(src, dst) {
  let n = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) n += copyTree(s, d); else { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); n++; }
  }
  return n;
}

try {
  if (!source) throw new Error('Say which backup: "latest" or a backup folder path. See the top of this file for usage.');
  const dir = resolveBackup(source);
  const to = valueOf('--to');
  const live = flag('--live');
  if (!to === !live) throw new Error('Choose exactly one: --to <folder> for a trial restore, or --live --yes to replace the live files.');

  console.log(`Backup: ${dir}`);
  const { ok, manifest } = verifyBackup(dir);
  if (!ok) throw new Error('This backup is damaged or incomplete, so nothing was restored.');

  // Where each backed-up item goes back to. A trial restore mirrors the same layout under another root.
  const targetRoot = live ? ROOT_DIR : path.resolve(to);
  const rebase = p => live ? p : path.join(targetRoot, path.relative(ROOT_DIR, p));

  if (live) {
    if (!flag('--yes')) throw new Error('A live restore replaces your current keys, settings, chats and ledger. Add --yes to confirm.');
    if (await isUp('http://127.0.0.1:3001') || await isUp('http://127.0.0.1:3100/health')) {
      throw new Error('The gateway or the core is still running. Close both windows first, then run this again.');
    }
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const safety = path.join(ROOT_DIR, 'backups', `pre-restore-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`);
    let kept = 0;
    for (const [, src, rel, kind] of ITEMS) {
      if (!fs.existsSync(src)) continue;
      const out = path.join(safety, rel);
      if (kind === 'dir') kept += copyTree(src, out); else { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(src, out); kept++; }
    }
    // The live database's side files belong to the old database and must not survive next to the restored one.
    const dbLive = ITEMS.find(i => i[3] === 'sqlite')[1];
    for (const ext of ['-wal', '-shm']) {
      if (fs.existsSync(dbLive + ext)) { fs.copyFileSync(dbLive + ext, path.join(safety, 'gateway', 'freeapi.db' + ext)); fs.rmSync(dbLive + ext); kept++; }
    }
    console.log(`Current live files copied to ${safety} (${kept} file(s)).`);
  } else {
    if (fs.existsSync(targetRoot) && fs.readdirSync(targetRoot).length) throw new Error(`${targetRoot} is not empty. Give a new or empty folder for a trial restore.`);
    if (path.resolve(targetRoot) === path.resolve(ROOT_DIR) || path.resolve(targetRoot).startsWith(path.resolve(ROOT_DIR) + path.sep)) throw new Error('A trial restore folder must be outside the live AIHubPro folder.');
  }

  let restored = 0;
  for (const [label, src, rel, kind] of ITEMS) {
    const from = path.join(dir, rel);
    if (!fs.existsSync(from)) { console.log(`  not in this backup: ${label}`); continue; }
    const dest = rebase(src);
    if (kind === 'dir') { if (live && fs.existsSync(dest)) fs.rmSync(dest, { recursive: true }); restored += copyTree(from, dest); }
    else { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(from, dest); restored++; }
    console.log(`  restored: ${label}`);
  }

  // Prove the restored copies are byte-for-byte what the backup recorded.
  let mismatched = 0;
  for (const f of manifest.files) {
    const item = ITEMS.find(i => f.path === i[2] || f.path.startsWith(i[2] + '/'));
    const dest = path.join(rebase(item[1]), f.path === item[2] ? '' : f.path.slice(item[2].length + 1));
    if (!fs.existsSync(dest) || sha256(dest) !== f.sha256) mismatched++;
  }
  if (mismatched) throw new Error(`${mismatched} restored file(s) do not match the backup. Do not trust this restore.`);
  console.log(`\n${restored} file(s) restored to ${targetRoot} and checked against the backup.`);
  console.log(live ? 'Start AIHubPro again from its desktop icon.' : 'This was a trial restore. Your live setup was not touched. You can delete the trial folder.');
} catch (err) {
  console.error(`\nRestore problem: ${err.message}`);
  process.exit(1);
}
