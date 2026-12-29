// Model discovery: compare what the gateway knows with the AIHubPro approved list, and say what
// needs attention. Read-only: it changes nothing and prints no keys.
//   node tools/discover.mjs
// It reports: models new in the gateway, approved models the gateway no longer has, approvals that
// are about to expire, approved models never tested, and refused models worth another try.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT_DIR, defaultPaths } from '../src/config.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';

const GATEWAY_DIR = path.join(ROOT_DIR, 'gateway', 'freellmapi');
const DB_FILE = path.join(GATEWAY_DIR, 'server', 'data', 'freeapi.db');
const section = (title, rows, empty) => { console.log(`\n${title}`); if (rows.length) console.table(rows); else console.log(`  ${empty}`); };

try {
  if (!fs.existsSync(DB_FILE)) throw new Error(`Gateway database not found at ${DB_FILE}.`);
  const Database = createRequire(path.join(GATEWAY_DIR, 'package.json'))('better-sqlite3');
  const paths = defaultPaths();
  const registry = loadRegistry(paths.registryFile);
  const blocked = new Ledger(paths.dataDir).blocked();
  const db = new Database(DB_FILE, { readonly: true });
  let withKeys, inGateway;
  try {
    withKeys = new Set(db.prepare('select distinct platform from api_keys where enabled = 1').all().map(r => r.platform));
    inGateway = db.prepare('select platform, model_id from models order by platform, model_id').all().filter(r => withKeys.has(r.platform));
  } finally { db.close(); }

  const gatewayRoutes = new Set(inGateway.map(r => `${r.platform}/${r.model_id}`));
  const listedRoutes = new Set(registry.models.filter(m => m.upstream === 'gateway').map(m => m.routedVia));
  const now = Date.now();
  const daysLeft = m => Math.floor((Date.parse(m.verifiedOn + 'T00:00:00Z') + registry.recheckDays * 86400000 - now) / 86400000);
  const usable = m => decide({ model: m.id, registry, blocked }).allow;

  const fresh = inGateway.filter(r => !listedRoutes.has(`${r.platform}/${r.model_id}`)).map(r => ({ provider: r.platform, model: r.model_id }));
  const gone = registry.models.filter(m => m.upstream === 'gateway' && withKeys.has(m.provider) && !gatewayRoutes.has(m.routedVia))
    .map(m => ({ provider: m.provider, model: m.id, approved: m.status === 'verified_free' }));
  const expiring = registry.models.filter(m => m.status === 'verified_free' && daysLeft(m) <= 7)
    .map(m => ({ provider: m.provider, model: m.id, verified_on: m.verifiedOn, days_left: daysLeft(m) })).sort((a, b) => a.days_left - b.days_left);
  const untested = registry.models.filter(m => m.upstream === 'gateway' && usable(m) && m.tested !== true).map(m => ({ provider: m.provider, model: m.id, note: (m.note ?? '').slice(0, 70) }));
  const retry = registry.models.filter(m => m.status === 'unknown' && /until re-checked|until it passes a test/i.test(m.note ?? ''))
    .map(m => ({ provider: m.provider, model: m.id, why_refused: (m.note ?? '').slice(0, 70) }));
  const noTools = registry.models.filter(m => usable(m) && m.toolCalls && m.toolCalls.ok === false).map(m => ({ provider: m.provider, model: m.id, tested_on: m.toolCalls.on }));

  console.log(`Providers with a key: ${[...withKeys].sort().join(', ')}`);
  console.log(`Gateway models for those providers: ${inGateway.length}.  Approved list: ${registry.models.length} listed, ${registry.models.filter(usable).length} usable.  Re-check period: ${registry.recheckDays} days.`);
  section('1. New in the gateway, not on the approved list (refused until reviewed)', fresh, 'None.');
  section('2. On the approved list, but the gateway no longer has them', gone, 'None.');
  section('3. Approvals expired or expiring within 7 days (they stop working at 0)', expiring, 'None.');
  section('4. Approved but never tested', untested, 'None.');
  section('5. Refused after a failed test: worth another try', retry, 'None.');
  section('6. Usable, but cannot call tools (not suitable for the coding agent)', noTools, 'None.');

  // Free providers worth a look that are not connected yet, and ones already ruled out (core\config\providers.json).
  let info = {};
  try { info = JSON.parse(fs.readFileSync(path.join(path.dirname(paths.registryFile), 'providers.json'), 'utf8')); } catch { /* optional file */ }
  const candidates = (info.candidates ?? []).filter(c => !withKeys.has(c.gatewayPlatform));
  console.log('\n7. Free providers not connected yet (each needs a sign-up by you; check for a card requirement first)');
  if (!candidates.length) console.log('  None: every provider on the watch-list is connected.');
  for (const c of candidates) console.log(`  ${c.provider}\n     adds:      ${c.adds}\n     allowance: ${c.allowance}\n     sign-up:   ${c.signup}\n     caution:   ${c.caution}`);
  console.log('\n8. Looked at and ruled out');
  if (!(info.avoid ?? []).length) console.log('  None recorded.');
  for (const a of info.avoid ?? []) console.log(`  ${a.provider}: ${a.why}`);

  const todo = [];
  if (fresh.length) todo.push(`${fresh.length} new model(s) to review: send section 1 to Claude, or leave them refused.`);
  if (gone.length) todo.push(`${gone.length} listed model(s) have left the gateway: they can be removed from the approved list.`);
  if (expiring.length) todo.push(`${expiring.length} approval(s) need re-checking soon: the free terms must be confirmed again before the date is renewed.`);
  if (retry.length) todo.push(`${retry.length} refused model(s) may work now: run node tools\\recheck.mjs`);
  if (untested.length) todo.push(`${untested.length} untested model(s): run node tools\\finish.mjs`);
  console.log(`\nWhat to do: ${todo.length ? '' : 'Nothing. Everything is in step.'}`);
  for (const t of todo) console.log(`  - ${t}`);
} catch (err) {
  console.error(`\nProblem: ${err.message}`);
  process.exit(1);
}
