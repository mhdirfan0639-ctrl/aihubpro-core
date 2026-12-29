import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { decide, localOffers } from './policy.mjs';
import { webSearch, SearchError } from './research.mjs';
import { Media, MediaError } from './media.mjs';
import { Audio, AudioError, MAX_AUDIO_BYTES } from './audio.mjs';
import { DocsIndex, carriesLocalOnly, LOCAL_ONLY_MARK } from './docs.mjs';
import { TableStore } from './tables.mjs';
import { readEnvFile } from './envfile.mjs';
import { CORE_DIR } from './config.mjs';
import { ChatStore } from './chats.mjs';
import { JobStore, JobError, jobSummary, routineSummary } from './jobs.mjs';
import { NightShift, upcomingNight } from './nightshift.mjs';
import { makeAsk, pickCouncil, quotaCheck, runCouncil } from './council.mjs';

const UI_DIR = path.join(CORE_DIR, 'ui');
// Fixed map of the only files the chat page may load. No path from the request is ever joined to disk.
const UI_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/ui/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui/app.css': ['app.css', 'text/css; charset=utf-8'],
};
const UI_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOGIN_CODE_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LONG_WAIT_MS = 45 * 60 * 1000;      // Night Shift: a long local answer may take many minutes
const LIMIT_PAUSE_MS = 10 * 60 * 1000;     // Ask three: leave a model alone for a while after it reports its limit

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function send(res, status, body, extra = {}) {
  res.writeHead(status, { ...JSON_HEADERS, ...extra });
  res.end(JSON.stringify(body));
}

