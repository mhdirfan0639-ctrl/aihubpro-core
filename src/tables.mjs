// Exact figures from whole spreadsheets. The search only shows the model a few excerpts, so totals
// and counts would be guesses; this module reads every row and does the arithmetic itself, on this PC.
import fs from 'node:fs';
import path from 'node:path';

/** Split CSV text into rows of cells, honouring quotes. */
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c.trim())) rows.push(row.map(c => c.trim()));
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some(c => c.trim())) rows.push(row.map(c => c.trim()));
  return rows;
}
/** "1,25,000.50", "Rs. 4,000", "(250)" -> a number, or null when the text is not a plain amount. */
export function parseNumber(v) {
  let s = String(v ?? '').trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/^(rs\.?|inr|₹|\$)\s*/i, '').replace(/\s*(cr|dr)\.?$/i, '').replace(/,/g, '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
const ID_NAME = /(^|[^a-z])(id|no|num|number|code|phone|mobile|pin|pincode|gst|gstin|pan|invoice|voucher|ref|serial|sr|sl|year)([^a-z]|$)/i;
const COMMON = new Set(['total', 'totals', 'amount', 'amounts', 'count', 'average', 'receipt', 'receipts', 'report', 'reports', 'customer', 'customers', 'every', 'which', 'where', 'there', 'their', 'about', 'please', 'which', 'outstanding', 'between', 'number', 'value', 'values', 'listed', 'whole', 'sales', 'month', 'today', 'during', 'given', 'show', 'shown', 'bills', 'invoice', 'invoices', 'payment', 'payments', 'collected', 'collection', 'received', 'summary', 'summarise', 'summarize', 'details']);
const fmt = n => (Number.isInteger(n) ? n : Math.round(n * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Work out which columns hold amounts and which hold a small set of labels. */
export function analyse(table) {
  const numeric = [], labels = [], text = [];
  table.columns.forEach((name, c) => {
    const vals = table.rows.map(r => r[c] ?? '').filter(v => v !== '');
    if (!vals.length) return;
    const nums = vals.map(parseNumber);
    const share = nums.filter(n => n !== null).length / vals.length;
    if (share >= 0.9) {
      const ints = nums.every(n => n === null || Number.isInteger(n));
      const distinct = new Set(vals).size;
      const idLike = ID_NAME.test(name) || (ints && distinct === vals.length && vals.length > 15 && Math.max(...nums.filter(n => n !== null).map(n => String(Math.abs(n)).length)) >= 7);
      if (!idLike) numeric.push(c);
      return;
    }
    text.push(c);
    const distinct = new Set(vals.map(v => v.toLowerCase())).size;
    if (distinct >= 2 && distinct <= Math.max(60, vals.length * 0.6) && distinct < vals.length) labels.push(c);
  });
  return { numeric, labels, text };
}
const sumOf = (rows, c) => { let s = 0, n = 0, min = Infinity, max = -Infinity; for (const r of rows) { const v = parseNumber(r[c]); if (v === null) continue; s += v; n++; if (v < min) min = v; if (v > max) max = v; } return { s, n, min, max }; };

/**
 * Exact facts about one table, as plain text for the model and for the user to read.
 * Always: row count and totals. If the question names a value found in the table (a customer, a
 * branch, a date), every matching row is counted and totalled too.
 */
export function summarise(table, question, { maxChars = 3500, maxGroups = 25, maxRows = 40 } = {}) {
  const { numeric, labels, text: textCols } = analyse(table);
  const col = c => table.columns[c] || `Column ${c + 1}`;
  const out = [`File: ${table.file} (${table.where}) — ${table.rows.length.toLocaleString('en-IN')} data rows, read in full.`];
  for (const c of numeric.slice(0, 8)) {
    const { s, n, min, max } = sumOf(table.rows, c);
    if (n) out.push(`Total of "${col(c)}": ${fmt(s)} over ${n.toLocaleString('en-IN')} rows (smallest ${fmt(min)}, largest ${fmt(max)}, average ${fmt(s / n)}).`);
  }
  // Rows that mention something the question names.
  const q = ' ' + norm(question) + ' ';
  const matches = [];
  if (q.trim().length > 2) {
    const seen = new Set();
    table.columns.forEach((_, c) => {
      for (const r of table.rows) {
        const v = r[c]; if (!v || v.length < 3 || parseNumber(v) !== null && v.length < 6) continue;
        const key = c + '|' + v.toLowerCase(); if (seen.has(key)) continue;
        const n = norm(v);
        if (n.length >= 3 && q.includes(' ' + n + ' ')) { seen.add(key); matches.push({ c, v, n }); }
      }
    });
    matches.sort((a, b) => b.n.length - a.n.length);
    // No whole value named? Try a distinctive word from the question that appears inside a few values
    // of one column ("balaji" for "Sri Balaji Motors").
    if (!matches.length) {
      const words = [...new Set(q.trim().split(' ').filter(w => w.length >= 5 && !COMMON.has(w) && !table.columns.some(c => norm(c).split(' ').includes(w))))];
      for (const w of words) {
        for (const c of textCols) {
          const distinct = [...new Set(table.rows.map(r => r[c]).filter(Boolean))];
          const hit = distinct.filter(v => (' ' + norm(v) + ' ').includes(' ' + w + ' '));
          if (hit.length && hit.length <= Math.max(1, distinct.length * 0.2)) { matches.push({ c, v: hit.length === 1 ? hit[0] : `…${w}…`, n: w, contains: true }); break; }
        }
        if (matches.length >= 2) break;
      }
    }
  }
  for (const m of matches.slice(0, 3)) {
    const rows = table.rows.filter(r => (m.contains ? (' ' + norm(r[m.c]) + ' ').includes(' ' + m.n + ' ') : norm(r[m.c]) === m.n));
    const sums = numeric.slice(0, 5).map(c => { const { s, n } = sumOf(rows, c); return n ? `"${col(c)}" ${fmt(s)}` : null; }).filter(Boolean);
    out.push(`Rows where "${col(m.c)}" ${m.contains && m.v.startsWith('…') ? 'contains' : 'is'} "${m.contains && m.v.startsWith('…') ? m.n : m.v}": ${rows.length.toLocaleString('en-IN')}${sums.length ? '; totals: ' + sums.join(', ') : ''}.`);
    for (const r of rows.slice(0, maxRows)) out.push('  - ' + r.map((v, i) => (v ? `${col(i)}=${v}` : '')).filter(Boolean).join('; '));
    if (rows.length > maxRows) out.push(`  (${rows.length - maxRows} more matching rows are not listed; the count and totals above include them.)`);
  }
  // Totals for each value of the label columns (by customer, by branch, by salesperson...).
  const mentioned = c => q.includes(' ' + norm(col(c)) + ' ');
  const order = [...labels].sort((a, b) => Number(mentioned(b)) - Number(mentioned(a)));
  for (const c of order.slice(0, 3)) {
    const groups = new Map();
    for (const r of table.rows) { const k = r[c] || '(blank)'; let g = groups.get(k); if (!g) groups.set(k, g = []); g.push(r); }
    const main = numeric[0];
    const list = [...groups].map(([k, rows]) => ({ k, n: rows.length, s: main === undefined ? null : sumOf(rows, main).s }))
      .sort((a, b) => (b.s ?? b.n) - (a.s ?? a.n));
    out.push(`By "${col(c)}" (${list.length} different values${list.length > maxGroups ? `, top ${maxGroups} shown` : ''})${main === undefined ? '' : `, total of "${col(main)}"`}:`);
    for (const g of list.slice(0, maxGroups)) out.push(`  - ${g.k}: ${g.n} row${g.n === 1 ? '' : 's'}${g.s === null ? '' : ', ' + fmt(g.s)}`);
    if (out.join('\n').length > maxChars) break;
  }
  let text = out.join('\n');
  if (text.length > maxChars) text = text.slice(0, text.lastIndexOf('\n', maxChars)) + '\n(more figures were left out to keep this short)';
  return text;
}

/** The structured copies of indexed spreadsheets, written by tools/docs-index.mjs. */
export class TableStore {
  constructor(dir) { this.dir = dir; this.loadedAt = -1; this.tables = []; }
  load() {
    const file = path.join(this.dir, 'tables.jsonl');
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { this.tables = []; this.loadedAt = -1; return; }
    if (mtime === this.loadedAt) return;
    try { this.tables = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); this.loadedAt = mtime; }
    catch { this.tables = []; this.loadedAt = -1; }
  }
  /** Exact figures for the tables in the given files (or all tables when there are only a few). */
  figures(question, files, { maxTables = 3 } = {}) {
    this.load();
    if (!this.tables.length) return [];
    const wanted = new Set(files);
    let pick = this.tables.filter(t => wanted.has(t.file));
    if (!pick.length && this.tables.length <= maxTables) pick = this.tables;
    return pick.slice(0, maxTables).map(t => ({ file: t.file, where: t.where, rows: t.rows.length, text: summarise(t, question) }));
  }
}
