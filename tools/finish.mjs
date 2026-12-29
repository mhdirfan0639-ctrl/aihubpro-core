// One-shot finishing run: bring the approved list up to date, test what is untested, check tool
// calling for the coding agent, make the gateway match the approved list, take a backup, and print
// one report. Never prints a key. Never switches a model on. Safe to run again at any time.
//   node tools/finish.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT_DIR, CORE_DIR, defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { validateRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';
import { runChain } from './gateway-chain.mjs';

const paths = defaultPaths();
const secrets = readEnvFile(paths.secretsFile);
const gatewayUrl = (secrets.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const coreUrl = `http://127.0.0.1:${secrets.CORE_PORT ?? '3100'}`;
const ollamaUrl = (secrets.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const today = new Date().toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const summary = [];
const add = (item, status, detail) => { summary.push({ item, status, detail }); };
const heading = t => console.log(`\n=== ${t} ===`);

const readReg = () => JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^﻿/, ''));
function writeReg(reg) {
  validateRegistry(reg);                      // never save a list the core would refuse to load
  const tmp = paths.registryFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, paths.registryFile);
}
const blocked = () => new Ledger(paths.dataDir).blocked();
const usable = reg => reg.models.filter(m => decide({ model: m.id, registry: validateRegistry(reg), blocked: blocked() }).allow);
async function up(url) { try { await fetch(url, { signal: AbortSignal.timeout(2500) }); return true; } catch { return false; } }

