// Install local image and video generation: the stable-diffusion.cpp engine (Vulkan build for
// Windows) and its model files. It lists every file with its size and asks before downloading.
// Downloads resume if interrupted, and each file is checked against the checksum its host publishes.
//   node tools/media-setup.mjs               image and video
//   node tools/media-setup.mjs --no-video    image only
//   node tools/media-setup.mjs --video-hq    add the larger video model (needs the first install done)
//   node tools/media-setup.mjs --edit        add the photo-editing model (FLUX.2 klein 4B): change a photo and keep its subject
//   node tools/media-setup.mjs --video-max   add the largest video model (Wan 2.2 A14B, two files): experimental and very slow
//   node tools/media-setup.mjs --test        skip downloading; only run the self-tests again
// No account or key is needed. Nothing is uploaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT_DIR } from '../src/config.mjs';
import { Media } from '../src/media.mjs';

const GH_API = process.env.AIHUBPRO_GH_API ?? 'https://api.github.com';
const HF = process.env.AIHUBPRO_HF ?? 'https://huggingface.co';
const MEDIA_DIR = process.env.AIHUBPRO_MEDIA_DIR ?? path.join(ROOT_DIR, 'media');
const args = process.argv.slice(2);
const wantVideo = !args.includes('--no-video');
const gb = n => (n / 1024 ** 3).toFixed(2) + ' GB';
const mb = n => (n / 1024 ** 2).toFixed(0) + ' MB';

