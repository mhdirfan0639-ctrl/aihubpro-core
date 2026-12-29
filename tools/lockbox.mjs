// Password-protected backup: pack a backup folder into one locked file, or open one again.
//   node tools/lockbox.mjs lock latest                       lock the newest backup into backups\<name>.aihubpro-locked
//   node tools/lockbox.mjs lock <backup folder> --out <file> choose where the locked file goes
//   node tools/lockbox.mjs unlock <locked file> --to <empty folder>
// The locked file is safe to keep on a USB stick or in cloud storage: without the passphrase it is
// unreadable (AES-256-GCM, key stretched with scrypt). There is no recovery if the passphrase is lost.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveBackup, verifyBackup } from './backup.mjs';

const MAGIC = Buffer.from('AIHUBPRO-LOCKED-1\n');
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const deriveKey = (pass, salt) => crypto.scryptSync(pass.normalize('NFKC'), salt, 32, SCRYPT);

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}
/** Pack every file of a backup folder into one encrypted buffer. */
export function lockFolder(dir, passphrase) {
  const files = walk(dir).map(rel => ({ path: rel, data: fs.readFileSync(path.join(dir, rel)).toString('base64') }));
  const plain = Buffer.from(JSON.stringify({ format: 1, name: path.basename(dir), files }));
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { locked: Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]), count: files.length };
}
/** Open a locked buffer and write its files under dest. Throws on a wrong passphrase or a damaged file. */
export function unlockTo(locked, passphrase, dest) {
  if (locked.length < MAGIC.length + 44 || !locked.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('That is not an AIHubPro locked backup.');
  let o = MAGIC.length;
  const salt = locked.subarray(o, o += 16), iv = locked.subarray(o, o += 12), tag = locked.subarray(o, o += 16), body = locked.subarray(o);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  decipher.setAAD(MAGIC); decipher.setAuthTag(tag);
  let plain;
  try { plain = Buffer.concat([decipher.update(body), decipher.final()]); }
  catch { throw new Error('Wrong passphrase, or the file is damaged. Nothing was written.'); }
  const box = JSON.parse(plain.toString('utf8'));
  const root = path.resolve(dest);
  for (const f of box.files) {
    const target = path.resolve(root, f.path);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error('The locked file contains an unsafe path. Nothing more was written.');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(f.data, 'base64'));
  }
  return { count: box.files.length, name: box.name };
}
// One hidden-input reader for the whole run, so several questions can be asked in a row.
function hiddenReader() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  let muted = false;
  const write = rl._writeToOutput?.bind(rl);
  rl._writeToOutput = text => { if (!muted && write) write(text); };
  const lines = []; const waiting = [];
  rl.on('line', l => { const w = waiting.shift(); if (w) w(l); else lines.push(l); });
  rl.on('close', () => { for (const w of waiting.splice(0)) w(''); });
  return {
    ask(question) {
      process.stdout.write(question); muted = true;
      return new Promise(resolve => {
        const done = l => { muted = false; process.stdout.write('\n'); resolve(l); };
        if (lines.length) done(lines.shift()); else waiting.push(done);
      });
    },
    close() { rl.close(); },
  };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const valueOf = n => { const i = args.indexOf(n); return i === -1 ? null : args[i + 1]; };
  try {
    const [cmd, target] = args;
    if (cmd === 'lock') {
      const dir = resolveBackup(target);
      console.log(`Backup: ${dir}`);
      if (!verifyBackup(dir).ok) throw new Error('That backup is damaged or incomplete, so it was not locked.');
      const reader = hiddenReader();
      const one = await reader.ask('Choose a passphrase (at least 12 characters; it will not be shown): ');
      if (one.length < 12) { reader.close(); throw new Error('The passphrase must be at least 12 characters. Nothing was written.'); }
      const two = await reader.ask('Type it again: ');
      reader.close();
      if (one !== two) throw new Error('The two passphrases did not match. Nothing was written.');
      const out = path.resolve(valueOf('--out') ?? path.join(path.dirname(dir), `${path.basename(dir)}.aihubpro-locked`));
      const { locked, count } = lockFolder(dir, one);
      fs.writeFileSync(out, locked);
      // Prove the file opens with that passphrase before telling the user it is safe.
      const check = fs.mkdtempSync(path.join(path.dirname(out), '.lockcheck-'));
      try { unlockTo(fs.readFileSync(out), one, check); if (!verifyBackup(check, () => {}).ok) throw new Error('The locked file failed its own check. Do not rely on it.'); }
      finally { fs.rmSync(check, { recursive: true, force: true }); }
      console.log(`\nLocked ${count} files into ${out} (${(locked.length / 1024 / 1024).toFixed(1)} MB) and checked that it opens.`);
      console.log('Keep the passphrase somewhere safe and separate from the file. If it is lost, this file cannot be opened by anyone.');
    } else if (cmd === 'unlock') {
      const to = valueOf('--to');
      if (!target || !to) throw new Error('Usage: node tools\\lockbox.mjs unlock <locked file> --to <empty folder>');
      const dest = path.resolve(to);
      if (fs.existsSync(dest) && fs.readdirSync(dest).length) throw new Error(`${dest} is not empty. Give a new or empty folder.`);
      const reader = hiddenReader();
      const pass = await reader.ask('Passphrase (it will not be shown): ');
      reader.close();
      const { count } = unlockTo(fs.readFileSync(path.resolve(target)), pass, dest);
      console.log(`Unlocked ${count} files into ${dest}. Checking them...`);
      const ok = verifyBackup(dest).ok;
      console.log(ok ? `This is now an ordinary backup folder. To restore from it: node tools\\restore.mjs "${dest}" --to <empty folder>` : 'The unlocked backup failed its check.');
      console.log('It contains your keys in readable form again, so delete it when you are finished.');
      if (!ok) process.exit(1);
    } else throw new Error('Say "lock" or "unlock". See the top of this file for usage.');
  } catch (err) { console.error(`\nProblem: ${err.message}`); process.exit(1); }
}