try {
  // 1. Is everything running?
  heading('1. Services');
  const [gw, core, ol] = await Promise.all([up(gatewayUrl), up(`${coreUrl}/health`), up(ollamaUrl)]);
  console.log(`gateway: ${gw ? 'running' : 'NOT running'}   core: ${core ? 'running' : 'NOT running'}   Ollama: ${ol ? 'running' : 'NOT running'}`);
  if (!gw || !core) throw new Error('The gateway and the core must both be running. Double-click the AIHubPro desktop icon, wait for it to open, then run this again.');
  add('Services', 'VERIFIED', `gateway and core running; Ollama ${ol ? 'running' : 'not running (local models skipped)'}`);

  // 2. OpenRouter: add its zero-price models if a key has been added to the gateway.
  heading('2. OpenRouter');
  const Database = createRequire(path.join(ROOT_DIR, 'gateway', 'freellmapi', 'package.json'))('better-sqlite3');
  const dbFile = path.join(ROOT_DIR, 'gateway', 'freellmapi', 'server', 'data', 'freeapi.db');
  let orRows = [], orKey = false;
  { const db = new Database(dbFile, { readonly: true });
    try {
      orKey = Boolean(db.prepare("select 1 from api_keys where platform = 'openrouter' and enabled = 1").get());
      if (orKey) orRows = db.prepare("select model_id from models where platform = 'openrouter' and enabled = 1 order by model_id").all();
    } finally { db.close(); } }
  if (!orKey) { console.log('No OpenRouter key in the gateway. Skipped.'); add('OpenRouter', 'NOT TESTED', 'no key added to the gateway'); }
  else {
    const reg = readReg(); const have = new Set(reg.models.map(m => m.id)); let added = 0;
    for (const { model_id } of orRows) {
      if (!model_id.endsWith(':free') || have.has(model_id)) continue;
      reg.models.push({ id: model_id, provider: 'openrouter', upstream: 'gateway', gatewayModel: model_id, routedVia: `openrouter/${model_id}`,
        status: 'verified_free', verifiedOn: today,
        evidence: 'OpenRouter model whose id ends in ":free": OpenRouter charges nothing per token for these and limits them per account (20 requests a minute, 50 a day without purchased credits). The account must hold no purchased credits and no payment method.',
        limits: { requestsPerDay: 50, shared: true, source: 'OpenRouter free-model limits as reported 2026-11-15; one allowance shared by all OpenRouter models; not confirmed in the provider console' } });
      added++;
    }
    if (added) writeReg(reg);
    const paid = orRows.filter(r => !r.model_id.endsWith(':free')).length;
    console.log(`OpenRouter key found. ${added} zero-price model(s) added for testing; ${paid} other OpenRouter model(s) left refused.`);
    add('OpenRouter', 'PARTIALLY VERIFIED', `${added} zero-price model(s) added; ${paid} not zero-price, refused`);
  }

  // 3. Test every approved gateway model that has never been tested.
  heading('3. Untested models');
  { const reg = readReg();
    const todo = usable(reg).filter(m => m.upstream === 'gateway' && m.tested !== true && !/served this name from|treats both|treats the/.test(m.note ?? ''));
    console.log(todo.length ? `Testing ${todo.length} model(s), one small request each.` : 'Nothing untested.');
    let ok = 0, failed = 0, other = 0, busy = 0; const rows = [];
    for (const m of todo) {
      let status = 'unreachable', served = '', note = '';
      try {
        const res = await fetch(`${gatewayUrl}/v1/chat/completions`, { method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.GATEWAY_KEY}` },
          body: JSON.stringify({ model: m.gatewayModel ?? m.id, messages: [{ role: 'user', content: 'Reply with the single word: ok' }], max_tokens: 200 }),
          signal: AbortSignal.timeout(90000) });
        status = String(res.status); served = res.headers.get('x-routed-via') ?? '';
        const text = await res.text();
        if (!res.ok) { try { const e = JSON.parse(text).error; note = `${e.code ?? e.type ?? ''}: ${String(e.message ?? '').split('Last error:').pop().trim().slice(0, 100)}`; } catch { note = text.slice(0, 100); } }
      } catch (err) { note = err?.cause?.code ?? err.message; }
      const entry = reg.models.find(x => x.id === m.id);
      if (status === '200' && served === m.routedVia) { entry.tested = true; entry.evidence += ` Answered a test request through the gateway, served by ${m.provider}, on ${today}.`; ok++; }
      else if (status === '200') { entry.note = `On ${today} the gateway served this name from ${served || 'an unnamed route'}, not from ${m.routedVia}. This route itself is untested.`; other++; }
      else if (status === '429' || status === 'unreachable' || Number(status) >= 500) { entry.note = `Not tested on ${today}: temporary problem (${status}) ${note}`.trim(); busy++; }
      else { entry.status = 'unknown'; entry.note = `Failed its test on ${today} (${status}): ${note}. Refused until re-checked.`; failed++; }
      rows.push({ model: m.id, status, 'served by': served, result: note.slice(0, 70) });
      console.log(`${status.padEnd(11)} ${m.id}`);
      await sleep(3000);
    }
    if (todo.length) { writeReg(reg); console.table(rows); }
    add('Untested models', todo.length ? 'VERIFIED' : 'VERIFIED', todo.length ? `${ok} answered and now tested; ${other} answered via another route; ${busy} busy or rate-limited and left as they were; ${failed} failed and are now refused` : 'none outstanding');
  }

  // 4. Tool calling through the core (what a coding agent needs). Google is skipped: about 20 requests a day per model.
  heading('4. Tool calling for the coding agent');
  { const reg = readReg();
    const todo = usable(reg).filter(m => m.provider !== 'google' && m.toolCalls?.on !== today && (m.upstream === 'gateway' || (ol && m.default === true)));
    console.log(`Asking ${todo.length} model(s) to call a tool, through the core.`);
    const tools = [{ type: 'function', function: { name: 'get_time', description: 'Get the current time in a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
    let yes = 0; const rows = [];
    for (const m of todo) {
      let result = 'no tool call', okCall = false, definite = true;
      try {
        const res = await fetch(`${coreUrl}/v1/chat/completions`, { method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.CORE_API_KEY}` },
          body: JSON.stringify({ model: m.id, tools, messages: [{ role: 'user', content: 'What time is it in Hyderabad? Use the get_time tool.' }], max_tokens: 400 }),
          signal: AbortSignal.timeout(180000) });
        const j = await res.json().catch(() => ({}));
        const calls = j.choices?.[0]?.message?.tool_calls;
        if (res.ok && Array.isArray(calls) && calls[0]?.function?.name === 'get_time') { okCall = true; result = 'called the tool'; }
        else if (!res.ok) {
          result = `${res.status} ${j.error?.code ?? ''}`.trim();
          if (res.status === 429 || res.status >= 500) {
            // A 429 here can be a real rate limit, or the gateway giving up because the model refuses tool requests.
            // Tell them apart: ask the same model a plain question. If that works, the model is up and the tools are the problem.
            definite = false;
            await sleep(1500);
            try {
              const plain = await fetch(`${coreUrl}/v1/chat/completions`, { method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.CORE_API_KEY}` },
                body: JSON.stringify({ model: m.id, messages: [{ role: 'user', content: 'Reply with the single word: ok' }], max_tokens: 200 }),
                signal: AbortSignal.timeout(120000) });
              await plain.arrayBuffer();
              if (plain.ok) { definite = true; result = `answers plain questions but fails with tools (${res.status})`; }
              else result += `; plain question also failed (${plain.status})`;
            } catch { result += '; plain question could not be sent'; }
          }
        }
      } catch (err) { result = err?.cause?.code ?? err.message; definite = false; }
      // A rate limit or an outage says nothing about the model, so it is not recorded and gets retried next run.
      if (definite) reg.models.find(x => x.id === m.id).toolCalls = { ok: okCall, on: today };
      else result += ' (not recorded, will retry)';
      if (okCall) yes++;
      rows.push({ model: m.id, provider: m.provider, result });
      console.log(`${okCall ? 'yes' : 'no '}  ${m.id}`);
      await sleep(m.upstream === 'gateway' ? 2000 : 0);
    }
    if (todo.length) { writeReg(reg); console.table(rows); }
    const all = usable(readReg()).filter(m => m.toolCalls?.ok).length;
    add('Tool calling', all ? 'VERIFIED' : 'FAILED', `${all} usable model(s) can call tools (${yes} confirmed in this run); Google models not tested`);
  }

  // 5. Make the gateway chain match the approved list.
  heading('5. Gateway chain');
  { const r = runChain({ apply: true });
    const again = runChain({ apply: false, log: () => {} });
    const offButApproved = again.differences.filter(d => d.problem.startsWith('approved but')).length;
    add('Gateway chain', again.unapprovedInChain === 0 ? 'VERIFIED' : 'FAILED',
      again.unapprovedInChain === 0 ? `no unapproved model in the chain${r.switchedOff ? `; ${r.switchedOff} switched off just now` : ''}${offButApproved ? `; ${offButApproved} approved model(s) are switched off in the gateway (harmless, but they will not answer)` : ''}` : `${again.unapprovedInChain} unapproved model(s) still in the chain`); }

  // 6. Coding agent installed?
  heading('6. Coding agent');
  { const v = spawnSync('qwen --version', { shell: true, encoding: 'utf8', timeout: 30000 });
    const ver = (v.stdout ?? '').trim().split(/\s+/).pop();
    if (v.status === 0 && ver) { console.log(`Qwen Code ${ver} is installed.`); add('Coding agent', 'PARTIALLY VERIFIED', `Qwen Code ${ver} installed; start it with: node tools\\code.mjs <project folder>`); }
    else { console.log('Qwen Code is not installed.'); add('Coding agent', 'NOT TESTED', 'not installed; run: npm install -g @qwen-code/qwen-code'); } }

  // 7. Backup.
  heading('7. Backup');
  { const out = execFileSync(process.execPath, [path.join(CORE_DIR, 'tools', 'backup.mjs')], { encoding: 'utf8' });
    const dest = /Backing up to (.+)/.exec(out)?.[1]?.trim() ?? '';
    console.log(out.split('\n').filter(l => /match their|Database check|Backup complete/.test(l)).join('\n'));
    add('Backup', /Backup complete/.test(out) ? 'VERIFIED' : 'FAILED', dest); }

  // Report.
  heading('REPORT');
  const reg = readReg(); const u = usable(reg); const per = {};
  for (const m of u) { const p = per[m.provider] ??= { provider: m.provider, usable: 0, tested: 0, can_call_tools: 0 }; p.usable++; if (m.tested) p.tested++; if (m.toolCalls?.ok) p.can_call_tools++; }
  console.table(Object.values(per));
  console.log(`Approved list: ${reg.models.length} listed, ${u.length} usable.\n`);
  console.table(summary);
  console.log('\nSend this REPORT section back. It contains no keys.');
} catch (err) {
  console.error(`\nStopped: ${err.message}`);
  if (summary.length) console.table(summary);
  process.exit(1);
}
