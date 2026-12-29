import fs from 'node:fs';
import path from 'node:path';

/** Append-only usage ledger (one JSON object per line) plus the blocked-route list. */
export class Ledger {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.ledgerFile = path.join(dataDir, 'ledger.jsonl');
    this.blockedFile = path.join(dataDir, 'blocked.json');
  }

  record(row) {
    fs.appendFileSync(this.ledgerFile, JSON.stringify(row) + '\n', 'utf8');
  }

  rows() {
    if (!fs.existsSync(this.ledgerFile)) return [];
    return fs.readFileSync(this.ledgerFile, 'utf8').split('\n').filter(Boolean).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  }

  blocked() {
    if (!fs.existsSync(this.blockedFile)) return new Set();
    try {
      return new Set(Object.keys(JSON.parse(fs.readFileSync(this.blockedFile, 'utf8'))));
    } catch {
      // An unreadable block list must not silently unblock everything.
      throw new Error(`Cannot read ${this.blockedFile}. Fix or delete it deliberately.`);
    }
  }

  block(modelId, reason) {
    let current = {};
    if (fs.existsSync(this.blockedFile)) current = JSON.parse(fs.readFileSync(this.blockedFile, 'utf8'));
    current[modelId] = { reason, at: new Date().toISOString() };
    fs.writeFileSync(this.blockedFile, JSON.stringify(current, null, 2), 'utf8');
  }

  /** Per-model counts since a moment in time, for the usage page. Only requests that went through the core are known. */
  since(sinceMs) {
    const byModel = {};
    for (const r of this.rows()) {
      if (Date.parse(r.ts) < sinceMs || !r.model) continue;
      const m = (byModel[r.model] ??= { sent: 0, answered: 0, refused: 0, limited: 0, failed: 0, tokens: 0, tokensUnreported: 0, lastAt: null });
      if (r.outcome === 'denied') m.refused += 1;
      else {
        m.sent += 1;
        if (r.outcome === 'success') {
          m.answered += 1;
          if (r.usage?.source === 'provider') m.tokens += r.usage.total ?? 0; else m.tokensUnreported += 1;
        } else if (r.outcome === 'quota_exhausted') m.limited += 1;
        else m.failed += 1;
      }
      m.lastAt = r.ts;
    }
    return byModel;
  }

  /**
   * Month-to-date totals per provider, for the usage page. `providerOf(row)` names the provider of a row.
   * Token figures are provider-reported only; answers without them are counted under tokensUnreported.
   */
  byProvider(sinceMs, providerOf) {
    const out = {};
    for (const r of this.rows()) {
      if (Date.parse(r.ts) < sinceMs || !r.model || r.outcome === 'denied') continue;
      const p = (out[providerOf(r)] ??= { sent: 0, answered: 0, limited: 0, failed: 0, tokens: 0, input: 0, output: 0, tokensUnreported: 0, days: new Set() });
      p.sent += 1;
      if (r.outcome === 'success') {
        p.answered += 1;
        p.days.add(String(r.ts).slice(0, 10));
        if (r.usage?.source === 'provider') { p.tokens += r.usage.total ?? 0; p.input += r.usage.input ?? 0; p.output += r.usage.output ?? 0; }
        else if (r.route === 'chat.completions') p.tokensUnreported += 1;
      } else if (r.outcome === 'quota_exhausted') p.limited += 1;
      else p.failed += 1;
    }
    for (const p of Object.values(out)) p.days = p.days.size;
    return out;
  }

  /** Totals by model and outcome. Provider-reported tokens only; requests without them are counted separately. */
  summary(sinceMs = 0) {
    const byModel = {};
    for (const r of this.rows()) {
      if (Date.parse(r.ts) < sinceMs) continue;
      const k = r.model ?? '(none)';
      const m = (byModel[k] ??= { requests: 0, outcomes: {}, providerReported: { requests: 0, input: 0, output: 0, total: 0 }, usageNotReported: 0 });
      m.requests += 1;
      m.outcomes[r.outcome] = (m.outcomes[r.outcome] ?? 0) + 1;
      if (r.usage?.source === 'provider') {
        m.providerReported.requests += 1;
        m.providerReported.input += r.usage.input ?? 0;
        m.providerReported.output += r.usage.output ?? 0;
        m.providerReported.total += r.usage.total ?? 0;
      } else if (r.outcome === 'success') {
        m.usageNotReported += 1;
      }
    }
    return byModel;
  }
}
