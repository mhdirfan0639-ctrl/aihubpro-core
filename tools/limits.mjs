// Record the real free limits you read in each provider's own console, so the chat page and the
// Usage page stop showing estimates. You type numbers; this tool never contacts a provider and
// never asks for a key. Press Enter on any question to skip it and keep the current figure.
//   node tools/limits.mjs          go through every provider
//   node tools/limits.mjs groq     one provider only
import fs from 'node:fs';
import readline from 'node:readline';
import { defaultPaths } from '../src/config.mjs';
import { validateRegistry } from '../src/registry.mjs';

const WHERE = {
  google: ['Google AI Studio', 'https://aistudio.google.com  ->  Dashboard  ->  Rate limit (or "Usage and limits"), with your Free tier project selected', 'For each model below, type its "Requests per day" (RPD) figure.'],
  groq: ['Groq', 'https://console.groq.com/settings/limits', 'For each model below, type its "Requests per Day" figure.'],
  cloudflare: ['Cloudflare Workers AI', 'https://dash.cloudflare.com  ->  AI  ->  Workers AI (the usage panel shows "Neurons" used out of a daily total)', 'One figure covers every Cloudflare model.'],
  nvidia: ['NVIDIA', 'https://build.nvidia.com  ->  your profile menu  ->  API Keys or account page', 'NVIDIA may show a rate per minute, remaining credits, or neither.'],
  openrouter: ['OpenRouter', 'https://openrouter.ai/settings/credits and https://openrouter.ai/docs (free model limits)', 'One daily figure covers every free OpenRouter model.'],
};
const SHARED = { cloudflare: ['neuronsPerDay', 'Neurons per day for the whole account'], openrouter: ['requestsPerDay', 'Free requests per day for the whole account'] };

const paths = defaultPaths();
const today = new Date().toISOString().slice(0, 10);
const only = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
const queue = [], waiting = [];
rl.on('line', l => { const w = waiting.shift(); if (w) w(l); else queue.push(l); });
rl.on('close', () => { for (const w of waiting.splice(0)) w(''); });
const ask = q => { process.stdout.write(q); return new Promise(r => { if (queue.length) { const l = queue.shift(); process.stdout.write('\n'); r(l); } else waiting.push(r); }); };
async function askNumber(q) {
  const raw = (await ask(q)).trim().replace(/,/g, '');
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) { console.log('    (not a whole number, skipped)'); return null; }
  return n;
}

try {
  const reg = JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^﻿/, ''));
  const usable = reg.models.filter(m => m.status === 'verified_free' && m.upstream === 'gateway');
  const providers = [...new Set(usable.map(m => m.provider))].filter(p => WHERE[p] && (!only || p === only));
  if (!providers.length) throw new Error(only ? `No usable models for "${only}". Providers: ${Object.keys(WHERE).join(', ')}` : 'No usable cloud models.');
  console.log('Type the figure you see in each console. Press Enter to skip a question. Nothing is sent anywhere.\n');
  let changed = 0;
  const stamp = name => `read by the owner in the ${name} console on ${today}`;
  for (const p of providers) {
    const [name, where, hint] = WHERE[p];
    const models = usable.filter(m => m.provider === p);
    console.log(`=== ${name} ===\nWhere to look: ${where}\n${hint}`);
    if (SHARED[p]) {
      const [field, label] = SHARED[p];
      const current = models[0].limits?.[field];
      const n = await askNumber(`  ${label} (now ${current ?? 'unknown'}): `);
      if (n !== null) { for (const m of models) m.limits = { ...m.limits, [field]: n, shared: true, confirmed: true, confirmedOn: today, source: stamp(name) }; changed += models.length; }
    } else if (p === 'nvidia') {
      const rpm = await askNumber(`  Requests per minute, if shown (now ${models[0].limits?.requestsPerMinute ?? 'unknown'}): `);
      const cap = await askNumber('  Daily requests or remaining credits, if shown (Enter if none): ');
      if (rpm !== null || cap !== null) {
        for (const m of models) m.limits = { ...m.limits, ...(rpm !== null ? { requestsPerMinute: rpm } : {}), ...(cap !== null ? { requestsPerDay: cap, shared: true } : {}), confirmed: true, confirmedOn: today, source: stamp(name) };
        changed += models.length;
      }
    } else {
      for (const m of models) {
        const n = await askNumber(`  ${m.id}  requests per day (now ${m.limits?.requestsPerDay ?? 'unknown'}): `);
        if (n !== null) { m.limits = { ...m.limits, requestsPerDay: n, confirmed: true, confirmedOn: today, source: stamp(name) }; changed++; }
      }
    }
    console.log('');
  }
  rl.close();
  if (!changed) { console.log('Nothing was changed.'); process.exit(0); }
  validateRegistry(reg);
  const tmp = paths.registryFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2)); fs.renameSync(tmp, paths.registryFile);
  console.log(`Saved confirmed limits for ${changed} model(s). The core picks this up by itself; reload the chat page to see it.`);
} catch (err) { rl.close(); console.error(`\nProblem: ${err.message}`); process.exit(1); }
