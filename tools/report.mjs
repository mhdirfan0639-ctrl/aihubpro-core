// Write a dated figures report from your indexed spreadsheets: row counts, totals, and totals per
// customer, salesperson, date and so on, worked out from every row on this PC. No model is involved,
// so the numbers are exact. Run it by hand, or let Windows run it daily (tools\schedule.mjs).
//   node tools/report.mjs      read every spreadsheet in your indexed folder and write the report
// The report is saved in D:\setup\aihubpro\reports and nothing is sent anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, defaultPaths } from '../src/config.mjs';
import { summarise } from '../src/tables.mjs';
import { extractFile } from '../src/extract.mjs';

const docsDir = path.join(defaultPaths().dataDir, 'docs');
const outDir = path.join(ROOT_DIR, 'reports');
const pad = n => String(n).padStart(2, '0');
try {
  const metaFile = path.join(docsDir, 'meta.json');
  if (!fs.existsSync(metaFile)) throw new Error('No documents have been indexed yet. Run: node tools\\docs-index.mjs "<your folder>"');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  if (!fs.existsSync(meta.folder)) throw new Error(`The indexed folder no longer exists: ${meta.folder}`);
  // Read the spreadsheets straight from the folder, so the report is always current and the search index is left alone.
  const tables = [];
  const walk = async dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('~$') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      if (!['.csv', '.xlsx', '.xlsm'].includes(path.extname(e.name).toLowerCase()) || fs.statSync(p).size > 60 * 1024 * 1024) continue;
      try { for (const sec of await extractFile(p)) if (sec.table?.rows.length) tables.push({ file: path.relative(meta.folder, p).split(path.sep).join('/'), where: sec.where, ...sec.table }); }
      catch (err) { console.log(`  skipped ${e.name}: ${String(err.message).slice(0, 100)}`); }
    }
  };
  await walk(meta.folder);
  if (!tables.length) throw new Error(`No spreadsheets (Excel or CSV) with data were found in ${meta.folder}, so there are no figures to report.`);
  const now = new Date();
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const lines = [`# Figures report, ${stamp}`, '', `Made on this PC at ${pad(now.getHours())}:${pad(now.getMinutes())} from ${meta.folder}. Every row of each spreadsheet was read; no AI model was involved, so these figures are exact for the files as they were at that time.`, ''];
  for (const t of tables) {
    lines.push(`## ${t.file} (${t.where})`, '');
    for (const l of summarise(t, '', { maxChars: 12000, maxGroups: 40 }).split('\n').slice(1)) lines.push(l.startsWith('  - ') ? l.slice(2) : (l ? l + '\n' : l));
    lines.push('');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `figures-${stamp}.md`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`Report written: ${file}\n${tables.length} spreadsheet(s), ${tables.reduce((n, t) => n + t.rows.length, 0).toLocaleString()} rows read.`);
} catch (err) { console.error(`\nProblem: ${err.message}`); process.exit(1); }