function errorBody(type, code, message, extra = {}) {
  return { error: { type, code, message, ...extra } };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function usageFrom(obj) {
  const u = obj?.usage;
  if (!u || typeof u !== 'object') return { source: 'none' };
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  return { source: 'provider', input, output, total: Number(u.total_tokens ?? input + output) };
}

/**
 * Create the AIHubPro core HTTP server.
 * @param {{cfg: object, registry: object, ledger: import('./ledger.mjs').Ledger, fetchImpl?: typeof fetch, now?: () => Date}} deps
 */
export function createServer({ cfg, registry: registrySource, ledger, fetchImpl = fetch, now = () => new Date() }) {
  // The registry may be a plain object or a function returning the current one (so edits to the
  // approved list apply without a restart). It is refreshed at the start of every request.
  const dynamic = typeof registrySource === 'function';
  let registry = dynamic ? registrySource() : registrySource;

  const searchKey = () => {
    if (cfg.searchKey) return cfg.searchKey;
    try { return cfg.secretsFile ? (readEnvFile(cfg.secretsFile).TAVILY_API_KEY ?? '') : ''; } catch { return ''; }
  };
  const searchesThisMonth = () => {
    const t = now(); const start = new Date(t.getFullYear(), t.getMonth(), 1).getTime();
    return ledger.rows().filter(r => r.route === 'web.search' && r.outcome === 'success' && Date.parse(r.ts) >= start).length;
  };

  async function handleChat(req, res, requestId, who) {
    const started = Date.now();
    // Only the core's own background work (signed with the real key, never a browser session) may wait longer.
    const timeoutMs = who === 'key' && req.headers['x-aihubpro-long-wait'] === '1' ? (cfg.longTimeoutMs ?? LONG_WAIT_MS) : cfg.timeoutMs;
    const base = { ts: now().toISOString(), requestId, route: 'chat.completions' };

    let body;
    try {
      body = JSON.parse(await readBody(req, cfg.maxBodyBytes));
    } catch (err) {
      const status = err.status ?? 400;
      ledger.record({ ...base, model: null, outcome: 'invalid_request', status, latencyMs: Date.now() - started });
      return send(res, status, errorBody('invalid_request', 'bad_body', err.status ? err.message : 'Request body must be valid JSON.'));
    }

    const blocked = ledger.blocked();
    const decision = decide({ model: body?.model, registry, blocked, now: now() });
    if (!decision.allow) {
      ledger.record({ ...base, model: typeof body?.model === 'string' ? body.model : null, provider: decision.entry?.provider ?? null, outcome: 'denied', policy: decision.code, status: 403, latencyMs: Date.now() - started });
      return send(res, 403, errorBody('free_only_policy', decision.code, decision.message), { 'x-aihubpro-policy': `denied:${decision.code}` });
    }

    const entry = decision.entry;
    // Text taken from the user's own documents is marked local-only. It may go to a model on this PC and nowhere else.
    if (entry.upstream !== 'ollama' && carriesLocalOnly(body.messages)) {
      ledger.record({ ...base, model: entry.id, provider: entry.provider, outcome: 'denied', policy: 'local_only', status: 403, latencyMs: Date.now() - started });
      return send(res, 403, errorBody('local_only_policy', 'local_only', 'This message contains text from your own documents, which may only be sent to a model on this PC. Choose a local model.'), { 'x-aihubpro-policy': 'denied:local_only' });
    }
    // Pictures (invoices, cheques, screenshots) are read on this PC only, never by a cloud model.
    const hasPicture = Array.isArray(body.messages) && body.messages.some(m => Array.isArray(m?.content) && m.content.some(p => p?.type === 'image_url' || p?.type === 'input_image' || p?.type === 'image'));
    if (entry.upstream !== 'ollama' && hasPicture) {
      ledger.record({ ...base, model: entry.id, provider: entry.provider, outcome: 'denied', policy: 'local_only', status: 403, latencyMs: Date.now() - started });
      return send(res, 403, errorBody('local_only_policy', 'local_only', 'Pictures may only be read by a model on this PC. Choose the local picture-reading model.'), { 'x-aihubpro-policy': 'denied:local_only' });
    }
    const stream = body.stream === true;
    const isGateway = entry.upstream === 'gateway';
    const url = `${isGateway ? cfg.gatewayUrl : cfg.ollamaUrl}/v1/chat/completions`;
    const headers = { 'content-type': 'application/json' };
    if (isGateway) headers.authorization = `Bearer ${cfg.gatewayKey}`;
    const row = { ...base, model: entry.id, provider: entry.provider, upstream: entry.upstream, stream };

    // If the caller disconnects (for example the Stop button), cancel the upstream request too.
    const clientGone = new AbortController();
    res.on('close', () => { if (!res.writableEnded) clientGone.abort(); });

    let upstream;
    try {
      upstream = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...body, model: entry.gatewayModel ?? entry.id }),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), clientGone.signal]),
      });
    } catch (err) {
      if (clientGone.signal.aborted) {
        ledger.record({ ...row, outcome: 'client_aborted', status: 499, latencyMs: Date.now() - started });
        return res.end();
      }
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      ledger.record({ ...row, outcome: timedOut ? 'timeout' : 'upstream_unreachable', status: timedOut ? 504 : 502, latencyMs: Date.now() - started });
      const offers = isGateway ? localOffers(registry, blocked, now()) : [];
      const what = isGateway ? 'the gateway (the "1 - AIHubPro GATEWAY" window, needed for cloud models)' : 'Ollama (needed for local models)';
      return send(res, timedOut ? 504 : 502, errorBody('upstream_error', timedOut ? 'timeout' : 'unreachable',
        (timedOut ? `No answer from ${what} within ${Math.round(timeoutMs / 1000)} seconds.` : `Cannot reach ${what}. Start it and try again.`) +
        (offers.length ? ` Local models work without the gateway: ${offers.join(', ')}.` : ''),
        { local_models: offers }));
    }

    if (isGateway && upstream.status === 401) {
      // The gateway refused the key the core holds. Report it as the core's own configuration
      // problem so it is not mistaken for a wrong core API key, and never retry.
      await upstream.arrayBuffer().catch(() => {});
      ledger.record({ ...row, outcome: 'gateway_auth_failed', status: 502, latencyMs: Date.now() - started });
      return send(res, 502, errorBody('upstream_error', 'gateway_auth_failed',
        'The gateway rejected the gateway key stored in secrets/core.env (it may be outdated or mistyped). Run "npm run setup" again with the current unified key, then restart the core.'));
    }

    if (upstream.status === 429) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 600);
      const trail = upstream.headers.get('x-fallback-trail');
      const offers = localOffers(registry, blocked, now());
      ledger.record({ ...row, outcome: 'quota_exhausted', status: 429, latencyMs: Date.now() - started });
      return send(res, 429, errorBody('free_quota_exhausted', 'rate_limited',
        `The free allowance for "${entry.id}" is used up or rate-limited for now. No other provider was tried.` +
        (offers.length ? ` You can retry with an approved local model: ${offers.join(', ')}.` : ' No approved local model is registered yet.'),
        { local_models: offers, gateway_detail: detail || null, gateway_trail: trail || null }), { 'x-aihubpro-policy': 'ok' });
    }

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      ledger.record({ ...row, outcome: 'upstream_error', status: upstream.status, latencyMs: Date.now() - started });
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      return res.end(text);
    }

    // Which model actually served the request? Only the gateway reports this.
    let policy = 'ok';
    let servedBy = isGateway ? upstream.headers.get('x-routed-via') : `${entry.provider}/${entry.id}`;
    if (isGateway) {
      if (!servedBy) {
        policy = 'unverified';
      } else if (servedBy !== entry.routedVia) {
        const other = registry.models.find(m => m.routedVia === servedBy);
        const otherOk = other && decide({ model: other.id, registry, blocked, now: now() }).allow;
        if (otherOk) {
          policy = 'fallback';
        } else {
          policy = 'violation';
          ledger.block(entry.id, `Requested ${entry.routedVia} but the gateway served ${servedBy}, which is not an approved free model.`);
        }
      }
    }

    const outHeaders = {
      'content-type': upstream.headers.get('content-type') ?? (stream ? 'text/event-stream' : 'application/json'),
      'x-aihubpro-model': entry.id,
      'x-aihubpro-served-by': servedBy ?? 'unknown',
      'x-aihubpro-policy': policy,
      'x-request-id': requestId,
    };

    if (!stream) {
      const text = await upstream.text();
      let usage = { source: 'none' };
      try { usage = usageFrom(JSON.parse(text)); } catch { /* leave as none */ }
      ledger.record({ ...row, servedBy, policy, outcome: 'success', status: 200, latencyMs: Date.now() - started, usage });
      res.writeHead(200, outHeaders);
      return res.end(text);
    }

    // Streaming: pass bytes through unchanged, watching SSE data lines for a usage object.
    res.writeHead(200, { ...outHeaders, 'cache-control': 'no-cache' });
    let usage = { source: 'none' };
    let carry = '';
    let outcome = 'success';
    const decoder = new TextDecoder();
    try {
      for await (const chunk of upstream.body) {
        res.write(chunk);
        carry += decoder.decode(chunk, { stream: true });
        const lines = carry.split('\n');
        carry = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:') || !line.includes('"usage"')) continue;
          try {
            const u = usageFrom(JSON.parse(line.slice(5).trim()));
            if (u.source === 'provider') usage = u;
          } catch { /* partial or non-JSON line */ }
        }
      }
    } catch {
      outcome = clientGone.signal.aborted ? 'client_aborted' : 'stream_interrupted';
    }
    if (!res.writableEnded) res.end();
    ledger.record({ ...row, servedBy, policy, outcome, status: 200, latencyMs: Date.now() - started, usage });
  }

  // One-time login codes (from tools/open-chat.mjs) and browser sessions. Both live in memory only,
  // so restarting the core signs every browser page out.
  const chats = new ChatStore(ledger.dataDir);
  const docs = new DocsIndex(path.join(ledger.dataDir, 'docs'));
  const tables = new TableStore(path.join(ledger.dataDir, 'docs'));
  const audio = new Audio({ audioDir: cfg.audioDir ?? path.join(ledger.dataDir, 'no-audio'), outDir: path.join(ledger.dataDir, 'audio') });
  const media = new Media({ mediaDir: cfg.mediaDir ?? path.join(ledger.dataDir, 'no-media'), outDir: path.join(ledger.dataDir, 'media'), ollamaUrl: cfg.ollamaUrl, fetchImpl });
  // Role presets and provider notes: plain JSON files in core\config, re-read when they change.
  // A missing or broken file means "none", never an error on the chat page.
  const configDir = cfg.configDir ?? path.join(CORE_DIR, 'config');
  const cached = (file, fallback, clean) => {
    let at = -1, value = fallback;
    return () => {
      try {
        const m = fs.statSync(file).mtimeMs;
        if (m !== at) { value = clean(JSON.parse(fs.readFileSync(file, 'utf8'))); at = m; }
      } catch { value = fallback; at = -1; }
      return value;
    };
  };
  const roles = cached(path.join(configDir, 'roles.json'), [], j => (Array.isArray(j.roles) ? j.roles : [])
    .filter(r => r && /^[a-z0-9-]{1,40}$/.test(r.id ?? '') && typeof r.name === 'string' && typeof r.prompt === 'string')
    .slice(0, 40).map(r => ({ id: r.id, name: r.name.slice(0, 60), about: String(r.about ?? '').slice(0, 200), prompt: r.prompt.slice(0, 4000) })));
  const providerInfo = cached(path.join(configDir, 'providers.json'), {}, j => (j && typeof j === 'object' ? j : {}));
  // Ask three and Night Shift. Both send their questions through this core's own chat route (see council.mjs),
  // so every free-only and local-only rule, and the ledger, apply to them exactly as to the chat page.
  const councilPlan = cached(path.join(configDir, 'council.json'), {}, j => (j && typeof j === 'object' ? j : {}));
  let server;
  const selfUrl = () => `http://127.0.0.1:${server.address().port}`;
  const paused = new Map();          // model id -> time until which Ask three leaves it alone
  const askNow = makeAsk({ baseUrl: selfUrl, coreKey: cfg.coreApiKey, onLimit: id => paused.set(id, Date.now() + LIMIT_PAUSE_MS) });
  const nightExhausted = new Set();
  const jobs = new JobStore(path.join(ledger.dataDir, 'jobs'));
  try { jobs.recover(); } catch { /* an unreadable jobs folder must not stop the core */ }
  async function searchDocs(query, requestId) {
    const st = docs.status();
    if (!st.ready) return { failed: 'No documents have been indexed yet. Run: node tools\\docs-index.mjs <folder>', code: 'docs_not_indexed' };
    const embed = async text => {
      const r = await fetchImpl(`${cfg.ollamaUrl}/api/embed`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: st.embedModel, input: 'search_query: ' + text }), signal: AbortSignal.timeout(20000) });
      return r.ok ? (await r.json()).embeddings?.[0] ?? null : null;
    };
    const out = await docs.search(query, { k: 8, embed: st.semantic ? embed : undefined });
    ledger.record({ ts: now().toISOString(), requestId, route: 'docs.search', model: 'local-docs', outcome: 'success', status: 200, results: out.results.length, semantic: out.semantic });
    // Exact figures from the whole spreadsheets behind those excerpts, worked out here and marked local-only like the excerpts.
    const calc = tables.figures(query, [...new Set(out.results.map(r => r.file))]).map(c => ({ ...c, text: `${LOCAL_ONLY_MARK}\n${c.text}` }));
    return { ...out, calc };
  }
  const night = new NightShift({
    jobs, ledger, exhausted: nightExhausted, registry: () => registry, plan: councilPlan, roles, now,
    reportsDir: cfg.reportsDir ?? path.join(ledger.dataDir, 'reports'),
    ask: makeAsk({ baseUrl: selfUrl, coreKey: cfg.coreApiKey, longWait: true, onLimit: id => nightExhausted.add(id) }),
    searchDocs: q => searchDocs(q, crypto.randomUUID()).catch(err => ({ failed: `Document search could not run (${err?.message ?? err}).` })),
    searchWeb: async q => {
      const started = Date.now();
      const base = { ts: now().toISOString(), requestId: crypto.randomUUID(), route: 'web.search', model: 'web-search:tavily' };
      try {
        const out = await webSearch({ query: q, key: searchKey(), fetchImpl, url: cfg.searchUrl });
        ledger.record({ ...base, outcome: 'success', status: 200, results: out.results.length, latencyMs: Date.now() - started });
        return out;
      } catch (err) {
        if (!(err instanceof SearchError)) return { failed: 'the search service could not be used' };
        if (!['bad_query', 'search_not_configured'].includes(err.code)) ledger.record({ ...base, outcome: err.code === 'search_quota_exhausted' ? 'quota_exhausted' : 'upstream_error', status: err.status, latencyMs: Date.now() - started });
        return { failed: err.message };
      }
    },
    log: text => console.log(`[core] ${text}`),
  });
  const loginCodes = new Map();
  const sessions = new Map();
  const sweep = (map, t) => { for (const [k, exp] of map) if (exp <= t) map.delete(k); };

  function authorize(req) {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return null;
    if (safeEqual(token, cfg.coreApiKey)) return 'key';
    const exp = sessions.get(token);
    if (exp && exp > Date.now()) return 'session';
    return null;
  }

  server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    try {
      // Only answer requests addressed to a loopback name, and refuse cross-site browser requests.
      // This blocks DNS-rebinding and other-website attacks on the local port.
      const host = String(req.headers.host ?? '');
      const hostName = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
      if (!LOOPBACK_HOSTS.has(hostName.toLowerCase())) {
        return send(res, 403, errorBody('forbidden', 'bad_host', 'The AIHubPro core only answers on 127.0.0.1 or localhost.'));
      }
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) {
        return send(res, 403, errorBody('forbidden', 'cross_origin', 'Requests from other websites are not allowed.'));
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      if (dynamic) {
        try {
          registry = registrySource();
        } catch (err) {
          // Fail closed: an unreadable approved list refuses everything rather than trusting an old copy.
          return send(res, 503, errorBody('configuration', 'registry_invalid', `The approved list cannot be read, so every request is refused. ${err.message}`));
        }
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, freeOnly: true, approvedModels: registry.models.length });
      }

      // The chat page: static files only, no secrets in them.
      if (req.method === 'GET' && UI_FILES[url.pathname]) {
        const [file, type] = UI_FILES[url.pathname];
        let content;
        try { content = fs.readFileSync(path.join(UI_DIR, file)); } catch { return send(res, 404, errorBody('not_found', 'ui_missing', 'The chat page files are missing from core\\ui.')); }
        res.writeHead(200, { 'content-type': type, ...UI_HEADERS });
        return res.end(content);
      }
      // Exchange a one-time login code for a browser session. The code itself is the credential here.
      if (req.method === 'POST' && url.pathname === '/ui/session') {
        let code = '';
        try { code = String(JSON.parse(await readBody(req, 4096)).code ?? ''); } catch { /* handled below */ }
        const t = Date.now();
        sweep(loginCodes, t); sweep(sessions, t);
        if (!code || !loginCodes.has(code)) return send(res, 401, errorBody('authentication', 'bad_code', 'That login code is wrong, already used, or older than one minute.'));
        loginCodes.delete(code);
        const token = `aihubpro-session-${crypto.randomBytes(32).toString('hex')}`;
        sessions.set(token, t + SESSION_TTL_MS);
        return send(res, 200, { token, expiresAt: new Date(t + SESSION_TTL_MS).toISOString() }, { 'cache-control': 'no-store' });
      }

      const who = authorize(req);
      if (!who) {
        return send(res, 401, errorBody('authentication', 'bad_key', 'Missing or wrong AIHubPro core API key.'));
      }
      // Minting a login code needs the real core key, never a browser session.
      if (req.method === 'POST' && url.pathname === '/ui/login-code') {
        if (who !== 'key') return send(res, 403, errorBody('forbidden', 'key_required', 'A login code can only be created with the core API key.'));
        const code = crypto.randomBytes(24).toString('base64url');
        sweep(loginCodes, Date.now());
        loginCodes.set(code, Date.now() + LOGIN_CODE_TTL_MS);
        return send(res, 200, { code, validSeconds: LOGIN_CODE_TTL_MS / 1000 }, { 'cache-control': 'no-store' });
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await handleChat(req, res, requestId, who);
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const blocked = ledger.blocked();
        const data = registry.models
          .filter(m => decide({ model: m.id, registry, blocked, now: now() }).allow)
          .map(m => ({ id: m.id, object: 'model', owned_by: m.provider, upstream: m.upstream, verified_on: m.verifiedOn, tested: m.tested === true, limits: m.limits ?? null, default: m.default === true, vision: m.vision === true }));
        return send(res, 200, { object: 'list', data });
      }
      // Saved chats and the usage page (chat page only; all data stays in data\\core on this PC).
      if (url.pathname === '/ui/chats' && req.method === 'GET') return send(res, 200, { chats: chats.list() });
      if (url.pathname.startsWith('/ui/chats/')) {
        const id = url.pathname.slice('/ui/chats/'.length);
        if (!ChatStore.validId(id)) return send(res, 400, errorBody('invalid_request', 'bad_chat_id', 'Bad chat id.'));
        try {
          if (req.method === 'GET') {
            const chat = chats.get(id);
            return chat ? send(res, 200, chat) : send(res, 404, errorBody('not_found', 'no_such_chat', 'That chat no longer exists.'));
          }
          if (req.method === 'PUT') {
            let input;
            try { input = JSON.parse(await readBody(req, 3 * 1024 * 1024)); } catch (err) { return send(res, err.status ?? 400, errorBody('invalid_request', 'bad_body', err.status ? err.message : 'Chat must be valid JSON.')); }
            return send(res, 200, chats.put(id, input));
          }
          if (req.method === 'DELETE') { chats.remove(id); return send(res, 200, { deleted: id }); }
        } catch (err) {
          if (err.status) return send(res, err.status, errorBody('invalid_request', 'bad_chat', err.message));
          throw err;
        }
      }
      // Questions about the user's own documents: search the local index. The excerpts never leave this PC.
      if (url.pathname === '/ui/docs-status' && req.method === 'GET') return send(res, 200, { ...docs.status(), auto: server.docsWatcher?.status() ?? null }, { 'cache-control': 'no-store' });
      if (url.pathname === '/ui/docs/search' && req.method === 'POST') {
        let query = '';
        try { query = String(JSON.parse(await readBody(req, 16 * 1024)).query ?? '').trim().slice(0, 1000); } catch { /* handled as empty */ }
        if (!query) return send(res, 400, errorBody('invalid_request', 'bad_query', 'The question is empty.'));
        const out = await searchDocs(query, requestId);
        if (out.failed) return send(res, 503, errorBody('docs', out.code, out.failed));
        const { calc, ...found } = out;
        return send(res, 200, { query, ...found, calc }, { 'cache-control': 'no-store' });
      }
      // Pictures and video made on this PC by the local engine. Nothing leaves the machine.
      if (url.pathname === '/ui/media-status' && req.method === 'GET') return send(res, 200, media.status(), { 'cache-control': 'no-store' });
      if ((url.pathname === '/ui/image' || url.pathname === '/ui/video') && req.method === 'POST') {
        const kind = url.pathname === '/ui/image' ? 'image' : 'video';
        const base = { ts: now().toISOString(), requestId, route: `media.${kind}`, model: `local-${kind}` };
        let input = {};
        try { input = JSON.parse(await readBody(req, kind === 'image' ? 12 * 1024 * 1024 : 16 * 1024)); } catch { /* handled as an empty prompt */ }
        try {
          const out = await media.generate(kind, input);
          ledger.record({ ...base, model: `local-${kind}:${out.model}`, outcome: 'success', status: 200, latencyMs: Math.round(out.seconds * 1000), lowMemory: out.lowMemory });
          return send(res, 200, out, { 'cache-control': 'no-store' });
        } catch (err) {
          if (!(err instanceof MediaError)) throw err;
          if (err.code === 'media_failed') ledger.record({ ...base, outcome: 'upstream_error', status: err.status });
          return send(res, err.status, errorBody(err.status === 400 ? 'invalid_request' : 'media', err.code, err.message));
        }
      }
      if (url.pathname.startsWith('/ui/media/') && req.method === 'GET') {
        const file = url.pathname.slice('/ui/media/'.length);
        const p = media.resultPath(file);
        if (!p) return send(res, 404, errorBody('not_found', 'no_such_media', 'That picture or video no longer exists.'));
        res.writeHead(200, { 'content-type': file.endsWith('.png') ? 'image/png' : 'video/webm', 'content-length': fs.statSync(p).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return fs.createReadStream(p).pipe(res);
      }
      // Speech, on this PC only. A recording arrives as a WAV body and goes straight to disk; it is deleted once written out.
      if (url.pathname === '/ui/audio-status' && req.method === 'GET') return send(res, 200, audio.status(), { 'cache-control': 'no-store' });
      if (url.pathname === '/ui/transcribe' && req.method === 'POST') {
        const base = { ts: now().toISOString(), requestId, route: 'audio.listen', model: 'local-listen' };
        const dir = path.join(ledger.dataDir, 'audio');
        fs.mkdirSync(dir, { recursive: true });
        const wav = path.join(dir, `in-${requestId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) || Date.now()}.wav`);
        try {
          await new Promise((resolve, reject) => {
            let size = 0;
            const out = fs.createWriteStream(wav);
            req.on('data', c => { size += c.length; if (size > MAX_AUDIO_BYTES) { req.destroy(); out.destroy(); reject(new AudioError('bad_audio', 'That recording is too long. The limit is about two hours.', 413)); } });
            req.on('error', reject); out.on('error', reject); out.on('finish', resolve);
            req.pipe(out);
          });
          const out = await audio.transcribe(wav, { language: url.searchParams.get('language') ?? undefined, translate: url.searchParams.get('translate') === '1' });
          ledger.record({ ...base, model: `local-listen:${out.model}`, outcome: 'success', status: 200, latencyMs: Math.round(out.seconds * 1000) });
          return send(res, 200, out, { 'cache-control': 'no-store' });
        } catch (err) {
          try { fs.rmSync(wav, { force: true }); } catch { /* ignore */ }
          if (!(err instanceof AudioError)) throw err;
          if (err.code === 'audio_failed') ledger.record({ ...base, outcome: 'upstream_error', status: err.status });
          return send(res, err.status, errorBody(err.status === 400 || err.status === 413 ? 'invalid_request' : 'audio', err.code, err.message));
        }
      }
      if (url.pathname === '/ui/speak' && req.method === 'POST') {
        const base = { ts: now().toISOString(), requestId, route: 'audio.speak', model: 'local-speak' };
        let input = {};
        try { input = JSON.parse(await readBody(req, 64 * 1024)); } catch { /* handled as empty text */ }
        try {
          const out = await audio.speak(input);
          ledger.record({ ...base, model: `local-speak:${out.model}`, outcome: 'success', status: 200, latencyMs: Math.round(out.seconds * 1000) });
          return send(res, 200, out, { 'cache-control': 'no-store' });
        } catch (err) {
          if (!(err instanceof AudioError)) throw err;
          if (err.code === 'audio_failed') ledger.record({ ...base, outcome: 'upstream_error', status: err.status });
          return send(res, err.status, errorBody(err.status === 400 ? 'invalid_request' : 'audio', err.code, err.message));
        }
      }
      if (url.pathname.startsWith('/ui/audio/') && req.method === 'GET') {
        const p = audio.speechPath(url.pathname.slice('/ui/audio/'.length));
        if (!p) return send(res, 404, errorBody('not_found', 'no_such_audio', 'That recording no longer exists.'));
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': fs.statSync(p).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return fs.createReadStream(p).pipe(res);
      }
      // Research: one web search for the chat page. The key is read when needed, so it can be added without a restart.
      if (url.pathname === '/ui/search-status' && req.method === 'GET') {
        return send(res, 200, { configured: Boolean(searchKey()), usedThisMonth: searchesThisMonth(), monthlyAllowance: 1000,
          note: 'The allowance is the provider\'s published free figure and is not confirmed in the account. Counts cover only searches made through this core.' });
      }
      if (url.pathname === '/ui/search' && req.method === 'POST') {
        const started = Date.now();
        const base = { ts: now().toISOString(), requestId, route: 'web.search', model: 'web-search:tavily' };
        let query = '';
        try { query = String(JSON.parse(await readBody(req, 16 * 1024)).query ?? ''); } catch { /* handled as an empty query */ }
        try {
          const out = await webSearch({ query, key: searchKey(), fetchImpl, url: cfg.searchUrl });
          ledger.record({ ...base, outcome: 'success', status: 200, results: out.results.length, latencyMs: Date.now() - started });
          return send(res, 200, { ...out, usedThisMonth: searchesThisMonth(), monthlyAllowance: 1000 }, { 'cache-control': 'no-store' });
        } catch (err) {
          if (!(err instanceof SearchError)) throw err;
          const sent = !['bad_query', 'search_not_configured'].includes(err.code);
          if (sent) ledger.record({ ...base, outcome: err.code === 'search_quota_exhausted' ? 'quota_exhausted' : 'upstream_error', status: err.status, latencyMs: Date.now() - started });
          return send(res, err.status, errorBody(err.status === 429 ? 'rate_limited' : err.status === 400 ? 'invalid_request' : 'upstream', err.code, err.message));
        }
      }
      // Ask three: several approved cloud models answer, one more merges them and lists where they disagreed.
      if (url.pathname === '/ui/council' && req.method === 'POST') {
        let input;
        try { input = JSON.parse(await readBody(req, cfg.maxBodyBytes)); } catch (err) { return send(res, err.status ?? 400, errorBody('invalid_request', 'bad_body', err.status ? err.message : 'Request body must be valid JSON.')); }
        const list = Array.isArray(input?.messages) ? input.messages.slice(-40) : [];
        if (!list.length || list.some(m => !['user', 'assistant'].includes(m?.role) || typeof m?.content !== 'string') || list[list.length - 1].role !== 'user' || !list[list.length - 1].content.trim()) {
          return send(res, 400, errorBody('invalid_request', 'bad_messages', 'Ask three takes a plain-text conversation that ends with your question. Pictures cannot be used with it.'));
        }
        const system = typeof input.system === 'string' ? input.system : '';
        const messages = (system ? [{ role: 'system', content: system }] : []).concat(list.map(m => ({ role: m.role, content: m.content })));
        if (carriesLocalOnly(messages)) {
          ledger.record({ ts: now().toISOString(), requestId, route: 'council', model: null, outcome: 'denied', policy: 'local_only', status: 403 });
          return send(res, 403, errorBody('local_only_policy', 'local_only', 'This conversation contains text from your own documents, which may only be read by the model on this PC. Ask three uses cloud models, so it cannot be used here.'), { 'x-aihubpro-policy': 'denied:local_only' });
        }
        const t = now(), nowMs = Date.now();
        for (const [id, until] of paused) if (until <= nowMs) paused.delete(id);
        const midnight = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
        const panel = pickCouncil({ plan: councilPlan(), registry, blocked: ledger.blocked(), now: t, skip: quotaCheck({ registry, today: ledger.since(midnight), exhausted: new Set(paused.keys()) }) });
        if (panel.members.length < 2) {
          return send(res, 503, errorBody('council', 'too_few_models', 'Fewer than two approved cloud models are available within their daily limits right now, so there is nothing to compare. Use Send with one model instead.'
            + (panel.skipped.length ? ' Skipped: ' + panel.skipped.slice(0, 6).map(x => `${x.id} (${x.why})`).join('; ') + '.' : '')));
        }
        const gone = new AbortController();
        res.on('close', () => { if (!res.writableEnded) gone.abort(); });
        const out = await runCouncil({ ask: askNow, registry, members: panel.members, judge: panel.judge, messages, signal: gone.signal });
        if (gone.signal.aborted) return res.end();
        if (!out.ok) return send(res, 502, errorBody('council', 'no_answers', out.note));
        return send(res, 200, out, { 'cache-control': 'no-store' });
      }
      // Night Shift: work queued for later. Jobs and their answers are kept in data\\core\\jobs on this PC.
      if (url.pathname === '/ui/jobs' && req.method === 'GET') {
        return send(res, 200, { jobs: night.list(), routines: jobs.routines().map(routineSummary), settings: jobs.settings(), ...night.status(), windowHours: 8, localModel: night.localModel(), reportsDir: path.join(night.reportsDir, 'nightshift') }, { 'cache-control': 'no-store' });
      }
      if (url.pathname.startsWith('/ui/jobs') && ['POST', 'DELETE', 'GET'].includes(req.method)) {
        try {
          const rest = url.pathname.slice('/ui/jobs'.length);
          if (rest === '' && req.method === 'POST') {
            let input = {};
            try { input = JSON.parse(await readBody(req, 64 * 1024)); } catch (err) { return send(res, err.status ?? 400, errorBody('invalid_request', 'bad_body', err.status ? 'That is too long for one job.' : 'The job must be valid JSON.')); }
            const job = jobs.add(input, now());
            return send(res, 200, { job: jobSummary(job), waiting: jobs.all().filter(j => j.status === 'waiting').length, settings: jobs.settings() });
          }
          if (rest === '/run' && req.method === 'POST') {
            if (night.status().running) return send(res, 409, errorBody('jobs', 'already_running', 'Night Shift is already running.'));
            if (!jobs.all().some(j => j.status === 'waiting')) return send(res, 409, errorBody('jobs', 'nothing_waiting', 'There are no jobs waiting.'));
            night.runAll('manual').catch(err => console.error(`[core] Night Shift stopped: ${err?.message ?? err}`));
            return send(res, 202, { started: true });
          }
          if (rest === '/settings' && req.method === 'POST') {
            let input = {};
            try { input = JSON.parse(await readBody(req, 4096)); } catch { /* keeps the current settings */ }
            return send(res, 200, { settings: jobs.saveSettings(input) });
          }
          const rm = /^\/routines\/([a-z0-9]{16})$/.exec(rest);
          if (rm && req.method === 'DELETE') { jobs.removeRoutine(rm[1]); return send(res, 200, { deleted: rm[1] }); }
          const m = /^\/([a-z0-9]{16})(\/word|\/retry|\/repeat)?$/.exec(rest);
          if (m) {
            const job = jobs.get(m[1]);
            if (!job) return send(res, 404, errorBody('not_found', 'no_such_job', 'That job no longer exists.'));
            if (!m[2] && req.method === 'GET') return send(res, 200, job, { 'cache-control': 'no-store' });
            if (!m[2] && req.method === 'DELETE') { jobs.remove(m[1]); return send(res, 200, { deleted: m[1] }); }
            if (m[2] === '/retry' && req.method === 'POST') {
              if (job.status !== 'failed') return send(res, 409, errorBody('jobs', 'not_failed', 'Only a failed job can be queued again.'));
              jobs.save({ id: job.id, createdAt: job.createdAt, n: job.n, status: 'waiting', title: job.title, prompt: job.prompt, where: job.where, files: job.files, research: job.research, role: job.role });
              return send(res, 200, { queued: m[1] });
            }
            if (m[2] === '/repeat' && req.method === 'POST') {
              let input = {};
              try { input = JSON.parse(await readBody(req, 4096)); } catch { /* handled as a bad choice */ }
              return send(res, 200, { routine: routineSummary(jobs.addRoutine(job, input.every, upcomingNight(now(), jobs.settings().hour))) });
            }
            if (m[2] === '/word' && req.method === 'GET') {
              // The file name comes from the job record written by this core, and is checked again before it is opened.
              const name = typeof job.wordFile === 'string' && !/[\\/]/.test(job.wordFile) && job.wordFile.endsWith('.docx') ? job.wordFile : null;
              const p = name ? path.join(night.reportsDir, 'nightshift', name) : null;
              if (!p || !fs.existsSync(p)) return send(res, 404, errorBody('not_found', 'no_word_file', 'The Word file for that job is no longer in the reports folder.'));
              res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'content-length': fs.statSync(p).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
              return fs.createReadStream(p).pipe(res);
            }
          }
        } catch (err) {
          if (err instanceof JobError) return send(res, err.status, errorBody('jobs', err.code, err.message));
          throw err;
        }
      }
      if (req.method === 'GET' && url.pathname === '/ui/roles') return send(res, 200, { roles: roles() }, { 'cache-control': 'no-store' });
      if (req.method === 'GET' && url.pathname === '/ui/usage') {
        const t = now();
        const midnight = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
        const today = ledger.since(midnight);
        const week = ledger.since(midnight - 6 * 86400000);
        const blocked = ledger.blocked();
        const rows = registry.models
          .filter(m => decide({ model: m.id, registry, blocked, now: t }).allow || today[m.id] || week[m.id])
          .map(m => ({ id: m.id, provider: m.provider, upstream: m.upstream, usable: decide({ model: m.id, registry, blocked, now: t }).allow,
            requestsPerDay: m.limits?.requestsPerDay ?? null, confirmed: m.limits?.confirmed === true, today: today[m.id] ?? null, week: week[m.id] ?? null }));
        // Month to date, per provider. A chat row is filed under the provider that actually served it.
        const monthStart = new Date(t.getFullYear(), t.getMonth(), 1).getTime();
        const byId = new Map(registry.models.map(m => [m.id, m]));
        const providerOf = r => r.route === 'web.search' ? 'web search' : r.route !== 'chat.completions' ? 'this PC'
          : byId.get(r.model)?.upstream === 'ollama' ? 'this PC'
          : (typeof r.servedBy === 'string' && r.servedBy.includes('/')) ? (['local', 'ollama'].includes(r.servedBy.split('/')[0]) ? 'this PC' : r.servedBy.split('/')[0])
          : (byId.get(r.model)?.provider ?? 'other');
        const info = providerInfo();
        const month = Object.entries(ledger.byProvider(monthStart, providerOf))
          .map(([provider, v]) => ({ provider, ...v, allowance: info.connected?.[provider]?.allowance ?? null, monthlyTokens: info.connected?.[provider]?.monthlyTokens ?? null }))
          .sort((a, b) => b.answered - a.answered);
        // When each provider's approvals run out (they last `recheckDays` from the date the free terms were last confirmed).
        const dayMs = 86400000, byProv = new Map();
        for (const m of registry.models) {
          if (m.status !== 'verified_free' || !/^\d{4}-\d{2}-\d{2}$/.test(m.verifiedOn ?? '')) continue;
          const left = Math.floor((Date.parse(`${m.verifiedOn}T00:00:00Z`) + registry.recheckDays * dayMs - t.getTime()) / dayMs);
          const key = m.upstream === 'ollama' ? 'this PC' : m.provider;
          const g = byProv.get(key) ?? { provider: key, models: 0, daysLeft: Infinity };
          g.models += 1; g.daysLeft = Math.min(g.daysLeft, left); byProv.set(key, g);
        }
        const approvals = { recheckDays: registry.recheckDays, providers: [...byProv.values()].sort((a, b) => a.daysLeft - b.daysLeft) };
        return send(res, 200, { since: new Date(midnight).toISOString(), monthSince: new Date(monthStart).toISOString(), month, approvals, note: 'Counts cover only requests sent through the AIHubPro core. Daily limits marked confirmed were read by you in the provider console; the rest are estimates. Providers reset their counters at their own times.', models: rows });
      }
      if (req.method === 'GET' && url.pathname === '/usage') {
        const days = Number(url.searchParams.get('days') ?? '30');
        return send(res, 200, { days, note: 'Token figures are provider-reported only. Requests without reported usage are counted under usageNotReported.', models: ledger.summary(Date.now() - days * 86400000) });
      }
      return send(res, 404, errorBody('not_found', 'unknown_route', `No such route: ${req.method} ${url.pathname}. Supported: POST /v1/chat/completions, GET /v1/models, GET /usage, GET /health.`));
    } catch (err) {
      if (!res.headersSent) send(res, 500, errorBody('internal', 'unexpected', 'Unexpected error in AIHubPro core.'));
      else res.end();
      console.error(`[core] request ${requestId} failed: ${err?.message ?? err}`);
    }
  });
  server.nightShift = night;
  return server;
}
