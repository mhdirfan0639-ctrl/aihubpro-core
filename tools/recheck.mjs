// Re-check refused models: give each model that failed an earlier test one more try, and approve the
// ones that now answer. Only models from providers you already use, whose refusal note says
// "until re-checked" or "until it passes a test". Models marked "Not offered" are never touched.
//   node tools/recheck.mjs            list the candidates, ask, then test them
//   node tools/recheck.mjs --list     list the candidates only; change nothing
//   node tools/recheck.mjs --yes      do not ask
// For each candidate it switches the model on in the gateway chain, sends ONE small question straight
// to the gateway, and checks that this exact model answered. A pass is approved with the same free
// evidence and the same verification date as its already-approved sibling models (the date is NOT
// renewed). A fail is switched off again and its note updated. Never prints a key.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { validateRegistry } from '../src/registry.mjs';

const args = process.argv.slice(2);
const paths = defaultPaths();
const secrets = readEnvFile(paths.secretsFile);
const gatewayUrl = (secrets.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const GATEWAY_DIR = path.join(ROOT_DIR, 'gateway', 'freellmapi');
const DB_FILE = path.join(GATEWAY_DIR, 'server', 'data', 'freeapi.db');
const today = new Date().toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const readReg = () => JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^﻿/, ''));
function writeReg(reg) {
  validateRegistry(reg);                      // never save a list the core would refuse to load
  const tmp = paths.registryFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, paths.registryFile);
}
export const isCandidate = m => m.status === 'unknown' && m.upstream === 'gateway' && typeof m.routedVia === 'string'
  && /until re-checked|until it passes a test/i.test(m.note ?? '') && !/not offered/i.test(m.note ?? '');

/** The newest approved model of the same provider: its evidence and date are what a pass inherits. */
export function siblingOf(reg, m) {
  return reg.models.filter(x => x.provider === m.provider && x.upstream === 'gateway' && x.status === 'verified_free' && x.evidence && x.verifiedOn)
    .sort((a, b) => String(b.verifiedOn).localeCompare(String(a.verifiedOn)))[0] ?? null;
}

