// Shared download helpers for the setup tools: look a file up on Hugging Face, download it with
// resume, and check it against the checksum its host publishes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HF = process.env.AIHUBPRO_HF ?? 'https://huggingface.co';
export const GH_API = process.env.AIHUBPRO_GH_API ?? 'https://api.github.com';
export const gb = n => (n / 1024 ** 3).toFixed(2) + ' GB';
export const mb = n => (n / 1024 ** 2).toFixed(0) + ' MB';

export async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'aihubpro-setup', accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status} for ${new URL(url).pathname}`);
  return res.json();
}
/** `sub` narrows the listing to one folder: large repositories only return the first part of a full listing. */
export async function hfFind(repo, pick, sub = '') {
  const tree = await getJson(`${HF}/api/models/${repo}/tree/main${sub ? '/' + sub.split('/').map(encodeURIComponent).join('/') : ''}?recursive=true`);
  const files = tree.filter(f => f.type === 'file');
  for (const re of pick) {
    const f = files.find(x => re.test(x.path));
    if (f) return { repo, path: f.path, size: f.lfs?.size ?? f.size, sha256: f.lfs?.oid ?? null, url: `${HF}/${repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}` };
  }
  return null;
}
export async function download(item, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size === item.size) { console.log(`  already here: ${path.basename(dest)}`); return; }
  const part = dest + '.part';
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (have > item.size) { fs.rmSync(part); have = 0; }
  const res = await fetch(item.url, { headers: { 'user-agent': 'aihubpro-setup', ...(have ? { range: `bytes=${have}-` } : {}) } });
  if (have && res.status !== 206) { have = 0; }                       // server ignored the resume request: start again
  if (!res.ok) throw new Error(`Download of ${path.basename(dest)} failed (${res.status}).`);
  const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
  let got = have, last = 0;
  const started = Date.now();
  for await (const chunk of res.body) {
    if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
    got += chunk.length;
    if (Date.now() - last > 1000) {
      last = Date.now();
      const rate = (got - have) / Math.max(1, (Date.now() - started) / 1000);
      const left = rate > 0 ? Math.round((item.size - got) / rate / 60) : 0;
      process.stdout.write(`\r  ${path.basename(dest)}: ${(got / item.size * 100).toFixed(1)}%  ${mb(rate)}/s  about ${left} min left      `);
    }
  }
  await new Promise((resolve, reject) => { out.end(err => (err ? reject(err) : resolve())); });
  process.stdout.write('\r' + ' '.repeat(100) + '\r');
  if (fs.statSync(part).size !== item.size) throw new Error(`${path.basename(dest)} is incomplete (${fs.statSync(part).size} of ${item.size} bytes). Run this again to resume.`);
  if (item.sha256) {
    process.stdout.write(`  checking ${path.basename(dest)}...`);
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => fs.createReadStream(part).on('data', d => hash.update(d)).on('end', resolve).on('error', reject));
    const digest = hash.digest('hex');
    process.stdout.write('\r' + ' '.repeat(80) + '\r');
    if (digest !== item.sha256) { fs.rmSync(part); throw new Error(`${path.basename(dest)} does not match its published checksum and was deleted. Run this again.`); }
  }
  fs.renameSync(part, dest);
  console.log(`  downloaded${item.sha256 ? ' and verified' : ' (no checksum published)'}: ${path.basename(dest)}`);
}
