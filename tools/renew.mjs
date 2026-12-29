// Renew approvals. Every approved model is trusted as free only for a fixed number of days after the
// date its free terms were last confirmed; after that the core refuses it. Run this about once a month.
//   node tools/renew.mjs            ask about each provider, then renew the ones you confirm
//   node tools/renew.mjs --status   show when each provider's approvals run out; change nothing
// For each cloud provider it asks ONE question: does that account still have no payment method and
// no purchased credit? "y" renews its approved models from today. "n" switches them all to refused,
// because a billable account is exactly what the free-only rule exists to prevent. Models on this PC
// have no account and are renewed without a question. Never prints a key.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { defaultPaths } from '../src/config.mjs';
import { validateRegistry } from '../src/registry.mjs';

const NAMES = { google: 'Google AI Studio', groq: 'Groq', cloudflare: 'Cloudflare', nvidia: 'NVIDIA', openrouter: 'OpenRouter', zhipu: 'Z.ai' };
const DAY = 86400000;

/** Days left for each provider (the smallest among its approved models). */
export function expiry(reg, now = new Date()) {
  const out = new Map();
  for (const m of reg.models) {
    if (m.status !== 'verified_free' || !/^\d{4}-\d{2}-\d{2}$/.test(m.verifiedOn ?? '')) continue;
    const key = m.upstream === 'ollama' ? 'local' : m.provider;
    const left = Math.floor((Date.parse(`${m.verifiedOn}T00:00:00Z`) + (reg.recheckDays ?? 30) * DAY - now.getTime()) / DAY);
    const g = out.get(key) ?? { provider: key, models: 0, daysLeft: Infinity };
    g.models += 1; g.daysLeft = Math.min(g.daysLeft, left); out.set(key, g);
  }
  return [...out.values()].sort((a, b) => a.daysLeft - b.daysLeft);
}
/** Apply the owner's answers. `answers` maps provider -> true (still unbillable) or false (billable now). */
export function applyRenewal(reg, answers, today) {
  const done = [];
  for (const [provider, ok] of Object.entries(answers)) {
    const mine = reg.models.filter(m => m.status === 'verified_free' && (provider === 'local' ? m.upstream === 'ollama' : m.upstream !== 'ollama' && m.provider === provider));
    for (const m of mine) {
      if (ok) {
        m.verifiedOn = today;
        const line = provider === 'local' ? `Runs on this PC; renewed on ${today}.` : `Owner re-confirmed on ${today} that the account has no payment method and no purchased credit.`;
        m.evidence = `${String(m.evidence ?? '').replace(/\s*(Owner re-confirmed on|Runs on this PC; renewed on) \d{4}-\d{2}-\d{2}[^.]*\./g, '').trim()} ${line}`.trim();
      } else {
        m.status = 'unknown';
        m.note = `Refused on ${today}: the owner reported that the ${NAMES[provider] ?? provider} account now has a payment method or purchased credit, so it can no longer be treated as free. Remove the payment method, then set this back with a fresh check.`;
        delete m.tested;
      }
    }
    done.push({ provider, models: mine.length, result: ok ? `renewed until ${new Date(Date.parse(`${today}T00:00:00Z`) + (reg.recheckDays ?? 30) * DAY).toISOString().slice(0, 10)}` : 'REFUSED (account is billable)' });
  }
  return done;
}

async function main() {
  const paths = defaultPaths();
  const reg = JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^﻿/, ''));
  const today = new Date().toISOString().slice(0, 10);
  const list = expiry(reg);
  if (!list.length) { console.log('There are no approved models to renew.'); return; }
  console.log(`Approvals last ${reg.recheckDays ?? 30} days from the date the free terms were confirmed.\n`);
  console.table(list.map(g => ({ provider: NAMES[g.provider] ?? (g.provider === 'local' ? 'This PC' : g.provider), approved_models: g.models, days_left: g.daysLeft < 0 ? 'run out' : g.daysLeft })));
  if (process.argv.includes('--status')) return;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answers = {};
  console.log('\nFor each provider, open its account or billing page and check before answering.\nAnswer y only if the account has NO card, NO payment method and NO purchased credit. Press Enter to skip a provider for now.\n');
  for (const g of list) {
    if (g.provider === 'local') { answers.local = true; continue; }
    const a = (await rl.question(`${NAMES[g.provider] ?? g.provider}: still no payment method and no purchased credit? (y / n / Enter to skip): `)).trim().toLowerCase();
    if (a === 'y' || a === 'yes') answers[g.provider] = true;
    else if (a === 'n' || a === 'no') {
      const sure = (await rl.question(`  This will switch all ${g.models} ${NAMES[g.provider] ?? g.provider} model(s) to refused. Type refuse to confirm, or Enter to skip: `)).trim().toLowerCase();
      if (sure === 'refuse') answers[g.provider] = false;
    }
  }
  rl.close();
  const done = applyRenewal(reg, answers, today);
  validateRegistry(reg);                       // never save a list the core would refuse to load
  const tmp = paths.registryFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, paths.registryFile);
  console.log('\n=== RENEWAL REPORT ===');
  console.table(done);
  const skipped = list.filter(g => !(g.provider in answers)).map(g => NAMES[g.provider] ?? g.provider);
  if (skipped.length) console.log(`Skipped, unchanged: ${skipped.join(', ')}.`);
  console.log('The core picks this up straight away; no restart is needed. Next: node tools\\finish.mjs');
}
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch(err => { console.error(`\nProblem: ${err.message}`); process.exit(1); });
}
