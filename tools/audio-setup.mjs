// Install speech on this PC: speech to text (whisper.cpp, official Windows build) and reading
// aloud (Kokoro voice model, run through Node). It lists every download with its size and asks first.
//   node tools/audio-setup.mjs            both
//   node tools/audio-setup.mjs --test     skip downloading; only run the self-tests again
//   node tools/audio-setup.mjs --indian-voices   add Hindi and Telugu reading voices (Piper engine, about 150 MB)
// No account or key is needed. Nothing is uploaded: recordings and text stay on this PC.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR } from '../src/config.mjs';
import { Audio } from '../src/audio.mjs';
import { GH_API, getJson, hfFind, download, mb, gb } from './fetch-lib.mjs';

const AUDIO_DIR = process.env.AIHUBPRO_AUDIO_DIR ?? path.join(ROOT_DIR, 'audio');
const LIB_DIR = path.join(AUDIO_DIR, 'lib');
const TTS_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const args = process.argv.slice(2);
const report = [];

function findExe(dir) {
  let fallback = null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = findExe(p); if (f) return f; }
    else if (/^whisper-cli(\.exe)?$/i.test(e.name)) return p;
    else if (/^main\.exe$/i.test(e.name)) fallback = p;
  }
  return fallback;
}
/** 16-bit mono WAV at any rate -> 16 kHz, which the speech-to-text engine expects. */
function to16k(buf) {
  const rate = buf.readUInt32LE(24), dataAt = buf.indexOf('data', 12, 'latin1') + 8;
  const n = Math.floor((buf.length - dataAt) / 2), m = Math.floor(n * 16000 / rate);
  const out = Buffer.alloc(44 + m * 2);
  buf.copy(out, 0, 0, 44); out.writeUInt32LE(36 + m * 2, 4); out.writeUInt32LE(16000, 24); out.writeUInt32LE(32000, 28); out.write('data', 36, 'latin1'); out.writeUInt32LE(m * 2, 40);
  for (let i = 0; i < m; i++) {
    const x = i * rate / 16000, j = Math.min(n - 1, Math.floor(x)), k = Math.min(n - 1, j + 1), f = x - j;
    out.writeInt16LE(Math.round(buf.readInt16LE(dataAt + j * 2) * (1 - f) + buf.readInt16LE(dataAt + k * 2) * f), 44 + i * 2);
  }
  return out;
}

