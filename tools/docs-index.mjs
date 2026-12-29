// Build the search index for "ask about your own files". Everything happens on this PC: files are
// read (never changed), split into pieces, and saved under data\core\docs. Run it again whenever
// the folder's contents change.
//   node tools/docs-index.mjs <folder>              index every supported file in the folder and its subfolders
//   node tools/docs-index.mjs <folder> --no-embed   keyword search only (skips the meaning-based part)
//   node tools/docs-index.mjs --remove              delete the index (your documents are not touched)
//   node tools/docs-index.mjs <folder> --no-ocr     skip scanned PDFs and pictures (reading them is slow)
// Supported: PDF, Excel (.xlsx, .xlsm, .csv), Word (.docx), text (.txt, .md). With the picture-reading
// model installed (tools\vision-setup.mjs), scanned PDFs and pictures (.png, .jpg) are read too.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, CORE_DIR, defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { KINDS, extractFile, chunkSections } from '../src/extract.mjs';
import { IMAGE_EXT, visionModelId, canRenderPdf, ocrFile } from '../src/ocr.mjs';
import { validateRegistry } from '../src/registry.mjs';

const paths = defaultPaths();
const indexDir = path.join(paths.dataDir, 'docs');
const libDir = path.join(CORE_DIR, 'docs-lib');
const args = process.argv.slice(2);
const EMBED_MODEL = 'nomic-embed-text';
const MAX_FILE = 60 * 1024 * 1024, MAX_CHUNKS = 30000;

