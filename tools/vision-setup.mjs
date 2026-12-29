// Install picture reading on this PC: a local model that can look at a photo, a scan or a
// screenshot and say what is in it. It also installs the small library that turns scanned PDF
// pages into pictures, so tools\docs-index.mjs can read scanned documents.
//   node tools/vision-setup.mjs           download the model (about 6 GB), add it to the approved list, test it
//   node tools/vision-setup.mjs --test    only run the test again
// Everything runs through Ollama on this PC. No account or key; pictures are never sent anywhere.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { CORE_DIR, defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { validateRegistry } from '../src/registry.mjs';
import { readPicture } from '../src/ocr.mjs';

const CANDIDATES = [{ tag: 'qwen3-vl:8b', size: 'about 6 GB' }, { tag: 'qwen2.5vl:7b', size: 'about 6 GB' }];   // tried in this order
const TEST_PNG = 'iVBORw0KGgoAAAANSUhEUgAAA4QAAADcAQAAAAAAAFKRAAAFK0lEQVR42u2av27jRhCHv6UJi0AOOQJprhPzBnmCEwOkzys4QB7DuNtzXFyZR7gHSUEZeQCX6UKlcrkGXNAHipOC/yUdkEBDXzNrjCWQgj7+dmdnZ7XjhJdtjxEv3YxoRCMa0YhGNKIRjWhEIxrRiEY0ohGNaEQjGtGIRjTiVyPugJR9AoDEh5/dx3rEfbaPkRQQ+PMZdvDP3rN1LgP22aNzEU97D1s1jQ2AB8jJAT7xqb9Xty/3FLT31Ho1hSbdw31Lf+ivV+1LQYnojePwVfWqqgBxdX3wyd+qwOeziXNnKIDqzWUNNN9eNLj2OQKvhVuJ46qXq9KrHhKos5C5d0CdtqMKUALckkRwn6kR04nQDVBlbKbSoUkdFHqekxSdmBIyIORkftL1kgA1H7yqr8ZQ5dtulvhRdkfJ8FzqjWNcjlfSfuw6N06AJq0BEt0oF4VOUAFuGL9Z+0GPGIV2IvhOSDHqaVKgziZOpLt2xEc3Otiq4Gy3mX6xq9qeHCcgq05Qlff/YvX1sWInc/9ccn28/lLoa8c2eBD9HMCP/h/PF+rWhRJV4lug5m52V5zzh9jF85yC8SnqVJW4BvKT3ngLLbbK1DU2p1xUhtELuSoxPQFzIsVEaOnVNWanInUzjN5W13OSAkSGNKqeBzlJtKLC/8nJRSWBH30zLiEldZ2+UU+1jduubeIFNL7rxxPg2XeZXN+9iS4xCgcTZZYp1tks+1LTmJBR86WkVCUATIiuAv5oBzCf7i/WUq+pcqUAcMJXm3bkZDKA/TqtPTuuISZn0zpq5mfzL3ilAHCo8a9J0jFNICmBG23i225meLZAWsw0uVObZgWNEZ70EzdAcj/TVChlADNi1s725GEfA/HTHqTdlbefqx+dfi6Hg/g5ToBoH7+aRByPwtbxkJi2CWu373DzEKMzhqfno/NctSN3dSoPOLu54xz08bsa4Pmb6e8AaVACPjqrXzWiEY1oRCMa0YhGNKIRjWhEIxrRiEZUIj5m3ZvnrC2dgZ1nOFvp7dwmIu1R0Ua4kApYSVhL81pERHgtATYNa+ntzBYmGvfs+7dhuPQEwGceBlPs1afh5/gwXmoIQEU9mCIxrMvy8PamK5fZNIOhcoq0kaRie/UmrGS37g4i2gPHDyCwzX+k7EzHc0RWIl6alUgpIttV5zmFlO9LESkmf4qec4GrD4oBXGdbMt+b4jj6gRT15Lvud+SIdDA9osRdCduJchEPRW+KGpPxsCp/kSjXjCVscXPk0clg2ifX8yqSa+ZnSfqnD8ctLL1ateqS9eRK9OgF+LuzUo84RkyZn8n9/nFBjccduwVfT/wm1j4p68BjxcUNQqOq8dQzTwi7VzTrX140z0nh6sovTayzZIhlDxQ+LV5S4+expG1J4jYZawGISMqlidVknhd+wZhzUknGteL56n/y1WKMSPUsMp1PjIe4HaQJk0WzK+/ubZFI/hV3OumYYH3fWaaZIffOs+sTVgH4uJjGCE7O9nq5Xq2OErVOaj3ZdVSKa4ere/7d27GYtQLIfoX8p87061cPWt4ADWEwxfXx3XEFzjWBnCrPwd91pqhx47sKnNuhOqih9EJAKAdT3FuV67AWKUVWItsGECneeyk3XsqNG+zcvdWEGGAjUkqzEika4L2UOAk4CVwMpribG/YdyRBZUi5JiJbK5S5xh26R8IaYV6r7jskzu+Ln9jXAuo1wK0ouvMwM/YogrD7HiEY0ohGNaEQjGtGIRjSiEY1oRCMa0YhGXLb9C5mCEcE6OPNCAAAAAElFTkSuQmCC';   // a small picture that says: INVOICE 4721 / TOTAL 35000
const args = process.argv.slice(2);
const paths = defaultPaths();
const ollamaUrl = ((() => { try { return readEnvFile(paths.secretsFile).OLLAMA_URL; } catch { return null; } })() ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const today = new Date().toISOString().slice(0, 10);
const report = [];
const readReg = () => JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^\uFEFF/, ''));
const writeReg = reg => { validateRegistry(reg); const tmp = paths.registryFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(reg, null, 2)); fs.renameSync(tmp, paths.registryFile); };