try {
  const manifestFile = path.join(AUDIO_DIR, 'manifest.json');
  let manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {};

  if (args.includes('--indian-voices')) {
    // Hindi and Telugu voices: the Piper engine (official Windows build) and one voice file per language.
    console.log('Looking up the Hindi and Telugu voices...\n');
    const rels = await getJson(`${GH_API}/repos/rhasspy/piper/releases?per_page=20`);
    const pick = r => (r.assets ?? []).find(a => /^piper_windows_amd64\.zip$/i.test(a.name));
    const rel = (Array.isArray(rels) ? rels : []).find(r => pick(r));
    if (!rel) throw new Error('No Piper release with a Windows build was found. Nothing was downloaded.');
    const a = pick(rel);
    const engine = { url: a.browser_download_url, size: a.size, sha256: /^sha256:([a-f0-9]{64})$/.exec(a.digest ?? '')?.[1] ?? null, name: a.name, tag: rel.tag_name };
    const want = { hi: [/^hi\/hi_IN\/priyamvada\/medium\/[^/]+\.onnx$/i, /^hi\/hi_IN\/[^/]+\/medium\/[^/]+\.onnx$/i, /^hi\/hi_IN\/[^/]+\/[^/]+\/[^/]+\.onnx$/i],
      te: [/^te\/te_IN\/padmavathi\/medium\/[^/]+\.onnx$/i, /^te\/te_IN\/[^/]+\/medium\/[^/]+\.onnx$/i, /^te\/te_IN\/[^/]+\/[^/]+\/[^/]+\.onnx$/i] };
    const plan = [];
    for (const [lang, pats] of Object.entries(want)) {
      const sub = lang === 'hi' ? 'hi/hi_IN' : 'te/te_IN';       // list only that language's folder: the whole repository is too large for one listing
      let why = 'no voice file found on Hugging Face';
      const model = await hfFind('rhasspy/piper-voices', pats, sub).catch(err => { why = err.message; return null; });
      if (!model) { report.push({ item: `Voice (${lang})`, status: 'FAILED', detail: why.slice(0, 200) }); continue; }
      const cfg = await hfFind('rhasspy/piper-voices', [new RegExp('^' + model.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.json$')], sub).catch(() => null);
      if (!cfg) { report.push({ item: `Voice (${lang})`, status: 'FAILED', detail: 'the voice has no settings file' }); continue; }
      plan.push({ lang, model, cfg });
    }
    if (!plan.length) throw new Error('No Hindi or Telugu voice could be found. Nothing was downloaded.');
    console.table([{ file: engine.name, purpose: 'Voice engine (Piper, official build)', size: mb(engine.size), from: 'github.com/rhasspy/piper' },
      ...plan.map(p => ({ file: path.basename(p.model.path), purpose: p.lang === 'hi' ? 'Hindi voice' : 'Telugu voice', size: mb(p.model.size), from: 'huggingface.co/rhasspy/piper-voices' }))]);
    if (!args.includes('--yes')) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('\nDownload and install these now? Type y and press Enter: ')).trim().toLowerCase(); rl.close();
      if (answer !== 'y' && answer !== 'yes') { console.log('Nothing was downloaded.'); process.exit(0); }
    }
    const zip = path.join(AUDIO_DIR, 'piper', engine.name);
    await download(engine, zip);
    const dir = path.join(AUDIO_DIR, 'piper', engine.tag);
    const findPiper = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const f = findPiper(p); if (f) return f; } else if (/^piper(\.exe)?$/i.test(e.name)) return p; } return null; };
    if (!fs.existsSync(dir) || !findPiper(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      const un = process.platform === 'win32' ? spawnSync('tar', ['-xf', zip, '-C', dir], { encoding: 'utf8' }) : spawnSync('unzip', ['-o', '-q', zip, '-d', dir], { encoding: 'utf8' });
      if (un.status !== 0) throw new Error(`Could not unpack ${engine.name}: ${(un.stderr || un.error?.message || '').trim().slice(0, 200)}`);
    }
    const exe = findPiper(dir);
    if (!exe) throw new Error('The Piper archive did not contain piper.exe.');
    const voices = {};
    for (const p of plan) {
      const dest = path.join(AUDIO_DIR, 'piper', 'voices', path.basename(p.model.path));
      await download(p.model, dest); await download(p.cfg, dest + '.json');
      voices[p.lang] = dest;
    }
    manifest.piper = { exe, tag: engine.tag, voices };
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    const audio = new Audio({ audioDir: AUDIO_DIR, outDir: path.join(AUDIO_DIR, 'selftest') });
    const samples = { hi: 'नमस्ते, आपका ऑर्डर कल सुबह पहुँचेगा।', te: 'నమస్కారం, మీ ఆర్డర్ రేపు ఉదయం చేరుతుంది.' };
    for (const lang of Object.keys(voices)) {
      try {
        const out = await audio.speak({ text: samples[lang] });
        const f = path.join(AUDIO_DIR, 'selftest', out.file);
        console.log(`  ${out.voice}: made ${f} (${Math.round(fs.statSync(f).size / 1024)} KB) in ${out.seconds} s. Double-click it to hear the voice.`);
        report.push({ item: `Test: ${out.voice} voice`, status: fs.statSync(f).size > 20000 ? 'VERIFIED' : 'PARTIALLY VERIFIED', detail: `${Math.round(fs.statSync(f).size / 1024)} KB of sound in ${out.seconds} s; listen to judge the quality` });
      } catch (err) { report.push({ item: `Test: ${lang === 'hi' ? 'Hindi' : 'Telugu'} voice`, status: 'FAILED', detail: err.message.slice(0, 300) }); }
    }
    console.log('\n=== AUDIO REPORT ===');
    console.table(report);
    console.log('Hindi or Telugu text is now read with these voices automatically; English keeps its own voice. Restart AIHubPro to use them.');
    process.exit(0);
  }

  if (!args.includes('--test')) {
    console.log('Looking up the speech engine and model files...\n');
    let engine = null, model = null;
    try {
      // The newest release does not always carry ready-made Windows files, so look back through recent ones.
      const pickAsset = r => (r.assets ?? []).find(a => /^whisper-bin-x64\.zip$/i.test(a.name)) ?? (r.assets ?? []).find(a => /x64/i.test(a.name) && /bin/i.test(a.name) && /\.zip$/i.test(a.name) && !/cublas|cuda|blas|vulkan/i.test(a.name));
      const releases = await getJson(`${GH_API}/repos/ggml-org/whisper.cpp/releases?per_page=40`);
      const rel = (Array.isArray(releases) ? releases : []).filter(r => !r.draft && !r.prerelease).find(r => pickAsset(r));
      if (!rel) throw new Error(`None of the last ${Array.isArray(releases) ? releases.length : 0} whisper.cpp releases has a ready-made Windows x64 build (newest: ${releases?.[0]?.tag_name ?? 'unknown'}). Nothing was downloaded.`);
      const asset = pickAsset(rel);
      if (rel.tag_name !== releases[0].tag_name) console.log(`Note: the newest release (${releases[0].tag_name}) has no Windows files; using ${rel.tag_name}, the most recent one that does.\n`);
      engine = { url: asset.browser_download_url, size: asset.size, sha256: /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '')?.[1] ?? null, name: asset.name, tag: rel.tag_name };
      model = await hfFind('ggerganov/whisper.cpp', [/^ggml-large-v3-turbo-q5_0\.bin$/i, /^ggml-large-v3-turbo\.bin$/i, /^ggml-medium-q5_0\.bin$/i]);
      if (!model) throw new Error('Could not find the speech-to-text model file on Hugging Face. Nothing was downloaded.');
    } catch (err) {
      engine = null; model = null;
      console.log(`Speech to text cannot be installed right now: ${err.message}\nContinuing with reading aloud only.\n`);
      report.push({ item: 'Speech-to-text files', status: 'FAILED', detail: err.message.slice(0, 300) });
    }
    const voice = await hfFind(TTS_MODEL, [/^onnx\/model_quantized\.onnx$/i]).catch(() => null);

    console.table([
      ...(engine ? [
        { file: engine.name, purpose: 'Speech-to-text engine (whisper.cpp, official build)', size: mb(engine.size), from: 'github.com/ggml-org/whisper.cpp' },
        { file: path.basename(model.path), purpose: 'Speech-to-text model (many languages)', size: mb(model.size), from: 'huggingface.co/ggerganov/whisper.cpp' },
      ] : []),
      { file: 'kokoro-js (npm package)', purpose: 'Reading-aloud library and its runtime', size: 'about 400 MB on disk', from: 'registry.npmjs.org' },
      { file: 'Kokoro voice model', purpose: 'Reading-aloud voice model (English)', size: voice ? mb(voice.size) : 'about 90 MB', from: `huggingface.co/${TTS_MODEL}` },
    ]);
    console.log(`Saved under ${AUDIO_DIR}. Files already downloaded are skipped.`);
    if (!args.includes('--yes')) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('\nDownload and install these now? Type y and press Enter: ')).trim().toLowerCase();
      rl.close();
      if (answer !== 'y' && answer !== 'yes') { console.log('Nothing was downloaded.'); process.exit(0); }
    }
    console.log('');

    if (engine) {
      // 1. Speech to text.
      const zip = path.join(AUDIO_DIR, 'engine', engine.name);
      await download(engine, zip);
      const engineDir = path.join(AUDIO_DIR, 'engine', engine.tag);
      if (!fs.existsSync(engineDir) || !findExe(engineDir)) {
        fs.mkdirSync(engineDir, { recursive: true });
        const un = process.platform === 'win32' ? spawnSync('tar', ['-xf', zip, '-C', engineDir], { encoding: 'utf8' }) : spawnSync('unzip', ['-o', '-q', zip, '-d', engineDir], { encoding: 'utf8' });
        if (un.status !== 0) throw new Error(`Could not unpack ${engine.name}: ${(un.stderr || un.error?.message || '').trim().slice(0, 200)}`);
      }
      const exe = findExe(engineDir);
      if (!exe) throw new Error('The speech engine archive did not contain whisper-cli.exe.');
      const modelFile = path.join(AUDIO_DIR, 'models', path.basename(model.path));
      await download(model, modelFile);
      manifest.stt = { name: path.basename(model.path).replace(/^ggml-|\.bin$/g, ''), exe, model: modelFile, tag: engine.tag, asset: engine.name, sha256: engine.sha256,
        source: { repo: model.repo, path: model.path, sha256: model.sha256, bytes: model.size } };
      manifest.installedAt = new Date().toISOString();
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
      report.push({ item: 'Speech-to-text files', status: 'VERIFIED', detail: `${engine.tag}, ${path.basename(model.path)}${model.sha256 ? ', checksum matched' : ''}` });
    }

    // 2. Reading aloud: an npm package in its own folder, so the core itself stays free of dependencies.
    fs.mkdirSync(LIB_DIR, { recursive: true });
    if (!fs.existsSync(path.join(LIB_DIR, 'package.json'))) fs.writeFileSync(path.join(LIB_DIR, 'package.json'), JSON.stringify({ name: 'aihubpro-audio-lib', private: true }, null, 2));
    console.log('  installing the reading-aloud library (this can take a minute)...');
    const npm = spawnSync('npm install kokoro-js --onnxruntime-node-install-cuda=skip --no-fund --no-audit', { cwd: LIB_DIR, shell: true, encoding: 'utf8' });
    if (npm.status !== 0 || !fs.existsSync(path.join(LIB_DIR, 'node_modules', 'kokoro-js', 'dist', 'kokoro.js'))) {
      throw new Error(`npm could not install kokoro-js: ${(npm.stderr || npm.stdout || npm.error?.message || '').trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)}`);
    }
    const ver = JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'node_modules', 'kokoro-js', 'package.json'), 'utf8')).version;
    manifest.tts = { name: 'kokoro-82m', libDir: LIB_DIR, modelId: TTS_MODEL, dtype: 'q8', cacheDir: path.join(AUDIO_DIR, 'voice-model'), library: `kokoro-js ${ver}` };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    report.push({ item: 'Reading-aloud library', status: 'VERIFIED', detail: `kokoro-js ${ver} installed` });
  }

  // Self-tests through the same code the chat page uses. The first spoken test also downloads the voice model.
  const outDir = path.join(AUDIO_DIR, 'selftest');
  const audio = new Audio({ audioDir: AUDIO_DIR, outDir });
  const st = audio.status();
  if (!st.listen && !st.speak) throw new Error('Nothing is installed yet. Run this without --test first.');
  let spoken = null;
  if (st.speak) {
    console.log('\nTest 1: reading a sentence aloud (the first run downloads the voice model)...');
    try {
      const m = audio.manifest();
      const env = { ...process.env, AIHUBPRO_TTS_LIB: m.tts.libDir, AIHUBPRO_TTS_MODEL: m.tts.modelId, AIHUBPRO_TTS_DTYPE: m.tts.dtype, AIHUBPRO_TTS_CACHE: m.tts.cacheDir };   // downloads allowed this once
      fs.mkdirSync(outDir, { recursive: true });
      const first = path.join(outDir, 'voice-test.wav');
      const started = Date.now();
      const r = await audio.run(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'tts-worker.mjs'), first, 'af_heart'],
        { timeoutMs: 20 * 60000, input: 'The delivery truck arrives on Monday morning with forty cases of engine oil.', env });
      if (r.code !== 0 || !fs.existsSync(first)) throw new Error(`exit ${r.code}: ${r.tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ').slice(-300)}`);
      spoken = first;
      console.log(`  made ${first} (${Math.round(fs.statSync(first).size / 1024)} KB) in ${Math.round((Date.now() - started) / 100) / 10} s. Double-click it to hear the voice.`);
      // Second run with downloads forbidden, exactly as the chat page will run it.
      const again = await audio.speak({ text: 'This sentence was read aloud with no internet connection needed.' });
      report.push({ item: 'Test: read aloud', status: 'VERIFIED', detail: `voice model downloaded; offline run made ${again.file} in ${again.seconds} s` });
    } catch (err) { console.log(`  FAILED: ${err.message}`); report.push({ item: 'Test: read aloud', status: 'FAILED', detail: err.message.slice(0, 300) }); }
  }
  if (st.listen) {
    console.log('\nTest 2: writing out a recording...');
    try {
      if (!spoken) throw new Error('no test recording available because the read-aloud test did not pass; test this from the chat page instead');
      const wav = path.join(outDir, 'listen-test.wav');
      fs.writeFileSync(wav, to16k(fs.readFileSync(spoken)));
      const out = await audio.transcribe(wav, { language: 'en' });
      console.log(`  heard: "${out.text.slice(0, 160)}"  (${out.seconds} s)`);
      const hit = ['truck', 'monday', 'engine', 'oil'].filter(w => out.text.toLowerCase().includes(w)).length;
      report.push({ item: 'Test: speech to text', status: hit >= 3 ? 'VERIFIED' : 'PARTIALLY VERIFIED', detail: `${hit} of 4 key words recognised in ${out.seconds} s: "${out.text.slice(0, 120)}"` });
    } catch (err) { console.log(`  ${err.message}`); report.push({ item: 'Test: speech to text', status: spoken ? 'FAILED' : 'NOT TESTED', detail: err.message.slice(0, 300) }); }
  }
} catch (err) {
  report.push({ item: 'Setup', status: 'FAILED', detail: err.message });
}
console.log('\n=== AUDIO REPORT ===');
console.table(report);
console.log('Send this report back. It contains no keys. If the tests passed, restart AIHubPro and reload the chat page.');
