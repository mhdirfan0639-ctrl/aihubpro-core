import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.mjs';
import { Ledger } from '../src/ledger.mjs';
import { validateRegistry } from '../src/registry.mjs';
import { loadConfig } from '../src/config.mjs';

const NOW = new Date('2026-11-15T00:00:00Z');
const CORE_KEY = 'aihubpro-test-key-0123456789abcdef';
const GW_KEY = 'freellmapi-test-gateway-key-000000';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** A fake gateway whose behaviour each test sets through `mode`. */
async function setup() {
  const state = { mode: 'ok', calls: [], ollamaCalls: 0 };
  const gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      state.calls.push({ auth: req.headers.authorization, model: parsed.model, stream: parsed.stream });
      if (state.mode === '429') { res.writeHead(429, { 'content-type': 'application/json' }); return res.end('{"error":"rate limit"}'); }
      if (state.mode === '401') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"bad key"}'); }
      if (state.mode === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"boom"}'); }
      const routed = state.mode === 'swap-unapproved' ? 'p/paid-a' : state.mode === 'swap-approved' ? 'p/free-b' : `p/${parsed.model}`;
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-routed-via': routed });
        res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n');
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-routed-via': routed });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Hello' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
    });
  });
  const ollama = http.createServer((req, res) => { state.ollamaCalls += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[]}'); });
  const gatewayUrl = await listen(gateway);
  const ollamaUrl = await listen(ollama);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-core-'));
  const ledger = new Ledger(dataDir);
  const registry = validateRegistry({
    recheckDays: 30,
    models: [
      { id: 'free-a', provider: 'p', upstream: 'gateway', gatewayModel: 'free-a', routedVia: 'p/free-a', status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13' },
      { id: 'free-b', provider: 'p', upstream: 'gateway', gatewayModel: 'free-b', routedVia: 'p/free-b', status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13' },
      { id: 'paid-a', provider: 'p', upstream: 'gateway', routedVia: 'p/paid-a', status: 'paid' },
      { id: 'unknown-a', provider: 'p', upstream: 'gateway', routedVia: 'p/unknown-a', status: 'unknown' },
      { id: 'stale-a', provider: 'p', upstream: 'gateway', routedVia: 'p/stale-a', status: 'verified_free', evidence: 'e', verifiedOn: '2026-09-01' },
      { id: 'local-a', provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: 'local', verifiedOn: '2026-11-14' },
    ],
  });
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl, ollamaUrl, timeoutMs: 5000, maxBodyBytes: 1024 * 1024 };
  const core = createServer({ cfg, registry, ledger, now: () => NOW });
  const coreUrl = await listen(core);

  const chat = (body, key = CORE_KEY) => fetch(`${coreUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const close = () => { core.close(); gateway.close(); ollama.close(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { state, ledger, coreUrl, chat, close };
}

const msg = [{ role: 'user', content: 'hi' }];

test('1. verified_free model is forwarded with the gateway key, and the ledger records provider usage', async () => {
  const t = await setup();
  try {
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-aihubpro-policy'), 'ok');
    assert.equal(res.headers.get('x-aihubpro-served-by'), 'p/free-a');
    assert.equal((await res.json()).choices[0].message.content, 'Hello');
    assert.deepEqual(t.state.calls, [{ auth: `Bearer ${GW_KEY}`, model: 'free-a', stream: undefined }]);
    const [row] = t.ledger.rows();
    assert.equal(row.outcome, 'success');
    assert.deepEqual(row.usage, { source: 'provider', input: 5, output: 1, total: 6 });
  } finally { t.close(); }
});

test('2-5. paid, unknown, unlisted, expired, missing and auto are refused and never reach the gateway', async () => {
  const t = await setup();
  try {
    const cases = [['paid-a', 'paid'], ['unknown-a', 'unknown'], ['not-in-list', 'not_listed'], ['stale-a', 'expired'], ['auto', 'auto_not_allowed'], [undefined, 'model_required']];
    for (const [model, code] of cases) {
      const res = await t.chat({ model, messages: msg });
      assert.equal(res.status, 403, `model ${model}`);
      const body = await res.json();
      assert.equal(body.error.type, 'free_only_policy');
      assert.equal(body.error.code, code);
    }
    assert.equal(t.state.calls.length, 0, 'gateway must not be called for refused requests');
    const rows = t.ledger.rows();
    assert.equal(rows.length, cases.length);
    assert.ok(rows.every(r => r.outcome === 'denied'));
    assert.deepEqual(rows.map(r => r.policy), cases.map(c => c[1]));
  } finally { t.close(); }
});

test('6. exhausted quota gives an explanation and a local offer, and no other upstream is called', async () => {
  const t = await setup();
  try {
    t.state.mode = '429';
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error.type, 'free_quota_exhausted');
    assert.deepEqual(body.error.local_models, ['local-a']);
    assert.match(body.error.message, /No other provider was tried/);
    assert.equal(t.state.calls.length, 1);
    assert.equal(t.state.ollamaCalls, 0);
    assert.equal(t.ledger.rows()[0].outcome, 'quota_exhausted');
  } finally { t.close(); }
});

test('7a. gateway serving an unapproved model is recorded as a violation and the route is blocked', async () => {
  const t = await setup();
  try {
    t.state.mode = 'swap-unapproved';
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-aihubpro-policy'), 'violation');
    await res.text();
    assert.ok(t.ledger.blocked().has('free-a'));
    t.state.mode = 'ok';
    const again = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(again.status, 403);
    assert.equal((await again.json()).error.code, 'route_blocked');
    assert.equal(t.state.calls.length, 1, 'blocked route must not reach the gateway again');
    assert.deepEqual(t.ledger.rows().map(r => r.policy), ['violation', 'route_blocked']);
  } finally { t.close(); }
});

test('7b. gateway falling back to another approved free model is recorded as a fallback, not blocked', async () => {
  const t = await setup();
  try {
    t.state.mode = 'swap-approved';
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-aihubpro-policy'), 'fallback');
    assert.equal(res.headers.get('x-aihubpro-served-by'), 'p/free-b');
    await res.text();
    assert.equal(t.ledger.blocked().size, 0);
  } finally { t.close(); }
});

test('streaming passes through unchanged and usage is captured from the stream', async () => {
  const t = await setup();
  try {
    const res = await t.chat({ model: 'free-a', messages: msg, stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"content":"Hel"/);
    assert.match(text, /\[DONE\]/);
    const [row] = t.ledger.rows();
    assert.equal(row.stream, true);
    assert.deepEqual(row.usage, { source: 'provider', input: 7, output: 2, total: 9 });
  } finally { t.close(); }
});

test('local model goes to Ollama, not the gateway, and carries no gateway key', async () => {
  const t = await setup();
  try {
    const res = await t.chat({ model: 'local-a', messages: msg });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(t.state.ollamaCalls, 1);
    assert.equal(t.state.calls.length, 0);
  } finally { t.close(); }
});

test('wrong or missing core key is rejected before any policy or upstream work', async () => {
  const t = await setup();
  try {
    assert.equal((await t.chat({ model: 'free-a', messages: msg }, 'wrong-key')).status, 401);
    assert.equal((await t.chat({ model: 'free-a', messages: msg }, null)).status, 401);
    assert.equal(t.state.calls.length, 0);
  } finally { t.close(); }
});

test('upstream 500 is passed through and never retried', async () => {
  const t = await setup();
  try {
    t.state.mode = '500';
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 500);
    assert.equal(t.state.calls.length, 1);
    assert.equal(t.ledger.rows()[0].outcome, 'upstream_error');
  } finally { t.close(); }
});

test('gateway rejecting the stored gateway key is reported as a core configuration error, not a 401', async () => {
  const t = await setup();
  try {
    t.state.mode = '401';
    const res = await t.chat({ model: 'free-a', messages: msg });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'gateway_auth_failed');
    assert.match(body.error.message, /npm run setup/);
    assert.equal(t.state.calls.length, 1, 'must not retry a rejected credential');
    assert.equal(t.ledger.rows()[0].outcome, 'gateway_auth_failed');
  } finally { t.close(); }
});

test('invalid JSON and unknown routes return clear errors', async () => {
  const t = await setup();
  try {
    const bad = await t.chat('{not json');
    assert.equal(bad.status, 400);
    const nf = await fetch(`${t.coreUrl}/v1/embeddings`, { method: 'POST', headers: { authorization: `Bearer ${CORE_KEY}` } });
    assert.equal(nf.status, 404);
    assert.match((await nf.json()).error.message, /Supported:/);
  } finally { t.close(); }
});

test('8. /v1/models lists only usable models; /usage reports provider figures; ledger never contains keys', async () => {
  const t = await setup();
  try {
    await (await t.chat({ model: 'free-a', messages: msg })).text();
    await (await t.chat({ model: 'paid-a', messages: msg })).text();
    const models = await (await fetch(`${t.coreUrl}/v1/models`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    assert.deepEqual(models.data.map(m => m.id).sort(), ['free-a', 'free-b', 'local-a']);
    const usage = await (await fetch(`${t.coreUrl}/usage?days=100000`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    assert.equal(usage.models['free-a'].providerReported.total, 6);
    assert.equal(usage.models['paid-a'].outcomes.denied, 1);
    const raw = fs.readFileSync(t.ledger.ledgerFile, 'utf8');
    assert.ok(!raw.includes(GW_KEY) && !raw.includes(CORE_KEY), 'ledger must not contain credentials');
  } finally { t.close(); }
});

test('a registry supplied as a function is re-read on every request, and an unreadable one refuses everything', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-core-'));
  const ledger = new Ledger(dataDir);
  const entry = id => ({ id, provider: 'p', upstream: 'gateway', gatewayModel: id, routedVia: `p/${id}`, status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13' });
  let current = validateRegistry({ models: [entry('free-a')] });
  let broken = false;
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', timeoutMs: 2000, maxBodyBytes: 1024 * 1024 };
  const core = createServer({ cfg, ledger, now: () => NOW, registry: () => { if (broken) throw new Error('bad file'); return current; } });
  const coreUrl = await listen(core);
  const ask = model => fetch(`${coreUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${CORE_KEY}` }, body: JSON.stringify({ model, messages: msg }) });
  try {
    assert.equal((await (await ask('free-b')).json()).error.code, 'not_listed');
    current = validateRegistry({ models: [entry('free-a'), entry('free-b')] });
    const after = await ask('free-b');
    assert.notEqual(after.status, 403, 'newly listed model must be allowed without a restart');
    await after.text();
    broken = true;
    const refused = await ask('free-a');
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).error.code, 'registry_invalid');
  } finally { core.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

function rawRequest(coreUrl, { method = 'GET', pathName = '/', headers = {}, body } = {}) {
  const u = new URL(coreUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: pathName, headers }, res => {
      let text = ''; res.on('data', c => (text += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('an unreachable gateway gives a clear message with local models offered, and nothing else is called', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-core-'));
  const ledger = new Ledger(dataDir);
  const registry = validateRegistry({ models: [
    { id: 'free-a', provider: 'p', upstream: 'gateway', gatewayModel: 'free-a', routedVia: 'p/free-a', status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13' },
    { id: 'local-a', provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: 'local', verifiedOn: '2026-11-14' },
  ] });
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', timeoutMs: 3000, maxBodyBytes: 1024 * 1024 };
  const core = createServer({ cfg, registry, ledger, now: () => NOW });
  const coreUrl = await listen(core);
  try {
    const res = await fetch(`${coreUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${CORE_KEY}` }, body: JSON.stringify({ model: 'free-a', messages: msg }) });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'unreachable');
    assert.match(body.error.message, /GATEWAY/);
    assert.deepEqual(body.error.local_models, ['local-a']);
    assert.equal(ledger.rows()[0].outcome, 'upstream_unreachable');
  } finally { core.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('chat page is served with a strict content policy and contains no credentials', async () => {
  const t = await setup();
  try {
    for (const p of ['/', '/ui/app.js', '/ui/app.css']) {
      const res = await fetch(`${t.coreUrl}${p}`);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const text = await res.text();
      assert.ok(!text.includes(CORE_KEY) && !text.includes(GW_KEY), `${p} must not contain keys`);
    }
    assert.equal((await fetch(`${t.coreUrl}/ui/../src/server.mjs`)).status, 401, 'no other file is reachable without a key');
    assert.equal((await fetch(`${t.coreUrl}/ui/secrets`)).status, 401);
  } finally { t.close(); }
});

test('login code needs the core key, works once, and yields a session that can use the API but not mint codes', async () => {
  const t = await setup();
  try {
    const post = (p, headers, body) => fetch(`${t.coreUrl}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
    assert.equal((await post('/ui/login-code', {})).status, 401);
    assert.equal((await post('/ui/session', {}, { code: 'guess' })).status, 401);
    const { code } = await (await post('/ui/login-code', { authorization: `Bearer ${CORE_KEY}` })).json();
    const first = await post('/ui/session', {}, { code });
    assert.equal(first.status, 200);
    const { token } = await first.json();
    assert.notEqual(token, CORE_KEY);
    assert.equal((await post('/ui/session', {}, { code })).status, 401, 'a login code works only once');
    const models = await fetch(`${t.coreUrl}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(models.status, 200);
    const list = (await models.json()).data;
    assert.ok(list.every(m => 'limits' in m && 'upstream' in m));
    const res = await t.chat({ model: 'free-a', messages: msg }, token);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal((await t.chat({ model: 'paid-a', messages: msg }, token)).status, 403, 'a session is still bound by FREE_ONLY');
    assert.equal((await post('/ui/login-code', { authorization: `Bearer ${token}` })).status, 403, 'a session cannot mint login codes');
    assert.ok(!fs.readFileSync(t.ledger.ledgerFile, 'utf8').includes(token), 'ledger must not contain session tokens');
  } finally { t.close(); }
});

test('requests for a non-loopback host name or from another website are refused', async () => {
  const t = await setup();
  try {
    const auth = { authorization: `Bearer ${CORE_KEY}` };
    const port = new URL(t.coreUrl).port;
    const evilHost = await rawRequest(t.coreUrl, { pathName: '/v1/models', headers: { ...auth, host: `evil.example:${port}` } });
    assert.equal(evilHost.status, 403);
    assert.match(evilHost.text, /bad_host/);
    const crossSite = await rawRequest(t.coreUrl, { method: 'POST', pathName: '/v1/chat/completions', headers: { ...auth, host: `127.0.0.1:${port}`, origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'free-a', messages: msg }) });
    assert.equal(crossSite.status, 403);
    assert.match(crossSite.text, /cross_origin/);
    assert.equal(t.state.calls.length, 0, 'a cross-site request must never reach the gateway');
    const sameSite = await rawRequest(t.coreUrl, { pathName: '/v1/models', headers: { ...auth, host: `localhost:${port}`, origin: `http://localhost:${port}` } });
    assert.equal(sameSite.status, 200);
  } finally { t.close(); }
});

test('saved chats: create, list, read, replace, delete; bad ids and bad content are refused', async () => {
  const t = await setup();
  try {
    const call = (method, p, body) => fetch(`${t.coreUrl}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${CORE_KEY}` }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await fetch(`${t.coreUrl}/ui/chats`)).status, 401, 'saved chats need a key or session');
    assert.deepEqual((await (await call('GET', '/ui/chats')).json()).chats, []);
    const chat = { title: '  First   question  ', model: 'free-a', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello', model: 'free-a', meta: 'served by p/free-a', reasoning: 'thinking', extra: 'dropped' }] };
    assert.equal((await call('PUT', '/ui/chats/abcdef123456', chat)).status, 200);
    const list = (await (await call('GET', '/ui/chats')).json()).chats;
    assert.deepEqual(list.map(c => [c.id, c.title, c.messages]), [['abcdef123456', 'First question', 2]]);
    const got = await (await call('GET', '/ui/chats/abcdef123456')).json();
    assert.equal(got.messages[1].reasoning, 'thinking');
    assert.equal(got.messages[1].extra, undefined, 'unknown fields are not stored');
    for (const bad of ['..%2F..%2Fsecrets', 'ABC', 'short', 'a'.repeat(41), 'abc.def12345']) {
      assert.equal((await call('GET', `/ui/chats/${bad}`)).status, 400, bad);
    }
    assert.equal((await call('PUT', '/ui/chats/abcdef123456', { messages: [] })).status, 400);
    assert.equal((await call('PUT', '/ui/chats/abcdef123456', { messages: [{ role: 'system', content: 'x' }] })).status, 400);
    assert.equal((await call('PUT', '/ui/chats/abcdef123456', { messages: [{ role: 'user', content: 'x'.repeat(2200000) }] })).status, 413);
    assert.equal((await call('GET', '/ui/chats/zzzzzzzzzzzz')).status, 404);
    const files = fs.readdirSync(path.join(t.ledger.dataDir, 'chats'));
    assert.deepEqual(files, ['abcdef123456.json']);
    assert.equal((await call('DELETE', '/ui/chats/abcdef123456')).status, 200);
    assert.deepEqual((await (await call('GET', '/ui/chats')).json()).chats, []);
  } finally { t.close(); }
});

test('usage page data counts answered, refused and limited requests per model against the daily limit', async () => {
  const t = await setup();
  try {
    await (await t.chat({ model: 'free-a', messages: msg })).text();
    await (await t.chat({ model: 'free-a', messages: msg })).text();
    await (await t.chat({ model: 'paid-a', messages: msg })).text();
    t.state.mode = '429';
    await (await t.chat({ model: 'free-b', messages: msg })).text();
    const data = await (await fetch(`${t.coreUrl}/ui/usage`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    const by = Object.fromEntries(data.models.map(m => [m.id, m]));
    // The fake clock is fixed in the past, so 'today' starts before these real-time rows.
    assert.equal(by['free-a'].today.answered, 2);
    assert.equal(by['free-a'].today.tokens, 12);
    assert.equal(by['free-b'].today.limited, 1);
    assert.equal(by['free-b'].today.answered, 0);
    assert.equal(by['paid-a'].today.refused, 1);
    assert.equal(by['paid-a'].usable, false);
    assert.ok('requestsPerDay' in by['free-a']);
    assert.match(data.note, /estimates/);
  } finally { t.close(); }
});

test('config refuses to switch FREE_ONLY off, to bind off-loopback, or to start without keys', () => {
  const paths = { secretsFile: path.join(os.tmpdir(), 'does-not-exist.env'), dataDir: os.tmpdir(), registryFile: 'x' };
  const ok = { CORE_API_KEY: CORE_KEY, GATEWAY_KEY: GW_KEY };
  assert.equal(loadConfig(ok, paths).freeOnly, true);
  assert.equal(loadConfig(ok, paths).host, '127.0.0.1');
  assert.throws(() => loadConfig({ ...ok, FREE_ONLY: '0' }, paths), /cannot be switched off/);
  assert.throws(() => loadConfig({ ...ok, CORE_HOST: '0.0.0.0' }, paths), /loopback/);
  assert.throws(() => loadConfig({ GATEWAY_KEY: GW_KEY }, paths), /CORE_API_KEY/);
  assert.throws(() => loadConfig({ CORE_API_KEY: CORE_KEY }, paths), /GATEWAY_KEY/);
});

/** A core with a fake web search service behind it. */
async function searchSetup({ key = 'tvly-test', mode = { v: 'ok' } } = {}) {
  const seen = [];
  const search = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      if (mode.v === '401') { res.writeHead(401); return res.end('{}'); }
      if (mode.v === '432') { res.writeHead(432); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: [
        { title: 'Good   page', url: 'https://example.org/a', content: 'Useful text.' },
        { title: 'Script link', url: 'javascript:alert(1)', content: 'bad' },
        { title: 'No text', url: 'https://example.org/b', content: '' },
        { title: '', url: 'http://example.org/c', content: 'x'.repeat(5000) },
      ] }));
    });
  });
  const searchUrl = await listen(search);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-search-'));
  const ledger = new Ledger(dataDir);
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', timeoutMs: 5000, maxBodyBytes: 1024 * 1024, searchKey: key, searchUrl };
  const core = createServer({ cfg, registry: validateRegistry({ models: [] }), ledger, now: () => NOW });
  const coreUrl = await listen(core);
  const call = (pathname, init = {}, k = CORE_KEY) => fetch(coreUrl + pathname, { ...init, headers: { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k}` } : {}) } });
  return { seen, ledger, call, mode, close: () => { core.close(); search.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('research: a search needs the core key, sends only the question, and returns cleaned http(s) results', async () => {
  const t = await searchSetup();
  try {
    assert.equal((await t.call('/ui/search', { method: 'POST', body: '{"query":"x"}' }, null)).status, 401);
    const res = await t.call('/ui/search', { method: 'POST', body: JSON.stringify({ query: '  what   is new  ', extra: 'ignored' }) });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.query, 'what is new');
    assert.deepEqual(j.results.map(r => [r.n, r.title, r.url]), [[1, 'Good page', 'https://example.org/a'], [2, 'http://example.org/c', 'http://example.org/c']]);
    assert.equal(j.results[1].snippet.length, 1500);
    assert.equal(j.usedThisMonth, 1);
    assert.equal(t.seen.length, 1);
    assert.equal(t.seen[0].auth, 'Bearer tvly-test');
    assert.equal(t.seen[0].body.query, 'what is new');
    assert.equal(t.seen[0].body.search_depth, 'basic');
    assert.equal(JSON.stringify(t.seen[0].body).includes(CORE_KEY), false);
    const status = await (await t.call('/ui/search-status')).json();
    assert.equal(status.configured, true);
    assert.equal(status.usedThisMonth, 1);
  } finally { t.close(); }
});

test('research: no key, an empty question, a refused key and an exhausted allowance each give a clear error', async () => {
  const none = await searchSetup({ key: '' });
  try {
    const res = await none.call('/ui/search', { method: 'POST', body: '{"query":"x"}' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'search_not_configured');
    assert.equal((await (await none.call('/ui/search-status')).json()).configured, false);
    assert.equal(none.seen.length, 0);
  } finally { none.close(); }
  const t = await searchSetup();
  try {
    const empty = await t.call('/ui/search', { method: 'POST', body: '{"query":"   "}' });
    assert.equal(empty.status, 400);
    assert.equal(t.seen.length, 0);
    t.mode.v = '401';
    const bad = await t.call('/ui/search', { method: 'POST', body: '{"query":"x"}' });
    assert.equal(bad.status, 502);
    assert.equal((await bad.json()).error.code, 'search_auth_failed');
    t.mode.v = '432';
    const out = await t.call('/ui/search', { method: 'POST', body: '{"query":"x"}' });
    assert.equal(out.status, 429);
    assert.equal((await out.json()).error.code, 'search_quota_exhausted');
    assert.equal((await (await t.call('/ui/search-status')).json()).usedThisMonth, 0);
  } finally { t.close(); }
});

/** A core with a stand-in image/video engine (a small script that writes a file where it is told to). */
async function mediaSetup({ failFirst = false, install = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-media-'));
  const mediaDir = path.join(dataDir, 'engine');
  fs.mkdirSync(mediaDir, { recursive: true });
  const calls = path.join(dataDir, 'calls.log');
  const script = path.join(mediaDir, 'fake-engine.cjs');
  fs.writeFileSync(script, `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');
if(${failFirst} && !a.includes('--offload-to-cpu')){console.error('out of device memory');process.exit(1);}
fs.writeFileSync(a[a.indexOf('-o')+1],Buffer.alloc(300,1));`);
  const model = path.join(mediaDir, 'model.bin'); fs.writeFileSync(model, 'x');
  if (install) fs.writeFileSync(path.join(mediaDir, 'manifest.json'), JSON.stringify({ engine: { exe: process.execPath, prefixArgs: [script] },
    image: { name: 'test-image', diffusion: model, vae: model, llm: model }, video: { name: 'test-video', diffusion: model, vae: model, t5xxl: model } }));
  const ledger = new Ledger(dataDir);
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', timeoutMs: 5000, maxBodyBytes: 1024 * 1024, mediaDir };
  const core = createServer({ cfg, registry: validateRegistry({ models: [] }), ledger, now: () => NOW });
  const coreUrl = await listen(core);
  const call = (pathname, init = {}, k = CORE_KEY) => fetch(coreUrl + pathname, { ...init, headers: { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k}` } : {}) } });
  const engineCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  return { call, ledger, engineCalls, close: () => { core.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('media: an image is made by the local engine with the prompt as one plain argument, then served only to a signed-in caller', async () => {
  const t = await mediaSetup();
  try {
    assert.equal((await t.call('/ui/image', { method: 'POST', body: '{"prompt":"x"}' }, null)).status, 401);
    const nasty = 'a bike"; rm -rf / & del * $(whoami) --output evil.png';
    const res = await t.call('/ui/image', { method: 'POST', body: JSON.stringify({ prompt: nasty, size: 'wide', seed: 7 }) });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.match(j.file, /^[a-f0-9]{24}\.png$/);
    assert.deepEqual([j.kind, j.width, j.height, j.seed, j.lowMemory, j.model], ['image', 1280, 720, 7, false, 'test-image']);
    const [a] = t.engineCalls();
    assert.equal(a[a.indexOf('-p') + 1], nasty);                       // passed through untouched, as a single argument
    assert.equal(a.filter(x => x === '-o').length, 1);
    assert.deepEqual([a[a.indexOf('-W') + 1], a[a.indexOf('-H') + 1], a[a.indexOf('--steps') + 1]], ['1280', '720', '8']);
    const got = await t.call('/ui/media/' + j.file);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.equal((await got.arrayBuffer()).byteLength, 300);
    assert.equal((await t.call('/ui/media/' + j.file, {}, null)).status, 401);
    for (const bad of ['..%2F..%2Fsecrets%2Fcore.env', 'manifest.json', 'aaaaaaaaaaaaaaaaaaaaaaaa.exe', '000000000000000000000000.png']) {
      assert.equal((await t.call('/ui/media/' + bad)).status, 404, bad);
    }
    assert.equal(t.ledger.rows().at(-1).route, 'media.image');
    const st = await (await t.call('/ui/media-status')).json();
    assert.deepEqual([st.image, st.video, st.busy], [true, true, null]);
  } finally { t.close(); }
});

test('media: video uses the video settings; a failed first try is retried once in low-memory mode; missing install and empty prompt are clear errors', async () => {
  const t = await mediaSetup({ failFirst: true });
  try {
    const res = await t.call('/ui/video', { method: 'POST', body: JSON.stringify({ prompt: 'a bike riding', size: 'small' }) });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.match(j.file, /^[a-f0-9]{24}\.webm$/);
    assert.deepEqual([j.width, j.height, j.frames, j.lowMemory], [480, 272, 17, true]);
    const calls = t.engineCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes('--offload-to-cpu'), false);
    assert.equal(calls[1].includes('--offload-to-cpu'), true);
    assert.deepEqual(calls[1].slice(0, 2), ['-M', 'vid_gen']);
    assert.equal((await t.call('/ui/image', { method: 'POST', body: '{"prompt":"   "}' })).status, 400);
  } finally { t.close(); }
  const none = await mediaSetup({ install: false });
  try {
    const res = await none.call('/ui/image', { method: 'POST', body: '{"prompt":"x"}' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'media_not_installed');
    assert.equal((await (await none.call('/ui/media-status')).json()).image, false);
  } finally { none.close(); }
});

test('media: a photo can be changed (image to image); only real PNG or JPEG files are accepted; the larger video model must be installed', async () => {
  const t = await mediaSetup();
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]).toString('base64');
    const res = await t.call('/ui/image', { method: 'POST', body: JSON.stringify({ prompt: 'make it night', photo: 'data:image/png;base64,' + png, strength: 0.8 }) });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.deepEqual([j.fromPhoto, j.strength], [true, 0.8]);
    const a = t.engineCalls().at(-1);
    assert.match(a[a.indexOf('-i') + 1], /in-[a-f0-9]{16}\.png$/);
    assert.equal(a[a.indexOf('--strength') + 1], '0.8');
    assert.equal(fs.existsSync(a[a.indexOf('-i') + 1]), false);              // the uploaded copy is removed afterwards
    const notPhoto = await t.call('/ui/image', { method: 'POST', body: JSON.stringify({ prompt: 'x', photo: Buffer.from('MZ this is a program').toString('base64') }) });
    assert.equal(notPhoto.status, 400);
    assert.equal((await notPhoto.json()).error.code, 'bad_photo');
    const hq = await t.call('/ui/video', { method: 'POST', body: JSON.stringify({ prompt: 'x', size: 'hq' }) });
    assert.equal(hq.status, 503);
    assert.equal((await (await t.call('/ui/media-status')).json()).videoHq, false);
  } finally { t.close(); }
});

