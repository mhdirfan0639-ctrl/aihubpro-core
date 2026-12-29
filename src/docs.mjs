// Search over the user's own documents, on this PC only. The index is built by tools/docs-index.mjs.
// Keyword search (BM25) always works; if the index also holds embeddings, meaning-based search is
// blended in. Every excerpt carries a mark, and the core refuses to send marked text to any cloud model.
import fs from 'node:fs';
import path from 'node:path';

export const LOCAL_ONLY_MARK = '[AIHUBPRO-LOCAL-ONLY]';
export const tokenize = s => (String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(t => t.length > 1 || /\d/.test(t));

/** True if any message in a chat request carries the local-only mark. */
export function carriesLocalOnly(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some(m => {
    const c = m?.content;
    if (typeof c === 'string') return c.includes(LOCAL_ONLY_MARK);
    return Array.isArray(c) && c.some(p => typeof p?.text === 'string' && p.text.includes(LOCAL_ONLY_MARK));
  });
}

export class DocsIndex {
  constructor(dir) { this.dir = dir; this.loadedAt = 0; this.meta = null; }
  status() {
    this.load();
    if (!this.meta) return { ready: false };
    return { ready: true, folder: this.meta.folder, files: this.meta.files.length, chunks: this.chunks.length, builtAt: this.meta.builtAt, semantic: Boolean(this.vectors), embedModel: this.meta.embedModel ?? null };
  }
  load() {
    const metaFile = path.join(this.dir, 'meta.json');
    let mtime = 0;
    try { mtime = fs.statSync(metaFile).mtimeMs; } catch { this.meta = null; this.loadedAt = 0; return; }
    if (mtime === this.loadedAt) return;
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const chunks = fs.readFileSync(path.join(this.dir, 'chunks.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      let vectors = null;
      const vfile = path.join(this.dir, 'vectors.bin');
      if (meta.embedModel && meta.dims && fs.existsSync(vfile)) {
        const b = fs.readFileSync(vfile);
        if (b.length === chunks.length * meta.dims * 4) vectors = new Float32Array(b.buffer, b.byteOffset, chunks.length * meta.dims);
      }
      // Keyword index: for each word, which chunks contain it and how often.
      const postings = new Map(); const lengths = new Float32Array(chunks.length); let total = 0;
      chunks.forEach((c, i) => {
        const tf = new Map();
        const toks = tokenize(c.file + ' ' + c.text);
        for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
        lengths[i] = toks.length; total += toks.length;
        for (const [t, n] of tf) { let p = postings.get(t); if (!p) postings.set(t, p = []); p.push(i, n); }
      });
      Object.assign(this, { meta, chunks, vectors, postings, lengths, avgLen: total / Math.max(1, chunks.length), loadedAt: mtime });
    } catch { this.meta = null; this.loadedAt = 0; }
  }
  keyword(query, limit) {
    const scores = new Map(); const N = this.chunks.length; const k1 = 1.4, b = 0.75;
    for (const t of new Set(tokenize(query))) {
      const p = this.postings.get(t); if (!p) continue;
      const idf = Math.log(1 + (N - p.length / 2 + 0.5) / (p.length / 2 + 0.5));
      for (let i = 0; i < p.length; i += 2) {
        const d = p[i], tf = p[i + 1];
        scores.set(d, (scores.get(d) ?? 0) + idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * this.lengths[d] / this.avgLen)));
      }
    }
    return [...scores].sort((a, b2) => b2[1] - a[1]).slice(0, limit).map(([d]) => d);
  }
  semantic(qvec, limit) {
    const dims = this.meta.dims; if (!this.vectors || qvec.length !== dims) return [];
    let qn = 0; for (const x of qvec) qn += x * x; qn = Math.sqrt(qn) || 1;
    const scored = [];
    for (let d = 0; d < this.chunks.length; d++) {
      let dot = 0, n = 0; const o = d * dims;
      for (let j = 0; j < dims; j++) { const v = this.vectors[o + j]; dot += v * qvec[j]; n += v * v; }
      scored.push([d, dot / (qn * (Math.sqrt(n) || 1))]);
    }
    return scored.sort((a, b) => b[1] - a[1]).slice(0, limit).map(([d]) => d);
  }
  /** @param {string} query @param {{k?: number, embed?: (text: string) => Promise<number[]|null>}} o */
  async search(query, { k = 8, embed } = {}) {
    this.load();
    if (!this.meta) return { results: [], semantic: false };
    const lists = [this.keyword(query, 40)];
    let usedSemantic = false;
    if (this.vectors && embed) {
      const qvec = await embed(query).catch(() => null);
      if (qvec) { lists.push(this.semantic(qvec, 40)); usedSemantic = true; }
    }
    const fused = new Map();                                        // reciprocal-rank fusion of the two lists
    for (const list of lists) list.forEach((d, rank) => fused.set(d, (fused.get(d) ?? 0) + 1 / (60 + rank)));
    const top = [...fused].sort((a, b) => b[1] - a[1]).slice(0, k).map(([d]) => this.chunks[d]);
    return { semantic: usedSemantic, results: top.map((c, i) => ({ n: i + 1, file: c.file, where: c.where, text: `${LOCAL_ONLY_MARK} ${c.text}` })) };
  }
}
