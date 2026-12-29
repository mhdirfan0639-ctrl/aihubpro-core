// Compare the gateway's routing chain with the AIHubPro approved list.
//   node tools/gateway-chain.mjs            report only (changes nothing)
//   node tools/gateway-chain.mjs --apply    switch OFF, in the gateway's chain, every model that is not approved
// It never switches a model on, and never prints a key. --apply needs the gateway to be stopped.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, defaultPaths } from '../src/config.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';

const GATEWAY_DIR = path.join(ROOT_DIR, 'gateway', 'freellmapi');
const DB_FILE = path.join(GATEWAY_DIR, 'server', 'data', 'freeapi.db');

/**
 * Compare the gateway chain with the approved list. With apply=true, switch off (never on) every
 * unapproved model that is in the chain. Returns { perProvider, differences, switchedOff }.
 */
export function runChain({ apply = false, log = console.log } = {}) {
  if (!fs.existsSync(DB_FILE)) throw new Error(`Gateway database not found at ${DB_FILE}.`);
  const Database = createRequire(path.join(GATEWAY_DIR, 'package.json'))('better-sqlite3');
  const paths = defaultPaths();
  const registry = loadRegistry(paths.registryFile);
  const blocked = new Ledger(paths.dataDir).blocked();
  const approved = new Set(registry.models
    .filter(m => m.upstream === 'gateway' && decide({ model: m.id, registry, blocked }).allow)
    .map(m => m.routedVia));

  const db = new Database(DB_FILE, { readonly: !apply });
  try {
    const has = t => Boolean(db.prepare("select 1 from sqlite_master where type='table' and name=?").get(t));
    const withKeys = new Set(db.prepare('select distinct platform from api_keys where enabled = 1').all().map(r => r.platform));
    const rows = db.prepare(`select m.id, m.platform, m.model_id, m.enabled as model_on, fc.enabled as chain_on
                             from models m left join fallback_config fc on fc.model_db_id = m.id
                             order by m.platform, m.model_id`).all()
      .filter(r => withKeys.has(r.platform));

    const differences = [], toDisable = [], perProvider = {};
    for (const r of rows) {
      const ok = approved.has(`${r.platform}/${r.model_id}`);
      const inChain = r.model_on === 1 && r.chain_on === 1;
      const p = perProvider[r.platform] ??= { provider: r.platform, models: 0, approved: 0, in_chain: 0, in_chain_not_approved: 0 };
      p.models++; if (ok) p.approved++; if (inChain) p.in_chain++;
      if (inChain && !ok) { p.in_chain_not_approved++; toDisable.push(r); differences.push({ provider: r.platform, model: r.model_id, problem: 'in the chain but NOT approved' }); }
      if (!inChain && ok) differences.push({ provider: r.platform, model: r.model_id, problem: 'approved but switched off in the gateway' });
    }
    log(`Providers with a key: ${[...withKeys].sort().join(', ')}\n`);
    console.table(Object.values(perProvider));
    if (differences.length) { log('\nDifferences:'); console.table(differences); } else log('\nThe gateway chain matches the approved list.');

    let switchedOff = 0;
    if (apply && toDisable.length) {
      const offChain = db.prepare('update fallback_config set enabled = 0 where model_db_id = ?');
      const offProfiles = has('profile_models') ? db.prepare('update profile_models set enabled = 0 where model_db_id = ?') : null;
      db.transaction(() => { for (const r of toDisable) { offChain.run(r.id); offProfiles?.run(r.id); } })();
      switchedOff = toDisable.length;
      for (const p of Object.values(perProvider)) { p.in_chain -= p.in_chain_not_approved; p.in_chain_not_approved = 0; }
      log(`\nSwitched off ${switchedOff} unapproved model(s) in the gateway chain. Nothing was switched on.`);
    }
    return { perProvider: Object.values(perProvider), differences, unapprovedInChain: apply ? 0 : toDisable.length, switchedOff };
  } finally { db.close(); }
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const apply = process.argv.includes('--apply');
  try {
    if (apply) {
      let up = false;
      try { await fetch('http://127.0.0.1:3001', { signal: AbortSignal.timeout(1200) }); up = true; } catch { /* stopped */ }
      if (up) throw new Error('The gateway is running. Close the window titled "1 - AIHubPro GATEWAY (port 3001)" first, then run this again.');
    }
    const r = runChain({ apply });
    if (!apply && r.unapprovedInChain) console.log(`\n${r.unapprovedInChain} model(s) are in the gateway chain without approval. To switch them off: stop the gateway, then run this with --apply.`);
    if (apply && !r.switchedOff) console.log('\nNothing to switch off.');
    if (apply && r.switchedOff) console.log('Start AIHubPro again from its desktop icon.');
  } catch (err) {
    console.error(`\nProblem: ${err.message}`);
    process.exit(1);
  }
}