test('files: document excerpts are found locally, carry the local-only mark, and are refused for every cloud model', async () => {
  const t = await setup();
  t.call = (pathname, init = {}, k = CORE_KEY) => fetch(t.coreUrl + pathname, { ...init, headers: { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k}` } : {}) } });
  try {
    const none = await t.call('/ui/docs/search', { method: 'POST', body: '{"query":"credit"}' });
    assert.equal(none.status, 503);
    const dir = path.join(t.ledger.dataDir, 'docs');
    fs.mkdirSync(dir, { recursive: true });
    const chunks = [{ file: 'policy.docx', where: 'document', text: 'Customers get 45 days of credit before orders are held.' },
      { file: 'ledger.xlsx', where: 'sheet "Ledger"', text: 'Row 2: Customer=Sri Balaji Motors; Invoice No=INV-1042; Amount=125000.5' },
      { file: 'notes.md', where: 'document', text: 'The Vijayawada branch asked for two extra delivery vans.' }];
    fs.writeFileSync(path.join(dir, 'chunks.jsonl'), chunks.map(c => JSON.stringify(c)).join('\n'));
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ folder: 'D:\\Docs', builtAt: NOW.toISOString(), files: [{ path: 'policy.docx' }, { path: 'ledger.xlsx' }, { path: 'notes.md' }], embedModel: null, dims: 0 }));
    assert.equal((await t.call('/ui/docs/search', { method: 'POST', body: '{"query":"x"}' }, null)).status, 401);
    const st = await (await t.call('/ui/docs-status')).json();
    assert.deepEqual([st.ready, st.files, st.chunks, st.semantic], [true, 3, 3, false]);
    const res = await t.call('/ui/docs/search', { method: 'POST', body: JSON.stringify({ query: 'What did INV-1042 come to for Balaji?' }) });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.results[0].file, 'ledger.xlsx');
    assert.ok(j.results.every(r => r.text.startsWith('[AIHUBPRO-LOCAL-ONLY] ')));
    const marked = [{ role: 'system', content: 'Excerpts:\n' + j.results[0].text }, { role: 'user', content: 'What did INV-1042 come to?' }];
    const cloud = await t.chat({ model: 'free-a', messages: marked });
    assert.equal(cloud.status, 403);
    assert.equal((await cloud.json()).error.code, 'local_only');
    assert.equal(t.state.calls.length, 0);                                     // nothing reached the gateway
    const parts = await t.chat({ model: 'free-b', messages: [{ role: 'user', content: [{ type: 'text', text: j.results[0].text }] }] });
    assert.equal(parts.status, 403);
    assert.equal(t.state.calls.length, 0);
    const local = await t.chat({ model: 'local-a', messages: marked });
    assert.equal(local.status, 200);
    assert.equal(t.state.ollamaCalls, 1);                                       // the local model did receive it
    assert.equal(t.ledger.rows().filter(r => r.policy === 'local_only').length, 2);
  } finally { t.close(); }
});

test('role presets: the page gets the list, each with an id, a name and a prompt; a key is required', async () => {
  const t = await setup();
  try {
    const denied = await fetch(`${t.coreUrl}/ui/roles`);
    assert.equal(denied.status, 401);
    const res = await fetch(`${t.coreUrl}/ui/roles`, { headers: { authorization: `Bearer ${CORE_KEY}` } });
    assert.equal(res.status, 200);
    const { roles } = await res.json();
    assert.ok(roles.length >= 5);
    assert.equal(roles[0].id, 'general');
    assert.equal(roles[0].prompt, '');
    for (const r of roles) { assert.match(r.id, /^[a-z0-9-]+$/); assert.equal(typeof r.name, 'string'); assert.equal(typeof r.prompt, 'string'); }
    assert.ok(roles.find(r => r.id === 'sales').prompt.length > 100);
  } finally { t.close(); }
});

test('usage: month-to-date totals are grouped by the provider that answered, with reported tokens', async () => {
  const t = await setup();
  try {
    await t.chat({ model: 'free-a', messages: [{ role: 'user', content: 'hi' }] });
    await t.chat({ model: 'free-b', messages: [{ role: 'user', content: 'hi' }] });
    t.state.mode = '429';
    await t.chat({ model: 'free-a', messages: [{ role: 'user', content: 'hi' }] });
    await t.chat({ model: 'paid-a', messages: [{ role: 'user', content: 'hi' }] });   // refused by policy: not counted
    // A row from last month must not be counted.
    t.ledger.record({ ts: '2026-10-20T10:00:00.000Z', route: 'chat.completions', model: 'free-a', servedBy: 'p/free-a', outcome: 'success', usage: { source: 'provider', input: 500, output: 500, total: 1000 } });
    t.ledger.record({ ts: NOW.toISOString(), route: 'web.search', model: 'web-search:tavily', outcome: 'success' });
    const data = await (await fetch(`${t.coreUrl}/ui/usage`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    assert.ok(Array.isArray(data.month));
    const p = data.month.find(x => x.provider === 'p');
    assert.equal(p.answered, 2);
    assert.equal(p.limited, 1);
    assert.equal(p.tokens, 12);
    assert.equal(p.input, 10);
    assert.equal(p.output, 2);
    assert.equal(p.days, 1);
    const s = data.month.find(x => x.provider === 'web search');
    assert.equal(s.answered, 1);
    assert.equal(s.tokensUnreported, 0);
    assert.match(s.allowance, /1,000/);
    assert.ok(Date.parse(data.monthSince) <= NOW.getTime());
  } finally { t.close(); }
});

test('usage: answers from a model on this PC are counted under "this PC", together with local pictures and document searches', async () => {
  const t = await setup();
  try {
    t.ledger.record({ ts: NOW.toISOString(), route: 'chat.completions', model: 'local-a', servedBy: 'local/local-a', outcome: 'success', usage: { source: 'provider', input: 10, output: 5, total: 15 } });
    t.ledger.record({ ts: NOW.toISOString(), route: 'media.image', model: 'local-image', outcome: 'success' });
    const data = await (await fetch(`${t.coreUrl}/ui/usage`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    assert.equal(data.month.find(x => x.provider === 'local'), undefined);
    const pc = data.month.find(x => x.provider === 'this PC');
    assert.equal(pc.answered, 2);
    assert.equal(pc.tokens, 15);
    assert.match(pc.allowance, /No limit/);
  } finally { t.close(); }
});

/** A core with stand-in speech engines: small scripts that record how they were called. */
async function audioSetup({ install = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-audio-'));
  const audioDir = path.join(dataDir, 'speech');
  fs.mkdirSync(audioDir, { recursive: true });
  const calls = path.join(dataDir, 'calls.log');
  const stt = path.join(audioDir, 'fake-stt.cjs');
  fs.writeFileSync(stt, `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({stt:a,wavThere:fs.existsSync(a[a.indexOf('-f')+1])})+'\\n');
fs.writeFileSync(a[a.indexOf('-of')+1]+'.txt','  Forty cases of engine oil.\\r\\n\\r\\n arrive on Monday. \\n');`);
  const worker = path.join(audioDir, 'fake-tts.cjs');
  fs.writeFileSync(worker, `const fs=require('fs');const [out,voice]=process.argv.slice(2);const text=fs.readFileSync(0,'utf8');
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({tts:text,voice,offline:process.env.AIHUBPRO_TTS_OFFLINE,lib:process.env.AIHUBPRO_TTS_LIB})+'\\n');
const b=Buffer.alloc(2000);b.write('RIFF',0,'latin1');b.write('WAVE',8,'latin1');fs.writeFileSync(out,b);`);
  const model = path.join(audioDir, 'model.bin'); fs.writeFileSync(model, 'x');
  if (install) fs.writeFileSync(path.join(audioDir, 'manifest.json'), JSON.stringify({ stt: { name: 'test-listen', exe: process.execPath, prefixArgs: [stt], model },
    tts: { name: 'test-voice', libDir: audioDir, modelId: 'test/voice', worker } }));
  const ledger = new Ledger(dataDir);
  const cfg = { coreApiKey: CORE_KEY, gatewayKey: GW_KEY, gatewayUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', timeoutMs: 5000, maxBodyBytes: 1024 * 1024, audioDir };
  const core = createServer({ cfg, registry: validateRegistry({ models: [] }), ledger, now: () => NOW });
  const coreUrl = await listen(core);
  const call = (pathname, init = {}, k = CORE_KEY) => fetch(coreUrl + pathname, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}), ...(k ? { authorization: `Bearer ${k}` } : {}) } });
  const engineCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  const wav = () => { const b = Buffer.alloc(4000); b.write('RIFF', 0, 'latin1'); b.write('WAVE', 8, 'latin1'); return b; };
  return { call, ledger, engineCalls, wav, dataDir, close: () => { core.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('speech to text: only a real WAV is accepted, the engine runs locally, the recording is deleted, and a key is required', async () => {
  const t = await audioSetup();
  try {
    assert.deepEqual((({ listen, speak }) => ({ listen, speak }))(await (await t.call('/ui/audio-status')).json()), { listen: true, speak: true });
    assert.equal((await t.call('/ui/transcribe', { method: 'POST', body: t.wav(), headers: { 'content-type': 'audio/wav' } }, null)).status, 401);
    const bad = await t.call('/ui/transcribe', { method: 'POST', body: Buffer.alloc(4000, 7), headers: { 'content-type': 'audio/wav' } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'bad_audio');
    assert.equal(t.engineCalls().length, 0);

    const res = await t.call('/ui/transcribe', { method: 'POST', body: t.wav(), headers: { 'content-type': 'audio/wav' } });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.text, 'Forty cases of engine oil.\narrive on Monday.');
    assert.equal(out.language, 'auto');
    const a = t.engineCalls()[0];
    assert.equal(a.wavThere, true);
    assert.equal(a.stt[a.stt.indexOf('-l') + 1], 'auto');
    assert.ok(!a.stt.includes('-tr'));
    // Nothing is kept: neither the recording nor the engine's text file.
    assert.deepEqual(fs.readdirSync(path.join(t.dataDir, 'audio')), []);

    const hi = await t.call('/ui/transcribe?language=hi&translate=1', { method: 'POST', body: t.wav(), headers: { 'content-type': 'audio/wav' } });
    assert.equal(hi.status, 200);
    const b = t.engineCalls()[1];
    assert.equal(b.stt[b.stt.indexOf('-l') + 1], 'hi');
    assert.ok(b.stt.includes('-tr'));
    // A made-up language value cannot reach the command line.
    await t.call('/ui/transcribe?language=--evil', { method: 'POST', body: t.wav(), headers: { 'content-type': 'audio/wav' } });
    assert.equal(t.engineCalls()[2].stt[t.engineCalls()[2].stt.indexOf('-l') + 1], 'auto');
    assert.equal(t.ledger.rows().filter(r => r.route === 'audio.listen' && r.outcome === 'success').length, 3);
    assert.ok(!JSON.stringify(t.ledger.rows()).includes('engine oil'));   // what was said is never logged
  } finally { t.close(); }
});

test('read aloud: text is cleaned, spoken by the local worker with downloads forbidden, and served only to a signed-in caller', async () => {
  const t = await audioSetup();
  try {
    assert.equal((await t.call('/ui/speak', { method: 'POST', body: '{"text":"   "}' })).status, 400);
    const res = await t.call('/ui/speak', { method: 'POST', body: JSON.stringify({ text: '## Plan\n**Call** the [dealer](https://example.com/x) today.\n```js\nrm -rf /\n```\nSee https://example.com/y [2]', voice: 'bm_george' }) });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.match(out.file, /^[a-f0-9]{24}\.wav$/);
    assert.equal(out.voice, 'bm_george');
    const c = t.engineCalls()[0];
    assert.equal(c.offline, '1');
    assert.equal(c.voice, 'bm_george');
    assert.ok(c.tts.includes('Call') && c.tts.includes('dealer') && c.tts.includes('code omitted'));
    assert.ok(!/rm -rf|https?:|[*#`\[\]]/.test(c.tts));
    // An unknown voice falls back to the default instead of reaching the worker.
    await t.call('/ui/speak', { method: 'POST', body: JSON.stringify({ text: 'hello', voice: '../../x' }) });
    assert.equal(t.engineCalls()[1].voice, 'af_heart');

    assert.equal((await t.call(`/ui/audio/${out.file}`, {}, null)).status, 401);
    const got = await t.call(`/ui/audio/${out.file}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'audio/wav');
    assert.equal((await got.arrayBuffer()).byteLength, 2000);
    assert.equal((await t.call('/ui/audio/..%2F..%2Fsecrets.wav')).status, 404);
    assert.ok(!JSON.stringify(t.ledger.rows()).includes('dealer'));
  } finally { t.close(); }
});

test('speech: without an install both features report "not installed" and nothing runs', async () => {
  const t = await audioSetup({ install: false });
  try {
    assert.deepEqual((({ listen, speak }) => ({ listen, speak }))(await (await t.call('/ui/audio-status')).json()), { listen: false, speak: false });
    assert.equal((await t.call('/ui/speak', { method: 'POST', body: '{"text":"hello"}' })).status, 503);
    assert.equal((await t.call('/ui/transcribe', { method: 'POST', body: t.wav(), headers: { 'content-type': 'audio/wav' } })).status, 503);
    assert.equal(t.engineCalls().length, 0);
  } finally { t.close(); }
});

test('media: with the editing model installed an attached photo is edited at its own shape; the largest video model uses both of its files', async () => {
  const { engineArgs, editSize, photoSize } = await import('../src/media.mjs');
  const png = Buffer.alloc(64); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png); png.writeUInt32BE(1600, 16); png.writeUInt32BE(900, 20);
  assert.deepEqual(photoSize(png), { w: 1600, h: 900 });
  const [w, h] = editSize({ w: 1600, h: 900 });
  assert.ok(w % 16 === 0 && h % 16 === 0 && Math.abs(w / h - 16 / 9) < 0.05 && w * h > 900000 && w * h < 1200000);
  assert.deepEqual(editSize(null), [1024, 1024]);
  const m = { edit: { diffusion: 'E', vae: 'V', llm: 'L' }, videomax: { diffusion: 'LOW', highNoise: 'HIGH', vae: 'WV', t5xxl: 'T5' } };
  const e = engineArgs('image', m, { prompt: 'make it blue', out: 'o.png', seed: 1, width: w, height: h, init: 'in.png', edit: true });
  assert.equal(e[e.indexOf('-r') + 1], 'in.png');
  assert.equal(e[e.indexOf('--steps') + 1], '4');
  assert.equal(e[e.indexOf('--diffusion-model') + 1], 'E');
  assert.ok(!e.includes('--strength') && !e.includes('-i'));
  const v = engineArgs('video', m, { prompt: 'p', out: 'o.webm', seed: 1, width: 832, height: 480, frames: 33, videoKey: 'videomax' });
  assert.equal(v[v.indexOf('--diffusion-model') + 1], 'LOW');
  assert.equal(v[v.indexOf('--high-noise-diffusion-model') + 1], 'HIGH');
  assert.equal(v[v.indexOf('--vae') + 1], 'WV');
});

test('files: totals and counts come from every row of the spreadsheet, are exact, and carry the local-only mark', async () => {
  const { parseCsv, parseNumber, summarise } = await import('../src/tables.mjs');
  const { extractFile } = await import('../src/extract.mjs');
  assert.deepEqual(['1,25,000.50', 'Rs. 4,000', '(250)', '12-11-2026', 'abc', ''].map(parseNumber), [125000.5, 4000, -250, null, null, null]);
  assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\n\n1,2'), [['a', 'b'], ['x, y', 'say "hi"'], ['1', '2']]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aihubpro-tables-'));
  const t = await setup();
  t.call = (pathname, init = {}, k = CORE_KEY) => fetch(t.coreUrl + pathname, { ...init, headers: { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k}` } : {}) } });
  try {
    // 300 receipts: far more than the eight excerpts a search returns.
    const lines = ['Receipt No,Date,Customer,DSR,Amount'];
    let total = 0, balaji = 0, ravi = 0;
    for (let i = 0; i < 300; i++) {
      const cust = i % 50 === 0 ? 'Sri Balaji Motors' : `Customer ${i}`, dsr = i % 3 === 0 ? 'Ravi' : 'Kiran', amount = 1000 + i * 7.5;
      total += amount; if (cust === 'Sri Balaji Motors') balaji += amount; if (dsr === 'Ravi') ravi += amount;
      lines.push(`${1117160419000 + i},11/17/2026,${cust},${dsr},"${amount.toLocaleString('en-IN')}"`);
    }
    const csv = path.join(tmp, 'receipts.csv'); fs.writeFileSync(csv, lines.join('\n'));
    const sec = await extractFile(csv);
    assert.equal(sec[0].table.rows.length, 300);
    assert.deepEqual(sec[0].table.columns, ['Receipt No', 'Date', 'Customer', 'DSR', 'Amount']);
    const table = { file: 'receipts.csv', where: 'table', ...sec[0].table };
    const fmt = n => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    const text = summarise(table, 'What is the total for Sri Balaji Motors, and the total by DSR?');
    assert.ok(text.includes(`Total of "Amount": ${fmt(total)} over 300 rows`), text.slice(0, 300));
    assert.ok(text.includes(`Rows where "Customer" is "Sri Balaji Motors": 6; totals: "Amount" ${fmt(balaji)}`));
    assert.ok(text.includes(`- Ravi: 100 rows, ${fmt(ravi)}`));
    assert.ok(!/Total of "Receipt No"/.test(text));                    // receipt numbers are not amounts
    assert.ok(summarise(table, 'how much did balaji pay').includes('Rows where "Customer" is "Sri Balaji Motors": 6'));   // one distinctive word is enough

    const dir = path.join(t.ledger.dataDir, 'docs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'chunks.jsonl'), JSON.stringify({ file: 'receipts.csv', where: 'table', text: lines.slice(0, 9).join('\n') }) + '\n');
    fs.writeFileSync(path.join(dir, 'tables.jsonl'), JSON.stringify(table) + '\n');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ folder: 'D:\\Docs', builtAt: NOW.toISOString(), files: [{ path: 'receipts.csv' }], embedModel: null, dims: 0 }));
    const j = await (await t.call('/ui/docs/search', { method: 'POST', body: JSON.stringify({ query: 'total receipts for Sri Balaji Motors' }) })).json();
    assert.equal(j.calc.length, 1);
    assert.equal(j.calc[0].rows, 300);
    assert.ok(j.calc[0].text.startsWith('[AIHUBPRO-LOCAL-ONLY]\n'));
    assert.ok(j.calc[0].text.includes(fmt(balaji)));
    // The figures are as private as the excerpts: a cloud model is refused them.
    const cloud = await t.chat({ model: 'free-a', messages: [{ role: 'system', content: j.calc[0].text }, { role: 'user', content: 'total?' }] });
    assert.equal(cloud.status, 403);
    assert.equal((await cloud.json()).error.code, 'local_only');
  } finally { t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('renewal: a confirmed provider is renewed from today, a billable one is refused, and the usage page shows the days left', async () => {
  const { expiry, applyRenewal } = await import('../tools/renew.mjs');
  const mk = (id, provider, verifiedOn, extra = {}) => ({ id, provider, upstream: 'gateway', routedVia: `${provider}/${id}`, status: 'verified_free', evidence: 'No payment method.', verifiedOn, ...extra });
  const reg = { recheckDays: 30, models: [mk('a', 'groq', '2026-10-20'), mk('b', 'groq', '2026-11-01'), mk('c', 'nvidia', '2026-11-10'),
    mk('l', 'local', '2026-10-20', { upstream: 'ollama' }), { id: 'x', provider: 'groq', upstream: 'gateway', routedVia: 'groq/x', status: 'unknown' }] };
  const before = expiry(reg, NOW);
  assert.deepEqual(before.map(g => [g.provider, g.models, g.daysLeft]), [['groq', 2, 4], ['local', 1, 4], ['nvidia', 1, 25]]);
  const done = applyRenewal(reg, { groq: true, local: true, nvidia: false }, '2026-11-15');
  assert.equal(done.length, 3);
  assert.deepEqual(reg.models.map(m => [m.id, m.status, m.verifiedOn ?? null]), [['a', 'verified_free', '2026-11-15'], ['b', 'verified_free', '2026-11-15'], ['c', 'unknown', '2026-11-10'], ['l', 'verified_free', '2026-11-15'], ['x', 'unknown', null]]);
  assert.match(reg.models[0].evidence, /Owner re-confirmed on 2026-11-15/);
  assert.match(reg.models[2].note, /payment method/);
  validateRegistry(reg);
  // Renewing twice does not pile up "re-confirmed" sentences.
  applyRenewal(reg, { groq: true }, '2026-11-16');
  assert.equal(reg.models[0].evidence.match(/Owner re-confirmed/g).length, 1);

  const t = await setup();
  try {
    const data = await (await fetch(`${t.coreUrl}/ui/usage`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).json();
    assert.equal(data.approvals.recheckDays, 30);
    assert.ok(data.approvals.providers.length >= 1);
    for (const p of data.approvals.providers) { assert.equal(typeof p.daysLeft, 'number'); assert.ok(p.models >= 1); }
  } finally { t.close(); }
});

test('read aloud: Hindi and Telugu text goes to the Indian-language engine on one line; English is unaffected; pictures are refused for cloud models', async () => {
  const { scriptOf } = await import('../src/audio.mjs');
  assert.deepEqual(['नमस्ते, आपका ऑर्डर कल पहुँचेगा', 'నమస్కారం మీ ఆర్డర్ రేపు', 'Hello, order 12 is ready', 'Deliver to नमस्ते store today and tomorrow, as agreed earlier'].map(scriptOf), ['hi', 'te', null, null]);
  const t = await audioSetup();
  try {
    const piper = path.join(t.dataDir, 'speech', 'fake-piper.cjs');
    fs.writeFileSync(piper, `const fs=require('fs');const a=process.argv.slice(2);const text=fs.readFileSync(0,'utf8');
fs.appendFileSync(${JSON.stringify(path.join(t.dataDir, 'calls.log'))},JSON.stringify({piper:a.filter(x=>!x.endsWith('.wav')),text})+'\\n');
const b=Buffer.alloc(3000);b.write('RIFF',0,'latin1');b.write('WAVE',8,'latin1');fs.writeFileSync(a[a.indexOf('--output_file')+1],b);`);
    const man = path.join(t.dataDir, 'speech', 'manifest.json'), voice = path.join(t.dataDir, 'speech', 'hi.onnx');
    fs.writeFileSync(voice, 'x');
    const m = JSON.parse(fs.readFileSync(man, 'utf8')); m.piper = { exe: process.execPath, prefixArgs: [piper], voices: { hi: voice, te: path.join(t.dataDir, 'missing.onnx') } };
    fs.writeFileSync(man, JSON.stringify(m));
    assert.deepEqual((await (await t.call('/ui/audio-status')).json()).languages, ['en', 'hi']);   // the Telugu file is missing, so it is not offered
    const res = await t.call('/ui/speak', { method: 'POST', body: JSON.stringify({ text: '**नमस्ते**, आपका ऑर्डर कल सुबह पहुँचेगा।\n\nधन्यवाद।' }) });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.language, 'hi');
    const c = t.engineCalls().at(-1);
    assert.deepEqual(c.piper, ['--model', voice, '--output_file']);
    assert.ok(!c.text.trim().includes('\n') && c.text.includes('नमस्ते') && !c.text.includes('*'));
    assert.equal((await t.call(`/ui/audio/${out.file}`)).status, 200);
    // Telugu has no usable voice here, so it falls back to the English worker instead of failing.
    assert.equal((await t.call('/ui/speak', { method: 'POST', body: JSON.stringify({ text: 'నమస్కారం, మీ ఆర్డర్ రేపు చేరుతుంది' }) })).status, 200);
    assert.ok('tts' in t.engineCalls().at(-1));
  } finally { t.close(); }

  const s = await setup();
  try {
    const pic = [{ role: 'user', content: [{ type: 'text', text: 'read this' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }];
    const cloud = await s.chat({ model: 'free-a', messages: pic });
    assert.equal(cloud.status, 403);
    assert.equal((await cloud.json()).error.code, 'local_only');
    assert.equal(s.state.gatewayCalls ?? 0, 0);
    const local = await s.chat({ model: 'local-a', messages: pic });
    assert.equal(local.status, 200);
  } finally { s.close(); }
});