try {
  let tags;
  try { tags = await (await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(4000) })).json(); }
  catch { throw new Error('Ollama is not running. Start it (it normally starts with Windows), then run this again.'); }
  const have = t => (tags.models ?? []).some(m => m.name === t || m.model === t);
  let reg = readReg();
  let model = reg.models.find(m => m.vision === true && m.upstream === 'ollama')?.id ?? CANDIDATES.find(c => have(c.tag))?.tag ?? null;

  if (!args.includes('--test')) {
    if (!model || !have(model)) {
      console.log(`This downloads a picture-reading model through Ollama: ${CANDIDATES[0].tag} (${CANDIDATES[0].size}).\nIf that name is not available, it tries ${CANDIDATES[1].tag} instead. It is stored with your other Ollama models.`);
      if (!args.includes('--yes')) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const a = (await rl.question('\nDownload it now? Type y and press Enter: ')).trim().toLowerCase(); rl.close();
        if (a !== 'y' && a !== 'yes') { console.log('Nothing was downloaded.'); process.exit(0); }
      }
      model = null;
      for (const c of CANDIDATES) {
        console.log(`\nollama pull ${c.tag}`);
        const r = spawnSync('ollama', ['pull', c.tag], { stdio: 'inherit', shell: process.platform === 'win32' });
        if (r.status === 0) { model = c.tag; break; }
        console.log(`  ${c.tag} could not be downloaded; trying the next choice.`);
      }
      if (!model) throw new Error('No picture-reading model could be downloaded. Check the internet connection and run this again.');
      report.push({ item: 'Model download', status: 'VERIFIED', detail: `${model} pulled through Ollama` });
    }
    // The page-picture library for scanned PDFs: a small npm package next to the PDF reader.
    const libDir = path.join(CORE_DIR, 'docs-lib');
    fs.mkdirSync(libDir, { recursive: true });
    if (!fs.existsSync(path.join(libDir, 'package.json'))) fs.writeFileSync(path.join(libDir, 'package.json'), JSON.stringify({ name: 'aihubpro-docs-lib', private: true }, null, 2));
    console.log('\nInstalling the page-picture library for scanned PDFs...');
    const npm = spawnSync('npm install unpdf @napi-rs/canvas --no-fund --no-audit', { cwd: libDir, shell: true, encoding: 'utf8' });
    const ok = npm.status === 0 && fs.existsSync(path.join(libDir, 'node_modules', '@napi-rs', 'canvas'));
    report.push({ item: 'Scanned-PDF library', status: ok ? 'VERIFIED' : 'FAILED', detail: ok ? '@napi-rs/canvas installed in core\\docs-lib' : (npm.stderr || npm.stdout || '').trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 200) });
  }
  if (!model) throw new Error('The picture-reading model is not installed yet. Run this without --test first.');

  console.log(`\nTest: asking ${model} to read a small test picture (the first run loads the model)...`);
  const started = Date.now();
  const text = await readPicture(Buffer.from(TEST_PNG, 'base64'), { ollamaUrl, model });
  const secs = Math.round((Date.now() - started) / 100) / 10;
  const hits = ['4721', '35000'].filter(w => text.replace(/[ ,]/g, '').includes(w)).length;
  console.log(`  it read: "${text.replace(/\s+/g, ' ').slice(0, 120)}"  (${secs} s)`);
  report.push({ item: 'Test: read a picture', status: hits === 2 ? 'VERIFIED' : hits === 1 ? 'PARTIALLY VERIFIED' : 'FAILED', detail: `${hits} of 2 numbers read correctly in ${secs} s` });

  if (hits >= 1) {
    reg = readReg();
    let entry = reg.models.find(m => m.id === model);
    if (!entry) { entry = { id: model, provider: 'local', upstream: 'ollama' }; reg.models.push(entry); }
    Object.assign(entry, { status: 'verified_free', vision: true, tested: true, verifiedOn: entry.verifiedOn ?? today,
      evidence: `Runs on this PC through Ollama. Installed on ${today}; read a test picture correctly (${hits} of 2 numbers) in ${secs} s. No provider, no account, no network.`,
      limits: { requestsPerDay: null, note: 'No daily cap. Reads pictures: photos, scans, screenshots. Pictures are only ever read on this PC.' } });
    writeReg(reg);
    report.push({ item: 'Approved list', status: 'VERIFIED', detail: `${model} added as the picture-reading model` });
  }
} catch (err) { report.push({ item: 'Setup', status: 'FAILED', detail: err.message }); }
console.log('\n=== PICTURE-READING REPORT ===');
console.table(report);
console.log('If the test passed: reload the chat page to see the Picture button, and run  node tools\\docs-index.mjs "<your folder>"  to read scanned PDFs.');
