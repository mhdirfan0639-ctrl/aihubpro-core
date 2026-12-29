// Turn documents into plain text, section by section, entirely on this PC.
// Word (.docx) and Excel (.xlsx) files are read directly (they are zip archives of XML).
// PDF needs the "unpdf" library from core\docs-lib; without it PDFs are skipped.
import { parseCsv } from './tables.mjs';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const KINDS = { '.pdf': 'pdf', '.xlsx': 'excel', '.xlsm': 'excel', '.csv': 'csv', '.docx': 'word', '.txt': 'text', '.md': 'text' };
const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');

/** Read the named entries of a zip archive. Returns a Map of name -> Buffer. */
export function readZip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (!wanted(name)) continue;
    if (usize > 200 * 1024 * 1024) throw new Error(`${name} is too large to read`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    out.set(name, method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: 220 * 1024 * 1024 }));
  }
  return out;
}

function docxSections(buf) {
  const xml = readZip(buf, n => n === 'word/document.xml').get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('no document text found');
  const paras = [];
  for (const p of xml.split(/<\/w:p>/)) {
    const text = decodeXml(p.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<[^>]+>/g, (_, t) => t ?? '')).trim();
    if (text) paras.push(text);
  }
  return [{ where: 'document', text: paras.join('\n') }];
}

// Excel stores dates as day numbers; the cell's number format says whether a number is a date.
const excelDate = n => { const d = new Date(Math.round((n - 25569) * 86400000)); return Number.isNaN(d.getTime()) ? String(n) : d.toISOString().slice(0, n % 1 ? 16 : 10).replace('T', ' '); };
function xlsxSections(buf) {
  const files = readZip(buf, n => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const text = n => files.get(n)?.toString('utf8') ?? '';
  const shared = [...text('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => decodeXml([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')));
  const custom = new Map([...text('xl/styles.xml').matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)].map(m => [Number(m[1]), m[2]]));
  const xfs = (/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(text('xl/styles.xml'))?.[1] ?? '').match(/<xf\b[^>]*>/g) ?? [];
  const isDate = xfs.map(x => { const id = Number(/numFmtId="(\d+)"/.exec(x)?.[1] ?? 0); return (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /[dmy]/i.test((custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]/g, '')); });
  const rels = new Map([...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map(m => [/Id="([^"]+)"/.exec(m[0])?.[1], /Target="([^"]+)"/.exec(m[0])?.[1]]));
  const sections = [];
  for (const s of text('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)) {
    const name = decodeXml(/name="([^"]*)"/.exec(s[0])?.[1] ?? 'Sheet');
    const target = rels.get(/r:id="([^"]+)"/.exec(s[0])?.[1]);
    const xml = target ? text('xl/' + target.replace(/^\/?xl\//, '').replace(/^\//, '')) : '';
    if (!xml) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /r="([A-Z]+)\d+"/.exec(c[1])?.[1]; const t = /t="([^"]+)"/.exec(c[1])?.[1]; const st = Number(/s="(\d+)"/.exec(c[1])?.[1] ?? -1);
        const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1];
        let val = '';
        if (t === 's') val = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') val = decodeXml([...(c[2] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(''));
        else if (v !== undefined) val = (t === undefined || t === 'n') && isDate[st] && /^\d+(\.\d+)?$/.test(v) ? excelDate(Number(v)) : decodeXml(v);
        let col = 0; for (const ch of ref ?? '') col = col * 26 + ch.charCodeAt(0) - 64;
        if (col) cells[col - 1] = String(val).trim();
      }
      if (cells.some(Boolean)) rows.push({ n: Number(/r="(\d+)"/.exec(r[0])?.[1] ?? rows.length + 1), cells });
    }
    if (!rows.length) continue;
    const head = rows[0].cells.map(h => h ?? '');
    const lines = rows.slice(1).map(r => `Row ${r.n}: ` + r.cells.map((v, i) => (v ? `${head[i] || 'Column ' + (i + 1)}=${v}` : '')).filter(Boolean).join('; '));
    const width = Math.max(head.length, ...rows.map(r => r.cells.length));
    const full = cells => Array.from({ length: width }, (_, i) => cells[i] ?? '');
    sections.push({ where: `sheet "${name}"`, text: `Columns: ${head.filter(Boolean).join(', ')}\n` + lines.join('\n'), rowLines: true,
      table: { columns: full(head), rows: rows.slice(1).map(r => full(r.cells)) } });
  }
  return sections;
}

let pdfLib;                                              // undefined = not tried, null = unavailable
async function loadPdfLib(libDir) {
  if (pdfLib !== undefined) return pdfLib;
  try { pdfLib = await import(pathToFileURL(createRequire(path.join(libDir, 'package.json')).resolve('unpdf')).href); }
  catch { pdfLib = null; }
  return pdfLib;
}
async function pdfSections(buf, libDir) {
  const lib = await loadPdfLib(libDir);
  if (!lib) throw new Error('PDF reader not installed (run: npm install --prefix D:\\setup\\aihubpro\\core\\docs-lib unpdf)');
  const doc = await lib.getDocumentProxy(new Uint8Array(buf));
  const { text } = await lib.extractText(doc, { mergePages: false });
  const pages = (Array.isArray(text) ? text : [text]).map((t, i) => ({ where: `page ${i + 1}`, text: String(t ?? '').trim() })).filter(s => s.text);
  if (!pages.length) throw new Error('no text found (probably a scanned document, which needs OCR)');
  return pages;
}

/** Extract a file into sections of { where, text }. Throws with a plain reason when it cannot. */
export async function extractFile(file, { libDir } = {}) {
  const kind = KINDS[path.extname(file).toLowerCase()];
  if (!kind) throw new Error('file type not supported');
  const buf = fs.readFileSync(file);
  if (kind === 'pdf') return pdfSections(buf, libDir);
  if (kind === 'word') return docxSections(buf);
  if (kind === 'excel') return xlsxSections(buf);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (text.includes('\u0000')) throw new Error('not a text file');
  if (kind === 'csv') {
    const grid = parseCsv(text);
    const width = Math.max(0, ...grid.map(r => r.length));
    const full = cells => Array.from({ length: width }, (_, i) => cells[i] ?? '');
    return [{ where: 'table', text, rowLines: true, table: grid.length > 1 ? { columns: full(grid[0]), rows: grid.slice(1).map(full) } : undefined }];
  }
  return [{ where: 'document', text, rowLines: false }];
}

/** Split sections into overlapping pieces of roughly `size` characters, breaking at line ends. */
export function chunkSections(sections, size = 1200, overlap = 150) {
  const chunks = [];
  for (const s of sections) {
    const lines = s.text.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim());
    const header = s.rowLines && lines.length ? lines[0] : null;      // repeat the column names on every piece of a table
    let cur = [], len = 0, part = 0;
    const flush = () => {
      if (!cur.length) return;
      part++;
      chunks.push({ where: s.where + (part > 1 || len >= size ? `, part ${part}` : ''), text: (header && cur[0] !== header ? header + '\n' : '') + cur.join('\n') });
      if (s.rowLines) { cur = []; len = 0; return; }
      const tail = cur.join('\n').slice(-overlap); cur = tail ? [tail] : []; len = tail.length;
    };
    for (let line of lines) {
      while (line.length > size) { cur.push(line.slice(0, size)); len += size; flush(); line = line.slice(size); }
      if (len + line.length > size && len > overlap) flush();
      cur.push(line); len += line.length + 1;
    }
    if (len > (s.rowLines ? 0 : overlap) || part === 0) flush();
  }
  return chunks;
}
