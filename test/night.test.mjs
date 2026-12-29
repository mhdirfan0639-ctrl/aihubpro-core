import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.mjs';
import { Ledger } from '../src/ledger.mjs';
import { validateRegistry } from '../src/registry.mjs';
import { pickCouncil, quotaCheck } from '../src/council.mjs';
import { inWindow } from '../src/nightshift.mjs';
import { JobStore } from '../src/jobs.mjs';
import { LOCAL_ONLY_MARK } from '../src/docs.mjs';

const NOW = new Date('2026-11-15T12:00:00Z');
const CORE_KEY = 'aihubpro-test-key-0123456789abcdef';
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
const free = (id, provider, extra = {}) => ({ id, provider, upstream: 'gateway', gatewayModel: id, routedVia: `${provider}/${id}`, status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13', ...extra });

async function setup({ plan, models } = {}) {
  const state = { answers: {}, fail: {}, calls: [], localCalls: [] };
  const gateway = http.createServer((req, res) => {
    let body = ''; req.on('data', c => (body += c));
    req.on('end', () => {
      const p = JSON.parse(body || '{}');
      state.calls.push({ model: p.model, messages: p.messages });
      if (state.fail[p.model]) { res.writeHead(state.fail[p.model], { 'content-type': 'application/json' }); return res.end('{"error":"x"}'); }
      const provider = registry.models.find(m => m.id === p.model)?.provider ?? 'p';
      res.writeHead(200, { 'content-type': 'application/json', 'x-routed-via': `${provider}/${p.model}` });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: state.answers[p.model] ?? `answer from ${p.model}` } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
    });
  });
  const ollama = http.createServer((req, res) => {
    let body = ''; req.on('data', c => (body += c));
    req.on('end', () => { const p = JSON.parse(body || '{}'); state.localCalls.push({ model: p.model, messages: p.messages, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: state.answers.local ?? 'local answer' } }] })); });
  });
  const gatewayUrl = await listen(gateway), ollamaUrl = await listen(ollama);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-night-'));
  const configDir = path.join(dir, 'config'); fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'council.json'), JSON.stringify(plan ?? { members: ['a1', 'b1', 'c1', 'a2'], judge: ['j1', 'a1'], single: ['j1', 'a1'] }));
  fs.writeFileSync(path.join(configDir, 'roles.json'), JSON.stringify({ roles: [{ id: 'sales', name: 'Sales', prompt: 'You are a sales specialist.' }] }));
  const ledger = new Ledger(path.join(dir, 'data'));
  const registry = validateRegistry({ recheckDays: 30, models: models ?? [
    free('a1', 'pa'), free('a2', 'pa'), free('b1', 'pb'), free('c1', 'pc'), free('j1', 'pj'),
    { id: 'paid-x', provider: 'pb', upstream: 'gateway', routedVia: 'pb/paid-x', status: 'paid' },
    { id: 'local-a', provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: 'local', verifiedOn: '2026-11-14', default: true },
  ] });
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: 'gw-key-000000000000000000000000', gatewayUrl, ollamaUrl, timeoutMs: 5000, maxBodyBytes: 1024 * 1024, configDir, reportsDir: path.join(dir, 'reports') };
  const core = createServer({ cfg, registry, ledger, now: () => NOW });
  const coreUrl = await listen(core);
  const call = (method, p, body) => fetch(coreUrl + p, { method, headers: { authorization: `Bearer ${CORE_KEY}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const close = () => { core.close(); gateway.close(); ollama.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { state, ledger, registry, core, coreUrl, call, close, dir, cfg };
}
const q = [{ role: 'user', content: 'What is the capital of France?' }];

test('council: three models from three providers answer, a fourth merges, and disagreement is reported', async () => {
  const t = await setup();
  try {
    t.state.answers = { a1: 'Paris.', b1: 'Paris.', c1: 'Lyon.', j1: 'Paris.\n\n## Where the models disagreed\n- Model C said Lyon; Models A and B said Paris.' };
    const res = await t.call('POST', '/ui/council', { messages: q, system: 'Be brief.' });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.deepEqual(out.parts.map(p => p.model), ['a1', 'b1', 'c1'], 'one model per provider, in plan order (a2 shares a provider with a1)');
    assert.equal(out.judge, 'j1'); assert.equal(out.merged, true); assert.equal(out.disagreed, true);
    assert.match(out.answer, /Where the models disagreed/);
    const judgeCall = t.state.calls.find(c => c.model === 'j1');
    assert.match(judgeCall.messages[0].content, /--- Model C ---\nLyon\./, 'the judge is given every draft');
    assert.equal(judgeCall.messages.at(-1).content, q[0].content);
    assert.equal(t.state.calls.filter(c => c.model === 'a1')[0].messages[0].content, 'Be brief.');
    const rows = t.ledger.rows().filter(r => r.route === 'chat.completions');
    assert.equal(rows.length, 4, 'every council request is in the ledger');
    assert.ok(rows.every(r => r.outcome === 'success'));
  } finally { t.close(); }
});

test('council: no disagreement is reported as such; a failed member is tolerated; one answer is passed through with a warning', async () => {
  const t = await setup();
  try {
    t.state.answers = { j1: 'Paris.\n\n## Where the models disagreed\nNothing of substance.' };
    let out = await (await t.call('POST', '/ui/council', { messages: q })).json();
    assert.equal(out.disagreed, false);
    t.state.fail = { c1: 500 };
    out = await (await t.call('POST', '/ui/council', { messages: q })).json();
    assert.equal(out.merged, true); assert.equal(out.parts.filter(p => p.ok).length, 2); assert.match(out.note, /1 of 3 models did not answer/);
    t.state.fail = { c1: 500, b1: 500 };
    out = await (await t.call('POST', '/ui/council', { messages: q })).json();
    assert.equal(out.merged, false); assert.match(out.note, /Only one model answered/); assert.equal(out.answer, 'answer from a1');
    t.state.fail = { a1: 500, b1: 500, c1: 500 };
    assert.equal((await t.call('POST', '/ui/council', { messages: q })).status, 502);
  } finally { t.close(); }
});

test('council: a model that reports its limit is left alone afterwards, and too few models is a clear refusal', async () => {
  const t = await setup({ plan: { members: ['a1', 'b1'], judge: ['j1'], single: ['j1'] } });
  try {
    t.state.fail = { b1: 429 };
    const first = await (await t.call('POST', '/ui/council', { messages: q })).json();
    assert.equal(first.merged, false);
    t.state.calls.length = 0;
    const res = await t.call('POST', '/ui/council', { messages: q });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error.message, /Fewer than two/);
    assert.equal(t.state.calls.length, 0, 'nothing is sent when there is nothing to compare');
  } finally { t.close(); }
});

test('council: document text and pictures are refused before anything is sent; bad input is refused', async () => {
  const t = await setup();
  try {
    const res = await t.call('POST', '/ui/council', { messages: q, system: `${LOCAL_ONLY_MARK} salary list` });
    assert.equal(res.status, 403); assert.equal((await res.json()).error.code, 'local_only');
    assert.equal((await t.call('POST', '/ui/council', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }] })).status, 400);
    assert.equal((await t.call('POST', '/ui/council', { messages: [{ role: 'assistant', content: 'x' }] })).status, 400);
    assert.equal((await t.call('POST', '/ui/council', { messages: [] })).status, 400);
    assert.equal(t.state.calls.length, 0);
    assert.equal((await fetch(t.coreUrl + '/ui/council', { method: 'POST', body: '{}' })).status, 401, 'needs a key or session');
  } finally { t.close(); }
});

test('pickCouncil and quotaCheck: unapproved models are never chosen, limits are respected, shared limits are added up', () => {
  const registry = validateRegistry({ recheckDays: 30, models: [
    free('a1', 'pa', { limits: { requestsPerDay: 10 } }), free('b1', 'pb'), free('c1', 'pc', { limits: { requestsPerDay: 50, shared: true } }), free('c2', 'pc', { limits: { requestsPerDay: 50, shared: true } }),
    free('old', 'pd', { verifiedOn: '2026-01-01' }), { id: 'paid-x', provider: 'pe', upstream: 'gateway', routedVia: 'pe/paid-x', status: 'paid' },
    { id: 'local-a', provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: 'l', verifiedOn: '2026-11-14' } ] });
  const plan = { members: ['paid-x', 'old', 'nope', 'local-a', 'a1', 'b1', 'c1'], judge: ['paid-x', 'a1'], single: ['old', 'b1'] };
  let p = pickCouncil({ plan, registry, blocked: new Set(), now: NOW });
  assert.deepEqual(p.members, ['a1', 'b1', 'c1']); assert.equal(p.judge, 'a1'); assert.equal(p.single, 'b1');
  p = pickCouncil({ plan, registry, blocked: new Set(['b1']), now: NOW });
  assert.deepEqual(p.members, ['a1', 'c1'], 'a blocked model is not used');
  const skip = quotaCheck({ registry, today: { a1: { sent: 8 }, c2: { sent: 41 } } });
  assert.match(skip('a1'), /near its daily limit/); assert.equal(skip('b1'), null);
  assert.match(skip('c1'), /near its daily limit/, 'c1 and c2 share one allowance');
  assert.equal(quotaCheck({ registry, today: { a1: { sent: 7 } } })('a1'), null);
  assert.match(quotaCheck({ registry, today: {}, exhausted: new Set(['b1']) })('b1'), /limit reached/);
  p = pickCouncil({ plan, registry, blocked: new Set(), now: NOW, skip });
  assert.deepEqual(p.members, ['b1']); assert.equal(p.judge, null);
});

test('inWindow: the nightly window wraps past midnight', () => {
  const at = h => { const d = new Date(2026, 10, 15, h, 30); return d; };
  assert.equal(inWindow(at(23), 23), true); assert.equal(inWindow(at(2), 23), true); assert.equal(inWindow(at(6), 23), true);
  assert.equal(inWindow(at(7), 23), false); assert.equal(inWindow(at(22), 23), false); assert.equal(inWindow(at(12), 23), false);
  assert.equal(inWindow(at(1), 1), true); assert.equal(inWindow(at(8), 1), true); assert.equal(inWindow(at(9), 1), false); assert.equal(inWindow(at(0), 1), false);
});

const waitIdle = async t => { for (let i = 0; i < 200; i++) { const j = await (await t.call('GET', '/ui/jobs')).json(); if (!j.running && !j.jobs.some(x => x.status === 'running')) return j; await new Promise(r => setTimeout(r, 25)); } throw new Error('Night Shift did not finish'); };

test('night shift: a team job is answered by the panel and saved as a Word file; a PC job never touches the cloud', async () => {
  const t = await setup();
  try {
    t.state.answers = { j1: 'Merged answer.\n\n## Where the models disagreed\nNothing of substance.', local: 'Private answer.' };
    let r = await t.call('POST', '/ui/jobs', { prompt: 'Compare two oil grades', where: 'team', role: 'sales' });
    assert.equal(r.status, 200);
    const teamId = (await r.json()).job.id;
    r = await t.call('POST', '/ui/jobs', { prompt: 'Summarise my private notes: salary 5', where: 'pc' });
    const pcId = (await r.json()).job.id;
    assert.equal((await t.call('POST', '/ui/jobs', { prompt: '   ' })).status, 400);
    assert.equal((await t.call('POST', '/ui/jobs/run')).status, 202);
    const list = await waitIdle(t);
    assert.deepEqual(list.jobs.map(j => j.status), ['done', 'done']);
    const team = await (await t.call('GET', `/ui/jobs/${teamId}`)).json();
    assert.equal(team.answer.startsWith('Merged answer.'), true);
    assert.deepEqual(team.models, ['a1', 'b1', 'c1', 'merged by j1']);
    assert.equal(team.parts.length, 3);
    assert.match(t.state.calls.find(c => c.model === 'a1').messages[0].content, /You are a sales specialist\./);
    const word = await t.call('GET', `/ui/jobs/${teamId}/word`);
    assert.equal(word.status, 200);
    const bytes = Buffer.from(await word.arrayBuffer());
    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
    assert.ok(fs.readdirSync(path.join(t.cfg.reportsDir, 'nightshift')).some(f => f.endsWith('summary.md')));
    const pc = await (await t.call('GET', `/ui/jobs/${pcId}`)).json();
    assert.equal(pc.answer, 'Private answer.'); assert.deepEqual(pc.models, ['local-a']);
    assert.ok(!t.state.calls.some(c => JSON.stringify(c.messages).includes('salary 5')), 'the private job was never sent to the gateway');
    assert.equal(t.state.localCalls.filter(c => c.url === '/v1/chat/completions').length, 1);
    assert.equal((await t.call('POST', '/ui/jobs/run')).status, 409, 'nothing waiting');
    assert.equal((await t.call('DELETE', `/ui/jobs/${pcId}`)).status, 200);
    assert.equal((await t.call('GET', `/ui/jobs/${pcId}`)).status, 404);
    assert.equal((await t.call('GET', '/ui/jobs/..%2f..%2fsecrets')).status, 404);
  } finally { t.close(); }
});

test('night shift: when cloud limits run out the job falls back to one model, then to this PC, and says so', async () => {
  const t = await setup();
  try {
    t.state.fail = { a1: 429, b1: 429, c1: 429 };
    await t.call('POST', '/ui/jobs', { prompt: 'Job one', where: 'team' });
    await t.call('POST', '/ui/jobs', { prompt: 'Job two', where: 'team' });
    await t.call('POST', '/ui/jobs/run');
    let list = await waitIdle(t);
    const [two, one] = await Promise.all(list.jobs.map(j => t.call('GET', `/ui/jobs/${j.id}`).then(r => r.json())));
    assert.deepEqual(one.models, ['j1']); assert.match(one.note, /one model answered/);
    assert.deepEqual(two.models, ['j1']);
    assert.equal(t.state.calls.filter(c => ['a1', 'b1', 'c1'].includes(c.model)).length, 3, 'models that reported their limit are not asked again for the second job');
    t.state.fail = { a1: 429, b1: 429, c1: 429, j1: 429, a2: 429 };
    await t.call('POST', '/ui/jobs', { prompt: 'Job three', where: 'team' });
    await t.call('POST', '/ui/jobs/run');
    list = await waitIdle(t);
    const three = await (await t.call('GET', `/ui/jobs/${list.jobs[0].id}`)).json();
    assert.deepEqual(three.models, ['local-a']); assert.match(three.note, /model on this PC answered instead/);
  } finally { t.close(); }
});

test('night shift: a job that reads documents is forced onto this PC; settings, retry and the schedule check work', async () => {
  const t = await setup();
  try {
    const r = await (await t.call('POST', '/ui/jobs', { prompt: 'Total receipts', where: 'team', files: true, research: true })).json();
    assert.equal(r.job.where, 'pc'); assert.equal(r.job.research, false);
    await t.call('POST', '/ui/jobs/run');
    const list = await waitIdle(t);
    assert.equal(list.jobs[0].status, 'failed', 'no documents are indexed in this test');
    assert.match(list.jobs[0].note, /No documents have been indexed/);
    assert.equal(t.state.calls.length, 0);
    assert.equal((await t.call('POST', `/ui/jobs/${r.job.id}/retry`)).status, 200);
    assert.equal((await (await t.call('GET', '/ui/jobs')).json()).jobs[0].status, 'waiting');
    let s = await (await t.call('POST', '/ui/jobs/settings', { hour: 2, enabled: false })).json();
    assert.deepEqual(s.settings, { enabled: false, hour: 2 });
    s = await (await t.call('POST', '/ui/jobs/settings', { hour: 99 })).json();
    assert.deepEqual(s.settings, { enabled: false, hour: 2 });
    assert.equal(t.core.nightShift.tick(), false, 'switched off: nothing starts by itself');
    await t.call('POST', '/ui/jobs/settings', { enabled: true, hour: (NOW.getHours() + 12) % 24 });
    assert.equal(t.core.nightShift.tick(), false, 'outside the window');
    await t.call('POST', '/ui/jobs/settings', { hour: NOW.getHours() });
    assert.equal(t.core.nightShift.tick(), true, 'inside the window with a job waiting');
    await waitIdle(t);
  } finally { t.close(); }
});

test('job store: a job left running by a closed window is queued again; the queue has a limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-jobs-'));
  try {
    const s = new JobStore(dir);
    const j = s.add({ prompt: 'x' });
    s.save({ ...j, status: 'running' });
    s.recover();
    assert.equal(s.get(j.id).status, 'waiting');
    for (let i = 0; i < 39; i++) s.add({ prompt: 'p' + i });
    assert.throws(() => s.add({ prompt: 'one too many' }), /already 40 jobs waiting/);
    assert.throws(() => s.add({ prompt: 'y'.repeat(12001) }), /too long/);
    assert.equal(s.get('../../x'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

import { DocsWatcher, folderSignature } from '../src/docwatch.mjs';
import { nightOf, upcomingNight } from '../src/nightshift.mjs';

test('repeating jobs: queued once per night when the window opens, weekly only on its weekday, and removable', async () => {
  const t = await setup();
  try {
    const { job } = await (await t.call('POST', '/ui/jobs', { prompt: 'List overdue receipts', where: 'pc' })).json();
    let r = await t.call('POST', `/ui/jobs/${job.id}/repeat`, { every: 'night' });
    assert.equal(r.status, 200); assert.equal((await r.json()).routine.when, 'Every night');
    assert.equal((await t.call('POST', `/ui/jobs/${job.id}/repeat`, { every: 'night' })).status, 409, 'not twice');
    assert.equal((await t.call('POST', `/ui/jobs/${job.id}/repeat`, { every: 'hourly' })).status, 400);
    r = await (await t.call('POST', `/ui/jobs/${job.id}/repeat`, { every: 'week' })).json();
    assert.match(r.routine.when, /^Every \w+day night$/);
    await t.call('DELETE', `/ui/jobs/${job.id}`);
    await t.call('POST', '/ui/jobs/settings', { hour: (NOW.getHours() + 12) % 24 });
    assert.equal(t.core.nightShift.tick(), false);
    assert.equal((await (await t.call('GET', '/ui/jobs')).json()).jobs.length, 0, 'outside the window nothing is queued');
    await t.call('POST', '/ui/jobs/settings', { hour: NOW.getHours() });
    assert.equal(t.core.nightShift.tick(), true);
    let list = await waitIdle(t);
    assert.equal(list.jobs.length, 2, 'the nightly one and the weekly one (created for tonight) were queued and run');
    assert.ok(list.jobs.every(j => j.status === 'done' && j.where === 'pc'));
    t.core.nightShift.tick(); list = await waitIdle(t);
    assert.equal(list.jobs.length, 2, 'not queued a second time the same night');
    assert.equal(list.routines.length, 2);
    assert.equal((await t.call('DELETE', `/ui/jobs/routines/${list.routines[0].id}`)).status, 200);
    assert.equal((await t.call('DELETE', `/ui/jobs/routines/${list.routines[0].id}`)).status, 404);
    assert.equal((await (await t.call('GET', '/ui/jobs')).json()).routines.length, 1);
  } finally { t.close(); }
});

test('repeating jobs: the weekly day and the night a time belongs to', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-rt-'));
  try {
    const s = new JobStore(dir);
    const j = s.add({ prompt: 'weekly report', where: 'team' });
    const tue = new Date(2026, 11, 29, 23, 30), wed1am = new Date(2026, 11, 30, 1, 0), wed3pm = new Date(2026, 11, 30, 15, 0);
    assert.equal(nightOf(tue, 23).getDate(), 29); assert.equal(nightOf(wed1am, 23).getDate(), 29, '1 a.m. belongs to the night before');
    assert.equal(upcomingNight(wed3pm, 23).getDate(), 30); assert.equal(upcomingNight(wed1am, 23).getDate(), 29);
    assert.equal(upcomingNight(new Date(2026, 11, 29, 15, 0), 1).getDate(), 30, 'a night that starts at 1 a.m. belongs to the day it starts');
    s.addRoutine(j, 'week', nightOf(tue, 23));
    s.remove(j.id);
    assert.equal(s.queueDue(nightOf(new Date(2026, 11, 30, 23, 30), 23)), 0, 'Wednesday night: not due');
    assert.equal(s.queueDue(nightOf(new Date(2027, 0, 5, 23, 30), 23)), 1, 'next Tuesday night: due');
    assert.equal(s.queueDue(nightOf(new Date(2027, 0, 6, 2, 0), 23)), 0, 'still the same night after midnight');
    assert.equal(s.all().length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('documents: the index is refreshed when the folder changes, only once it has settled, and never while busy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-watch-'));
  try {
    const folder = path.join(dir, 'docs-in'), indexDir = path.join(dir, 'index');
    fs.mkdirSync(folder); fs.mkdirSync(indexDir);
    const runs = []; let busy = false, ok = true;
    const w = new DocsWatcher({ indexDir, busy: () => busy, run: async f => { runs.push(f); fs.writeFileSync(path.join(indexDir, 'meta.json'), JSON.stringify({ folder, builtAt: new Date().toISOString() })); return { ok, detail: ok ? 'done' : 'boom' }; } });
    assert.equal(await w.check(), 'no-index', 'nothing was ever indexed: the watcher never starts the first index');
    fs.writeFileSync(path.join(folder, 'a.csv'), 'x,y\n1,2\n');
    const old = new Date(Date.now() - 60000); fs.utimesSync(path.join(folder, 'a.csv'), old, old);
    fs.writeFileSync(path.join(indexDir, 'meta.json'), JSON.stringify({ folder, builtAt: new Date().toISOString() }));
    assert.equal(await w.check(), 'baseline'); assert.equal(await w.check(), 'unchanged'); assert.equal(runs.length, 0);
    fs.writeFileSync(path.join(folder, 'b.csv'), 'x\n3\n');
    assert.equal(await w.check(), 'settling', 'first sight of a change: wait');
    fs.appendFileSync(path.join(folder, 'b.csv'), '4\n');
    assert.equal(await w.check(), 'settling', 'still changing: keep waiting');
    busy = true; assert.equal(await w.check(), 'busy'); assert.equal(runs.length, 0);
    busy = false; assert.equal(await w.check(), 'indexed'); assert.deepEqual(runs, [folder]);
    assert.equal(await w.check(), 'unchanged'); assert.equal(w.status().last.ok, true);
    fs.rmSync(path.join(folder, 'a.csv'));
    assert.equal(await w.check(), 'settling'); ok = false; assert.equal(await w.check(), 'failed');
    assert.equal(await w.check(), 'unchanged', 'a failed run is not retried until the folder changes again');
    fs.writeFileSync(path.join(folder, '~$temp.docx'), 'lock'); fs.writeFileSync(path.join(folder, '.hidden'), 'x');
    assert.equal(await w.check(), 'unchanged', 'Office lock files and hidden files are ignored');
    assert.equal(folderSignature(path.join(dir, 'missing')), null);
    fs.writeFileSync(path.join(indexDir, 'meta.json'), JSON.stringify({ folder: path.join(dir, 'missing'), builtAt: new Date().toISOString() }));
    assert.equal(await w.check(), 'unreadable', 'a missing folder keeps the existing index');
    // An index built by hand before a file was added is noticed on the first look.
    const w2dir = path.join(dir, 'index2'); fs.mkdirSync(w2dir);
    fs.writeFileSync(path.join(w2dir, 'meta.json'), JSON.stringify({ folder, builtAt: new Date(Date.now() - 3600000).toISOString() }));
    const w2 = new DocsWatcher({ indexDir: w2dir, run: async () => ({ ok: true, detail: '' }) });
    assert.equal(await w2.check(), 'settling'); assert.equal(await w2.check(), 'indexed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('privacy: history that carries the local-only mark is refused for a cloud model and accepted by the local one', async () => {
  const t = await setup();
  try {
    const history = [{ role: 'user', content: 'total receipts?' }, { role: 'assistant', content: `${LOCAL_ONLY_MARK}\nThe total is 5,40,000.` }, { role: 'user', content: 'and translate that to Hindi' }];
    const ask = model => fetch(t.coreUrl + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${CORE_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: history }) });
    const cloud = await ask('a1');
    assert.equal(cloud.status, 403); assert.equal((await cloud.json()).error.code, 'local_only');
    assert.equal(t.state.calls.length, 0, 'nothing reached the gateway');
    assert.equal((await ask('local-a')).status, 200);
    assert.equal((await t.call('POST', '/ui/council', { messages: history })).status, 403);
  } finally { t.close(); }
});