try {
  if (args.includes('--remove')) { fs.rmSync(indexDir, { recursive: true, force: true }); console.log('The index was deleted. Your documents were not touched.'); process.exit(0); }
  const folderArg = args.find(a => !a.startsWith('--'));
  if (!folderArg) throw new Error('Say which folder to index, for example:  node tools\\docs-index.mjs "D:\\Rotex\\Documents"');
  const folder = path.resolve(folderArg);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder.`);
  const rel = path.relative(ROOT_DIR, folder);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw new Error('Do not index the AIHubPro folder itself: it holds your keys. Choose a documents folder elsewhere.');

  // Scanned pages and pictures can be read when the picture-reading model is installed.
  const ollamaUrl = ((() => { try { return readEnvFile(paths.secretsFile).OLLAMA_URL; } catch { return null; } })() ?? process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
  let vision = null;
  if (!args.includes('--no-ocr')) { try { vision = visionModelId(validateRegistry(JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^\uFEFF/, '')))); } catch { vision = null; } }
  const pdfOcr = vision ? await canRenderPdf(libDir) : false;
  let ocrPages = 0; const MAX_OCR_PAGES = 400;

  const files = [], skipped = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('~$') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (KINDS[path.extname(e.name).toLowerCase()] || (vision && IMAGE_EXT.has(path.extname(e.name).toLowerCase()))) files.push(p);
    }
  })(folder);
  if (!files.length) throw new Error(`No supported files found in ${folder}.`);
  console.log(`Reading ${files.length} file(s) from ${folder}\n`);

  const chunks = [], perFile = [], counts = {}, tables = [];
  let scanned = 0;
  for (const [i, file] of files.entries()) {
    const name = path.relative(folder, file).split(path.sep).join('/');
    process.stdout.write(`\r  ${i + 1} of ${files.length}: ${name.slice(-60).padEnd(60)}`);
    try {
      if (fs.statSync(file).size > MAX_FILE) throw new Error('larger than 60 MB');
      const ext = path.extname(file).toLowerCase();
      const scan = async why => {
        if (!vision || (ext === '.pdf' && !pdfOcr)) throw new Error(why);
        if (ocrPages >= MAX_OCR_PAGES) throw new Error(`scanned; the limit of ${MAX_OCR_PAGES} scanned pages per run was reached`);
        const secs = await ocrFile(file, { libDir, ollamaUrl, model: vision, maxPages: Math.min(60, MAX_OCR_PAGES - ocrPages),
          onPage: (n, of) => process.stdout.write(`\r  ${i + 1} of ${files.length}: reading scanned page ${n} of ${of} of ${name.slice(-40)}`.padEnd(100)) });
        ocrPages += secs.filter(x => x.where !== 'note').length; scanned += 1;
        return secs;
      };
      let sections;
      if (IMAGE_EXT.has(ext)) sections = await scan('picture');
      else {
        try { sections = await extractFile(file, { libDir }); }
        catch (err) { if (ext === '.pdf' && /no text found/.test(err.message)) sections = await scan(err.message); else throw err; }
      }
      for (const sec of sections) {
        // A structured copy of each spreadsheet, so totals and counts can be worked out exactly from every row.
        if (sec.table && sec.table.rows.length && sec.table.rows.length * sec.table.columns.length <= 600000) tables.push({ file: name, where: sec.where, columns: sec.table.columns, rows: sec.table.rows });
      }
      const parts = chunkSections(sections);
      if (!parts.length) throw new Error('no text found');
      for (const p of parts) chunks.push({ file: name, where: p.where, text: p.text });
      const kind = KINDS[path.extname(file).toLowerCase()] ?? 'picture';
      counts[kind] = (counts[kind] ?? 0) + 1;
      perFile.push({ path: name, kind, chunks: parts.length });
    } catch (err) { skipped.push({ file: name, reason: String(err.message).slice(0, 110) }); }
    if (chunks.length > MAX_CHUNKS) throw new Error(`This folder produces more than ${MAX_CHUNKS} pieces, which is too many for now. Index a smaller folder.`);
  }
  process.stdout.write('\r' + ' '.repeat(90) + '\r');
  if (!chunks.length) { if (skipped.length) console.table(skipped); throw new Error('Nothing could be read from that folder.'); }

  // Meaning-based search: turn each piece into numbers with a small local model, if it is installed.
  let vectors = null, dims = 0, embedNote = 'keyword search only';
  if (!args.includes('--no-embed')) {
    const ollama = ((() => { try { return readEnvFile(paths.secretsFile).OLLAMA_URL; } catch { return null; } })() ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
    try {
      const tags = await (await fetch(`${ollama}/api/tags`, { signal: AbortSignal.timeout(4000) })).json();
      if (!(tags.models ?? []).some(m => String(m.name).startsWith(EMBED_MODEL))) throw new Error(`the ${EMBED_MODEL} model is not installed (ollama pull ${EMBED_MODEL})`);
      const all = [];
      for (let i = 0; i < chunks.length; i += 16) {
        process.stdout.write(`\r  preparing meaning-based search: ${Math.min(i + 16, chunks.length)} of ${chunks.length}      `);
        const res = await fetch(`${ollama}/api/embed`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: EMBED_MODEL, input: chunks.slice(i, i + 16).map(c => 'search_document: ' + c.text.slice(0, 6000)) }), signal: AbortSignal.timeout(180000) });
        if (!res.ok) throw new Error(`Ollama answered ${res.status}`);
        const j = await res.json();
        if (!Array.isArray(j.embeddings) || j.embeddings.length !== Math.min(16, chunks.length - i)) throw new Error('unexpected answer from Ollama');
        all.push(...j.embeddings);
      }
      process.stdout.write('\r' + ' '.repeat(70) + '\r');
      dims = all[0].length; vectors = new Float32Array(all.length * dims);
      all.forEach((v, r) => vectors.set(v, r * dims));
      embedNote = `keyword and meaning-based search (${EMBED_MODEL})`;
    } catch (err) { process.stdout.write('\r' + ' '.repeat(70) + '\r'); embedNote = `keyword search only (${err.message})`; vectors = null; }
  }

  fs.rmSync(indexDir, { recursive: true, force: true });
  fs.mkdirSync(indexDir, { recursive: true });
  fs.writeFileSync(path.join(indexDir, 'chunks.jsonl'), chunks.map(c => JSON.stringify(c)).join('\n') + '\n');
  if (vectors) fs.writeFileSync(path.join(indexDir, 'vectors.bin'), Buffer.from(vectors.buffer));
  fs.writeFileSync(path.join(indexDir, 'tables.jsonl'), tables.map(t => JSON.stringify(t)).join('\n') + (tables.length ? '\n' : ''));
  fs.writeFileSync(path.join(indexDir, 'meta.json'), JSON.stringify({ folder, builtAt: new Date().toISOString(), files: perFile, embedModel: vectors ? EMBED_MODEL : null, dims }, null, 2));

  console.log('=== FILES REPORT ===');
  console.table([{ files_read: perFile.length, ...counts, ...(scanned ? { scanned_files: scanned, scanned_pages: ocrPages } : {}), skipped: skipped.length, pieces: chunks.length, search: embedNote }]);
  if (skipped.length) { console.log('Skipped:'); console.table(skipped.slice(0, 40)); if (skipped.length > 40) console.log(`  ...and ${skipped.length - 40} more`); }
  console.log(`Index saved in ${indexDir}. Your documents were only read, not changed.`);
  console.log('In the chat page click "Files: off" to switch it on. Only the model on this PC is used for file questions.');
} catch (err) {
  console.error(`\nProblem: ${err.message}`);
  process.exit(1);
}
