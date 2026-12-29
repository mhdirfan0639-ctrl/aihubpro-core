// Keeps the "ask about your own files" index up to date without a command. Every few minutes the core looks at the
// indexed folder; when files were added, changed or removed, and the folder has stopped changing, it runs the same
// indexer as tools\docs-index.mjs. Files are only read, never changed. Everything stays on this PC.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const MAX_FILES = 20000;

/** A fingerprint of the folder: every file's path, size and time of last change. Returns null if it cannot be read. */
export function folderSignature(folder) {
  const rows = [];
  try {
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.name.startsWith('~$') || e.name === 'node_modules') continue;   // the same files the indexer ignores
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) { const st = fs.statSync(p); rows.push(`${path.relative(folder, p)}|${st.size}|${Math.round(st.mtimeMs)}`); }
        if (rows.length > MAX_FILES) throw new Error('too many files');
      }
    })(folder);
  } catch { return null; }
  return { files: rows.length, hash: crypto.createHash('sha256').update(rows.sort().join('\n')).digest('hex') };
}

export class DocsWatcher {
  /**
   * @param {object} d  indexDir (data\core\docs), indexer (path of tools\docs-index.mjs), nodeExe, busy () -> true while
   *                    the PC should be left alone, log (text), run (folder) -> Promise<{ok, detail}> (replaced in tests)
   */
  constructor(d) {
    Object.assign(this, d);
    this.stateFile = path.join(this.indexDir, 'watch.json');
    this.running = false; this.pending = null; this.last = null;
    this.run ??= folder => new Promise(resolve => {
      const child = spawn(this.nodeExe ?? process.execPath, [this.indexer, folder], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let tail = '';
      const keep = c => { tail = (tail + c.toString()).slice(-600); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      child.on('error', err => resolve({ ok: false, detail: err.message }));
      child.on('close', code => resolve({ ok: code === 0, detail: tail.replace(/\r/g, '\n').split('\n').map(l => l.trim()).filter(Boolean).slice(-2).join(' ') }));
    });
  }

  meta() { try { return JSON.parse(fs.readFileSync(path.join(this.indexDir, 'meta.json'), 'utf8')); } catch { return null; } }
  state() { try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return null; } }
  status() { return { running: this.running, last: this.last }; }

  /** Called every few minutes. Returns what it did: 'no-index' | 'unreadable' | 'baseline' | 'unchanged' | 'settling' | 'busy' | 'indexed' | 'failed'. */
  async check() {
    if (this.running) return 'busy';
    const meta = this.meta();
    if (!meta?.folder) return 'no-index';              // nothing was ever indexed: the first index is the owner's decision
    const sig = folderSignature(meta.folder);
    if (!sig) return 'unreadable';                      // folder missing or on an unplugged drive: keep the existing index
    const st = this.state();
    if (!st || st.folder !== meta.folder || st.builtAt !== meta.builtAt) {
      // First look since this index was built (by hand or by us): what is in the folder now is what the index covers.
      // If something changed after it was built, the difference shows up as a newer file time below.
      const newer = this.changedSince(meta.folder, Date.parse(meta.builtAt));
      if (!newer) { this.save({ folder: meta.folder, builtAt: meta.builtAt, hash: sig.hash }); this.pending = null; return 'baseline'; }
    } else if (st.hash === sig.hash) { this.pending = null; return 'unchanged'; }
    // Changed. Wait until two looks in a row see the same folder, so a file still being copied is not indexed half-written.
    if (this.pending !== sig.hash) { this.pending = sig.hash; return 'settling'; }
    if (this.busy?.()) return 'busy';
    this.running = true;
    try {
      this.log?.(`Your documents changed (${sig.files} files in ${meta.folder}); updating the index…`);
      const out = await this.run(meta.folder);
      const after = this.meta();
      this.last = { at: new Date().toISOString(), ok: out.ok, detail: out.detail };
      // Remember this folder state either way, so a folder the indexer cannot read is not retried every few minutes.
      this.save({ folder: meta.folder, builtAt: after?.builtAt ?? meta.builtAt, hash: sig.hash });
      this.pending = null;
      this.log?.(out.ok ? 'The document index is up to date.' : `The document index could not be updated; the previous index is still in use. ${out.detail}`);
      return out.ok ? 'indexed' : 'failed';
    } finally { this.running = false; }
  }

  changedSince(folder, sinceMs) {
    if (!Number.isFinite(sinceMs)) return true;
    let found = false;
    try {
      (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (found || e.name.startsWith('.') || e.name.startsWith('~$') || e.name === 'node_modules') continue;
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.isFile() && fs.statSync(p).mtimeMs > sinceMs) found = true;
        }
      })(folder);
    } catch { return false; }
    return found;
  }
  save(s) { try { fs.mkdirSync(this.indexDir, { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(s)); } catch { /* checked again next time */ } }
}
