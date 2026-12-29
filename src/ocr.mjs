// Reading scanned pages and pictures on this PC: each page is turned into a picture and read by the
// local picture-reading model through Ollama. Nothing is sent anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const PROMPT = 'Copy out all the text in this picture exactly as written, top to bottom, keeping each line on its own line. Write tables row by row with " | " between the cells. Do not describe the picture, do not add comments, and do not guess text you cannot read: write [unclear] instead.';

/** The id of the approved picture-reading model on this PC, or null. */
export function visionModelId(registry) {
  return registry.models.find(m => m.vision === true && m.upstream === 'ollama' && m.status === 'verified_free')?.id ?? null;
}
/** Read one picture (PNG or JPEG bytes) into text. */
export async function readPicture(buf, { ollamaUrl, model, fetchImpl = fetch, timeoutMs = 300000 }) {
  const res = await fetchImpl(`${ollamaUrl}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ model, stream: false, options: { temperature: 0 }, messages: [{ role: 'user', content: PROMPT, images: [Buffer.from(buf).toString('base64')] }] }) });
  if (!res.ok) throw new Error(`the picture-reading model answered ${res.status}`);
  const j = await res.json();
  return String(j?.message?.content ?? '').replace(/^```\w*\n?|```$/g, '').trim();
}
let libs;
async function loadLibs(libDir) {
  if (libs !== undefined) return libs;
  try {
    const req = createRequire(path.join(libDir, 'package.json'));
    const unpdf = await import(pathToFileURL(req.resolve('unpdf')).href);
    const canvasEntry = pathToFileURL(req.resolve('@napi-rs/canvas')).href;
    libs = { unpdf, canvasImport: () => import(canvasEntry) };
  } catch { libs = null; }
  return libs;
}
/** True when scanned PDFs can be turned into pictures here. */
export async function canRenderPdf(libDir) { return Boolean(await loadLibs(libDir)); }
/** Turn a scanned file into sections of text, one per page. `onPage` is called before each page. */
export async function ocrFile(file, { libDir, ollamaUrl, model, fetchImpl, maxPages = 60, onPage } = {}) {
  const ext = path.extname(file).toLowerCase();
  const buf = fs.readFileSync(file);
  if (IMAGE_EXT.has(ext)) {
    onPage?.(1, 1);
    const text = await readPicture(buf, { ollamaUrl, model, fetchImpl });
    if (!text) throw new Error('no text could be read from the picture');
    return [{ where: 'picture (read on this PC)', text }];
  }
  const l = await loadLibs(libDir);
  if (!l) throw new Error('scanned PDF: the page-picture library is not installed (run: node tools\\vision-setup.mjs)');
  const doc = await l.unpdf.getDocumentProxy(new Uint8Array(buf));
  const total = doc.numPages, pages = Math.min(total, maxPages), out = [];
  for (let n = 1; n <= pages; n++) {
    onPage?.(n, pages);
    const png = await l.unpdf.renderPageAsImage(doc, n, { canvasImport: l.canvasImport, scale: 2 });
    const text = await readPicture(Buffer.from(png), { ollamaUrl, model, fetchImpl });
    if (text) out.push({ where: `page ${n} (scanned, read on this PC)`, text });
  }
  if (!out.length) throw new Error('no text could be read from the scanned pages');
  if (total > pages) out.push({ where: 'note', text: `Only the first ${pages} of ${total} scanned pages were read.` });
  return out;
}
