// Back up everything needed to rebuild this AIHubPro setup, or check an existing backup.
//   node tools/backup.mjs                 make a new backup under ..\backups\<date-time>
//   node tools/backup.mjs --verify latest check the newest backup (or give a folder path)
// A backup holds the secrets files in plain text, so treat the folder like the originals.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, CORE_DIR } from '../src/config.mjs';

const GATEWAY_DIR = path.join(ROOT_DIR, 'gateway', 'freellmapi');
const BACKUPS_DIR = path.join(ROOT_DIR, 'backups');
export const ITEMS = [
  // [label, source path, path inside the backup, kind]
  ['Core secrets (core key, gateway key)', path.join(ROOT_DIR, 'secrets', 'core.env'), 'secrets/core.env', 'file'],
  ['Gateway settings (encryption key)', path.join(GATEWAY_DIR, '.env'), 'gateway/.env', 'file'],
  ['Gateway database (account, provider keys, settings)', path.join(GATEWAY_DIR, 'server', 'data', 'freeapi.db'), 'gateway/freeapi.db', 'sqlite'],
  ['Approved-model list', path.join(CORE_DIR, 'config', 'registry.json'), 'core/registry.json', 'file'],
  ['Usage ledger', path.join(ROOT_DIR, 'data', 'core', 'ledger.jsonl'), 'core/ledger.jsonl', 'file'],
  ['Blocked routes', path.join(ROOT_DIR, 'data', 'core', 'blocked.json'), 'core/blocked.json', 'file'],
  ['Saved chats', path.join(ROOT_DIR, 'data', 'core', 'chats'), 'core/chats', 'dir'],
];

export const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function loadSqlite() {
  try { return createRequire(path.join(GATEWAY_DIR, 'package.json'))('better-sqlite3'); } catch { return null; }
}
function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}
export function resolveBackup(arg) {
  if (!arg || arg === 'latest') {
    const all = fs.existsSync(BACKUPS_DIR) ? fs.readdirSync(BACKUPS_DIR).filter(n => /^\d{8}-\d{6}$/.test(n)).sort() : [];
    if (!all.length) throw new Error(`No backups found in ${BACKUPS_DIR}.`);
    return path.join(BACKUPS_DIR, all[all.length - 1]);
  }
  return path.resolve(arg);
}

/** Check every file against the manifest and make sure the database copy opens and is intact. */
export function verifyBackup(dir, log = console.log) {
  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`${dir} has no manifest.json, so it is not a complete backup.`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  let bad = 0;
  for (const f of manifest.files) {
    const p = path.join(dir, f.path);
    const ok = fs.existsSync(p) && fs.statSync(p).size === f.bytes && sha256(p) === f.sha256;
    if (!ok) { bad++; log(`  DAMAGED or missing: ${f.path}`); }
  }
  log(`  ${manifest.files.length - bad} of ${manifest.files.length} files match their recorded checksums.`);
  const dbCopy = path.join(dir, 'gateway', 'freeapi.db');
  if (fs.existsSync(dbCopy)) {
    const Database = loadSqlite();
    if (!Database) log('  Database copy present; could not open it to check (database library not found).');
    else {
      const db = new Database(dbCopy, { readonly: true });
      try {
        const integrity = db.pragma('integrity_check', { simple: true });
        const count = t => { try { return db.prepare(`select count(*) as n from ${t}`).get().n; } catch { return '?'; } };
        log(`  Database check: ${integrity}; ${count('api_keys')} provider key(s), ${count('models')} catalogue model(s), ${count('users')} account(s).`);
        if (integrity !== 'ok') bad++;
      } finally { db.close(); }
    }
  }
  return { ok: bad === 0, manifest };
}

async function makeBackup() {
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const dest = path.join(BACKUPS_DIR, stamp);
  fs.mkdirSync(dest, { recursive: true });
  console.log(`Backing up to ${dest}\n`);
  const files = [], skipped = [];
  const add = rel => files.push({ path: rel, bytes: fs.statSync(path.join(dest, rel)).size, sha256: sha256(path.join(dest, rel)) });

  for (const [label, src, rel, kind] of ITEMS) {
    if (!fs.existsSync(src)) { skipped.push(label); console.log(`  skipped (not present yet): ${label}`); continue; }
    const out = path.join(dest, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (kind === 'file') { fs.copyFileSync(src, out); add(rel); }
    else if (kind === 'dir') {
      const list = walk(src);
      for (const f of list) { const o = path.join(out, f); fs.mkdirSync(path.dirname(o), { recursive: true }); fs.copyFileSync(path.join(src, f), o); add(`${rel}/${f}`); }
      console.log(`  saved: ${label} (${list.length} file(s))`); continue;
    } else {
      // A live SQLite database must be copied through SQLite itself, or the copy can be inconsistent.
      const Database = loadSqlite();
      if (!Database) { throw new Error('Cannot find the database library in the gateway folder, so the gateway database cannot be backed up safely.'); }
      const db = new Database(src, { readonly: true });
      try { await db.backup(out); } finally { db.close(); }
      add(rel);
    }
    console.log(`  saved: ${label}`);
  }
  const manifest = { createdAt: d.toISOString(), root: ROOT_DIR, gatewayCommit: null, files, skipped };
  try { manifest.gatewayCommit = fs.readFileSync(path.join(GATEWAY_DIR, '.git', 'HEAD'), 'utf8').trim(); } catch { /* optional */ }
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const total = files.reduce((n, f) => n + f.bytes, 0);
  console.log(`\nChecking the backup...`);
  const { ok } = verifyBackup(dest);
  console.log(ok ? `\nBackup complete: ${files.length} files, ${(total / 1024 / 1024).toFixed(1)} MB.` : '\nBackup FAILED its check. Do not rely on it.');
  console.log('This folder contains your keys in readable form. Keep a copy on another drive, and do not share it.');
  if (!ok) process.exit(1);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  try {
    const i = process.argv.indexOf('--verify');
    if (i !== -1) {
      const dir = resolveBackup(process.argv[i + 1]);
      console.log(`Checking backup ${dir}`);
      const { ok, manifest } = verifyBackup(dir);
      console.log(ok ? `Backup from ${manifest.createdAt} is intact.` : 'This backup is damaged or incomplete.');
      process.exit(ok ? 0 : 1);
    }
    await makeBackup();
  } catch (err) { console.error(`\nBackup problem: ${err.message}`); process.exit(1); }
}