// What to fetch from Hugging Face. `pick` lists file-name patterns in order of preference.
const MODELS = [
  { group: 'image', slot: 'diffusion', what: 'Image model (Z-Image-Turbo)', repo: 'leejet/Z-Image-Turbo-GGUF', pick: [/z_image_turbo-Q8_0\.gguf$/i, /z_image_turbo-Q6_K\.gguf$/i, /z_image_turbo-Q4_K_M\.gguf$/i] },
  { group: 'image', slot: 'llm', what: 'Image text encoder (Qwen3 4B)', repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', pick: [/Qwen3-4B-Instruct-2507-Q4_K_M\.gguf$/i] },
  { group: 'image', slot: 'vae', what: 'Image decoder (FLUX VAE)', repo: 'Comfy-Org/z_image_turbo', pick: [/vae\/ae\.safetensors$/i], alt: { repo: 'black-forest-labs/FLUX.1-schnell', pick: [/^ae\.safetensors$/i] } },
  { group: 'video', slot: 'diffusion', what: 'Video model (Wan 2.1 text-to-video 1.3B)', repo: 'Comfy-Org/Wan_2.1_ComfyUI_repackaged', pick: [/diffusion_models\/wan2\.1_t2v_1\.3B_fp16\.safetensors$/i] },
  { group: 'video', slot: 't5xxl', what: 'Video text encoder (UMT5-XXL)', repo: 'city96/umt5-xxl-encoder-gguf', pick: [/umt5-xxl-encoder-Q8_0\.gguf$/i, /umt5-xxl-encoder-Q6_K\.gguf$/i, /umt5-xxl-encoder-Q5_K_M\.gguf$/i] },
  { group: 'video', slot: 'vae', what: 'Video decoder (Wan 2.1 VAE)', repo: 'Comfy-Org/Wan_2.1_ComfyUI_repackaged', pick: [/vae\/wan_2\.1_vae\.safetensors$/i] },
];
MODELS.push(
  { group: 'videohq', slot: 'diffusion', what: 'Larger video model (Wan 2.2 TI2V 5B)', repo: 'QuantStack/Wan2.2-TI2V-5B-GGUF', pick: [/Wan2\.2-TI2V-5B-Q8_0\.gguf$/i, /Wan2\.2-TI2V-5B-Q6_K\.gguf$/i, /Wan2\.2-TI2V-5B-Q5_K_M\.gguf$/i],
    alt: { repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', pick: [/diffusion_models\/wan2\.2_ti2v_5B_fp16\.safetensors$/i] } },
  { group: 'videohq', slot: 'vae', what: 'Larger video decoder (Wan 2.2 VAE)', repo: 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', pick: [/vae\/wan2\.2_vae\.safetensors$/i] },
);
MODELS.push(
  { group: 'edit', slot: 'diffusion', what: 'Photo-editing model (FLUX.2 klein 4B)', repo: 'leejet/FLUX.2-klein-4B-GGUF', pick: [/klein.*4b.*Q8_0\.gguf$/i, /klein.*4b.*Q6_K\.gguf$/i, /klein.*4b.*Q5_K_M\.gguf$/i, /klein.*4b.*Q4_K_M\.gguf$/i] },
  { group: 'edit', slot: 'llm', what: 'Photo-editing text encoder (Qwen3 4B)', repo: 'unsloth/Qwen3-4B-GGUF', pick: [/Qwen3-4B-Q4_K_M\.gguf$/i, /Qwen3-4B-Q5_K_M\.gguf$/i] },
  { group: 'edit', slot: 'vae', what: 'Photo-editing decoder (FLUX.2 VAE)', repo: 'Comfy-Org/flux2-klein-4B', pick: [/vae\/.*\.safetensors$/i],
    alt: { repo: 'Comfy-Org/flux2-dev', pick: [/vae\/.*\.safetensors$/i] } },
  { group: 'videomax', slot: 'diffusion', what: 'Largest video model, low-noise half (Wan 2.2 T2V A14B)', repo: 'QuantStack/Wan2.2-T2V-A14B-GGUF', pick: [/LowNoise.*Q4_K_M\.gguf$/i, /LowNoise.*Q4_K_S\.gguf$/i, /LowNoise.*Q3_K_M\.gguf$/i] },
  { group: 'videomax', slot: 'highNoise', what: 'Largest video model, high-noise half (Wan 2.2 T2V A14B)', repo: 'QuantStack/Wan2.2-T2V-A14B-GGUF', pick: [/HighNoise.*Q4_K_M\.gguf$/i, /HighNoise.*Q4_K_S\.gguf$/i, /HighNoise.*Q3_K_M\.gguf$/i] },
);
const NAMES = { image: 'z-image-turbo', video: 'wan2.1-t2v-1.3b', videohq: 'wan2.2-ti2v-5b', edit: 'flux2-klein-4b', videomax: 'wan2.2-t2v-a14b' };
const ADDONS = { '--video-hq': 'videohq', '--edit': 'edit', '--video-max': 'videomax' };
const ADDON = Object.entries(ADDONS).find(([flag]) => args.includes(flag))?.[1] ?? null;   // one add-on at a time
const hqOnly = Boolean(ADDON);

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'aihubpro-media-setup', accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status} for ${new URL(url).pathname}`);
  return res.json();
}
async function hfFind(repo, pick) {
  const tree = await getJson(`${HF}/api/models/${repo}/tree/main?recursive=true`);
  const files = tree.filter(f => f.type === 'file');
  for (const re of pick) {
    const f = files.find(x => re.test(x.path));
    if (f) return { repo, path: f.path, size: f.lfs?.size ?? f.size, sha256: f.lfs?.oid ?? null, url: `${HF}/${repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}` };
  }
  return null;
}
async function download(item, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size === item.size) { console.log(`  already here: ${path.basename(dest)}`); return; }
  const part = dest + '.part';
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (have > item.size) { fs.rmSync(part); have = 0; }
  const res = await fetch(item.url, { headers: { 'user-agent': 'aihubpro-media-setup', ...(have ? { range: `bytes=${have}-` } : {}) } });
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
function findExe(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = findExe(p); if (f) return f; }
    else if (/^(sd-cli|sd)(\.exe)?$/i.test(e.name)) return p;
  }
  return null;
}
function runEngine(exe, a, label) {
  return new Promise(resolve => {
    const started = Date.now(); let tail = '';
    const child = spawn(exe, a, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = d => { tail = (tail + d.toString('utf8')).slice(-3000); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    const t = setInterval(() => process.stdout.write(`\r  ${label}: ${Math.round((Date.now() - started) / 1000)} s      `), 1000);
    const done = code => { clearInterval(t); process.stdout.write('\r' + ' '.repeat(70) + '\r'); resolve({ code, tail, seconds: Math.round((Date.now() - started) / 100) / 10 }); };
    child.on('error', err => { tail = err.message; done(-1); });
    child.on('close', code => done(code ?? -1));
  });
}

const report = [];
try {
  const manifestFile = path.join(MEDIA_DIR, 'manifest.json');
  let manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {};

  if (!args.includes('--test')) {
    console.log('Looking up the engine and model files...\n');
    const rel = await getJson(`${GH_API}/repos/leejet/stable-diffusion.cpp/releases/latest`);
    const asset = (rel.assets ?? []).find(a => /win/i.test(a.name) && /vulkan/i.test(a.name) && /x64/i.test(a.name) && /\.zip$/i.test(a.name));
    if (!asset) throw new Error(`Release ${rel.tag_name} has no Windows Vulkan build. Its files are: ${(rel.assets ?? []).map(a => a.name).join(', ') || 'none'}`);
    const engine = { what: 'Engine (stable-diffusion.cpp, Vulkan, Windows)', url: asset.browser_download_url, size: asset.size, sha256: /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '')?.[1] ?? null, name: asset.name, tag: rel.tag_name };

    if (hqOnly && !(manifest.engine && (ADDON === 'edit' ? manifest.image : manifest.video))) throw new Error('Install the engine and the standard models first: run this with no options.');
    const wanted = MODELS.filter(m => hqOnly ? m.group === ADDON : (!Object.values(ADDONS).includes(m.group) && (wantVideo || m.group !== 'video')));
    const plan = [];
    for (const m of wanted) {
      let f = await hfFind(m.repo, m.pick).catch(() => null);
      if (!f && m.alt) f = await hfFind(m.alt.repo, m.alt.pick).catch(() => null);
      if (!f) throw new Error(`Could not find the file for "${m.what}" in ${m.repo}. Nothing was downloaded.`);
      plan.push({ ...m, ...f, dest: path.join(MEDIA_DIR, 'models', m.group, path.basename(f.path)) });
    }
    console.table([...(hqOnly ? [] : [{ file: engine.name, purpose: engine.what, size: mb(engine.size), from: 'github.com' }]),
      ...plan.map(p => ({ file: path.basename(p.path), purpose: p.what, size: gb(p.size), from: `huggingface.co/${p.repo}` }))]);
    const total = (hqOnly ? 0 : engine.size) + plan.reduce((n, p) => n + p.size, 0);
    console.log(`Total: ${gb(total)}, saved under ${MEDIA_DIR}. Files already downloaded are skipped.`);
    if (!args.includes('--yes')) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('\nDownload these files now? Type y and press Enter: ')).trim().toLowerCase();
      rl.close();
      if (answer !== 'y' && answer !== 'yes') { console.log('Nothing was downloaded.'); process.exit(0); }
    }
    console.log('');
    if (hqOnly) {
      for (const p of plan) await download(p, p.dest);
      const reused = ADDON === 'videohq' ? { t5xxl: manifest.video.t5xxl } : ADDON === 'videomax' ? { t5xxl: manifest.video.t5xxl, vae: manifest.video.vae } : {};
      manifest[ADDON] = { name: NAMES[ADDON], ...Object.fromEntries(plan.map(p => [p.slot, p.dest])), ...reused,
        sources: plan.map(p => ({ repo: p.repo, path: p.path, sha256: p.sha256, bytes: p.size })) };
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    } else {
      const zip = path.join(MEDIA_DIR, 'engine', engine.name);
      await download(engine, zip);
      const engineDir = path.join(MEDIA_DIR, 'engine', engine.tag);
      if (!fs.existsSync(engineDir) || !findExe(engineDir)) {
        fs.mkdirSync(engineDir, { recursive: true });
        const un = process.platform === 'win32' ? spawnSync('tar', ['-xf', zip, '-C', engineDir], { encoding: 'utf8' }) : spawnSync('unzip', ['-o', '-q', zip, '-d', engineDir], { encoding: 'utf8' });
        if (un.status !== 0) throw new Error(`Could not unpack ${engine.name}: ${(un.stderr || un.error?.message || '').trim().slice(0, 200)}`);
      }
      const exe = findExe(engineDir);
      if (!exe) throw new Error(`The engine archive did not contain sd-cli.exe.`);
      for (const p of plan) await download(p, p.dest);

      const keepAddons = Object.fromEntries(Object.values(ADDONS).filter(k => manifest[k]).map(k => [k, manifest[k]]));
      manifest = { installedAt: new Date().toISOString(), engine: { tag: engine.tag, asset: engine.name, sha256: engine.sha256, exe } };
      Object.assign(manifest, keepAddons);
      for (const g of ['image', 'video']) {
        const files = plan.filter(p => p.group === g);
        if (files.length) manifest[g] = { name: NAMES[g], ...Object.fromEntries(files.map(p => [p.slot, p.dest])), sources: files.map(p => ({ repo: p.repo, path: p.path, sha256: p.sha256, bytes: p.size })) };
      }
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
      if (!hqOnly) report.push({ item: 'Engine', status: 'VERIFIED', detail: `${engine.tag}${engine.sha256 ? ', checksum matched' : ', no checksum published'}` });
    }
    report.push({ item: 'Model files', status: 'VERIFIED', detail: `${plan.length} file(s), ${gb(plan.reduce((n, p) => n + p.size, 0))}, checksums matched where published` });
  }

  // Self-tests through the same code the chat page uses.
  const media = new Media({ mediaDir: MEDIA_DIR, outDir: path.join(MEDIA_DIR, 'selftest'), ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434' });
  const st = media.status();
  if (!st.image && !st.video) throw new Error('Nothing is installed yet. Run this without --test first.');
  const version = await runEngine(manifest.engine.exe, [...(manifest.engine.prefixArgs ?? []), '--version'], 'starting the engine');
  console.log(`\nEngine start check: exit ${version.code}. ${version.tail.split(/\r?\n/).filter(Boolean).slice(0, 2).join(' | ').slice(0, 200)}`);

  let testPhoto = null;
  if (ADDON === 'edit') {
    // Edit a picture this PC made earlier; make one first if there is none.
    const dir = path.join(MEDIA_DIR, 'selftest');
    let png = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).map(f => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] : null;
    if (!png) { console.log('\nMaking a picture to edit...'); png = path.join(dir, (await media.generate('image', { prompt: 'A red motorcycle parked on a quiet street at sunrise, photograph', size: 'square', seed: 42, restyle: true })).file); }
    testPhoto = fs.readFileSync(png).toString('base64');
    console.log(`\nPhoto to edit: ${png}`);
  }
  const tests = ADDON === 'videohq' ? [['video', { prompt: 'A red motorcycle riding along a coastal road, camera following', size: 'hq', seed: 42 }]]
    : ADDON === 'videomax' ? [['video', { prompt: 'A red motorcycle riding along a coastal road, camera following', size: 'max', seed: 42 }]]
    : ADDON === 'edit' ? [['image', { prompt: 'Change the motorcycle to bright blue. Keep everything else exactly the same.', photo: testPhoto, seed: 42 }]]
    : [['image', { prompt: 'A red motorcycle parked on a quiet street at sunrise, photograph', size: 'square', seed: 42 }],
       ['video', { prompt: 'A red motorcycle riding along a coastal road, camera following', size: 'small', seed: 42 }]];
  for (const [kind, input] of tests) {
    if (!st[kind]) continue;
    if (input.size === 'max') console.log('\nThe largest model loads two 9 GB files in turn. Expect this to take a very long time, possibly an hour or more. Press Ctrl+C to give up; nothing is harmed.');
    if (input.size === 'hq') console.log('\nThe larger model makes a 2-second 1280 x 704 clip. Expect this to take a long time, possibly 20 minutes or more.');
    console.log(`\nTest ${kind}: this is the first run, so it includes loading the model. ${kind === 'video' ? 'Video can take many minutes; press Ctrl+C to give up.' : ''}`);
    const started = Date.now();
    const timer = setInterval(() => process.stdout.write(`\r  working: ${Math.round((Date.now() - started) / 1000)} s      `), 1000);
    try {
      const out = await media.generate(kind, input);
      if (input.photo && !out.edited) throw new Error('the photo-editing model was not used for this test');
      clearInterval(timer); process.stdout.write('\r' + ' '.repeat(50) + '\r');
      const file = path.join(MEDIA_DIR, 'selftest', out.file);
      console.log(`  made ${file} (${mb(fs.statSync(file).size) === '0 MB' ? fs.statSync(file).size + ' bytes' : mb(fs.statSync(file).size)}) in ${out.seconds} s${out.lowMemory ? ', after falling back to low-memory mode' : ''}.`);
      report.push({ item: `Test ${kind}${input.size === 'hq' ? ' (larger model)' : input.size === 'max' ? ' (largest model)' : input.photo ? ' (photo edit)' : ''}`, status: 'VERIFIED', detail: `${out.width}x${out.height}${out.frames ? `, ${out.frames} frames` : ''} in ${out.seconds} s${out.lowMemory ? ' (low-memory mode)' : ''}; open ${file} to judge the quality` });
    } catch (err) {
      clearInterval(timer); process.stdout.write('\r' + ' '.repeat(50) + '\r');
      console.log(`  FAILED: ${err.message}`);
      report.push({ item: `Test ${kind}`, status: 'FAILED', detail: err.message.slice(0, 300) });
    }
  }
} catch (err) {
  report.push({ item: 'Setup', status: 'FAILED', detail: err.message });
}
console.log('\n=== MEDIA REPORT ===');
console.table(report);
console.log('Send this report back. It contains no keys. If a test passed, restart the core and reload the chat page to use Image or Video mode.');