async function main() {
  const reg = readReg();
  const candidates = reg.models.filter(isCandidate);
  if (!candidates.length) { console.log('No refused model is waiting for a re-check. Nothing to do.'); return; }
  console.log(`${candidates.length} refused model(s) can be tried again:\n`);
  console.table(candidates.map(m => ({ provider: m.provider, model: m.id, why_refused: (m.note ?? '').slice(0, 80) })));
  if (args.includes('--list')) return;

  try { await fetch(gatewayUrl, { signal: AbortSignal.timeout(2500) }); }
  catch { throw new Error('The gateway is not running. Double-click the AIHubPro desktop icon, wait for it to open, then run this again.'); }
  if (!fs.existsSync(DB_FILE)) throw new Error(`Gateway database not found at ${DB_FILE}.`);

  if (!args.includes('--yes')) {
    console.log('\nEach model gets ONE small request (a few tokens) on the free account you already use.');
    console.log('While a model is being tested it is switched on in the gateway; a model that fails is switched off again.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question('Test them now? (y/n): ')).trim().toLowerCase();
    rl.close();
    if (a !== 'y' && a !== 'yes') { console.log('Nothing was changed.'); return; }
  }

  const Database = createRequire(path.join(GATEWAY_DIR, 'package.json'))('better-sqlite3');
  const withDb = fn => { const db = new Database(DB_FILE); try { return fn(db); } finally { db.close(); } };
  const hasProfiles = withDb(db => Boolean(db.prepare("select 1 from sqlite_master where type='table' and name='profile_models'").get()));

  const rows = [];
  let stopped = false;
  for (const m of candidates) {
    const [platform, ...rest] = m.routedVia.split('/');
    const modelId = rest.join('/');
    let result = '', pass = false;
    const sibling = siblingOf(reg, m);
    // What the gateway knew before, so a failed model is put back exactly as it was.
    const before = withDb(db => {
      const row = db.prepare('select m.id, m.enabled as model_on, fc.enabled as chain_on from models m left join fallback_config fc on fc.model_db_id = m.id where m.platform = ? and m.model_id = ?').get(platform, modelId);
      if (!row) return null;
      const offProfiles = hasProfiles ? db.prepare('select profile_id from profile_models where model_db_id = ? and enabled = 0').all(row.id).map(r => r.profile_id) : [];
      return { ...row, offProfiles };
    });
    if (!sibling) result = `no approved ${m.provider} model to take the free evidence from; left refused`;
    else if (m.provider === 'openrouter' && !m.id.endsWith(':free')) result = 'not a zero-price OpenRouter model; left refused';
    else if (!before) result = 'the gateway no longer lists this model; left refused';
    else if (before.model_on !== 1) result = 'switched off in the gateway catalogue itself; left refused';
    else if (before.chain_on == null) result = 'not in the gateway chain; left refused';
    else {
      withDb(db => {
        db.prepare('update fallback_config set enabled = 1 where model_db_id = ?').run(before.id);
        if (hasProfiles) db.prepare('update profile_models set enabled = 1 where model_db_id = ?').run(before.id);
      });
      await sleep(1600);                       // the gateway re-reads its chain within one second
      let status = 'unreachable', served = '', reply = '';
      try {
        const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.GATEWAY_KEY}` },
          body: JSON.stringify({ model: m.gatewayModel ?? m.id, messages: [{ role: 'user', content: 'Reply with the single word: ok' }], max_tokens: 200 }),
          signal: AbortSignal.timeout(90000),
        });
        status = String(res.status);
        served = res.headers.get('x-routed-via') ?? '';
        const text = await res.text();
        if (res.ok) { try { const msg = JSON.parse(text).choices?.[0]?.message ?? {}; reply = String(msg.content || msg.reasoning_content || msg.reasoning || '').trim(); } catch { /* not JSON */ } }
        else { try { const e = JSON.parse(text).error; reply = `${e.code ?? e.type ?? ''}: ${String(e.message ?? '').split('Last error:').pop().trim().slice(0, 90)}`; } catch { reply = text.slice(0, 90); } }
      } catch (err) { reply = err?.name === 'TimeoutError' ? 'timed out after 90 seconds' : (err?.cause?.code ?? err.message); }

      // The gateway itself went away (closed, restarted or crashed): that says nothing about the model.
      // Put the model back as it was, leave its note alone, and stop instead of marking the rest as failed.
      if (status === 'unreachable' && /ECONNREFUSED|ECONNRESET|EPIPE|UND_ERR_SOCKET|fetch failed/i.test(reply)) {
        withDb(db => {
          db.prepare('update fallback_config set enabled = ? where model_db_id = ?').run(before.chain_on, before.id);
          for (const pid of before.offProfiles) db.prepare('update profile_models set enabled = 0 where model_db_id = ? and profile_id = ?').run(before.id, pid);
        });
        rows.push({ provider: m.provider, model: m.id, result: 'NOT TESTED: the gateway stopped answering' });
        console.log(`stop  ${m.id}`);
        stopped = true;
        break;
      }

      pass = status === '200' && served === m.routedVia && reply.length > 0;
      const entry = reg.models.find(x => x.id === m.id);
      if (pass) {
        entry.status = 'verified_free';
        entry.evidence = `${sibling.evidence} Same account and free terms as ${sibling.id}. This model answered through the gateway on ${today} after an earlier failed test.`;
        entry.verifiedOn = sibling.verifiedOn;   // the free terms were last confirmed then; a re-check does not renew that date
        entry.tested = true;
        entry.note = `Approved on ${today} by tools/recheck.mjs. Earlier: ${String(m.note ?? '').slice(0, 160)}`;
        if (!entry.limits && sibling.limits) entry.limits = { ...sibling.limits, confirmed: false, source: `copied from ${sibling.id}; not confirmed in the provider console` };
        delete entry.limits?.confirmedOn;
        result = 'ANSWERED: approved';
      } else {
        const why = status === '200' ? (served !== m.routedVia ? `answered by ${served || 'another model'}, not by this one` : 'answered with nothing')
          : `${status}${reply ? ` ${reply}` : ''}`;
        // 404 / 410 from the provider means the model has been withdrawn: stop offering it for re-checks.
        const retired = /\b(404|410)\b/.test(why) && /not.?found|end of life|no longer|retired|deprecat/i.test(why);
        entry.note = `Re-checked on ${today}: ${why.replace(/\s+/g, ' ').slice(0, 150)}. ${retired ? 'Withdrawn by the provider. Not offered. Refused.' : 'Refused until re-checked.'}`;
        result = `still failing: ${why.replace(/\s+/g, ' ').slice(0, 70)}`;
        withDb(db => {
          db.prepare('update fallback_config set enabled = ? where model_db_id = ?').run(before.chain_on, before.id);
          for (const pid of before.offProfiles) db.prepare('update profile_models set enabled = 0 where model_db_id = ? and profile_id = ?').run(before.id, pid);
        });
      }
      writeReg(reg);                           // saved after every model, so an interruption loses nothing
      await sleep(3000);
    }
    rows.push({ provider: m.provider, model: m.id, result });
    console.log(`${pass ? 'PASS' : 'left'}  ${m.id}`);
  }

  console.log('\nRE-CHECK REPORT');
  console.table(rows);
  const passed = rows.filter(r => r.result.startsWith('ANSWERED')).length;
  if (stopped) console.log('The gateway stopped answering part-way, so the re-check stopped early and the remaining models were NOT tested.\nCheck that the window "1 - AIHubPro GATEWAY" is open (double-click the AIHubPro icon if not), then run this again.');
  console.log(`${passed} of ${rows.length} model(s) approved. The others stay refused and switched off in the gateway.`);
  if (passed) console.log('Next: run  node tools\\finish.mjs  to test tool calling on the new models, then reload the chat page.');
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch(err => { console.error(`\nProblem: ${err.message}`); process.exit(1); });
}
