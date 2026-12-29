// Diagnostic: send one tiny question to every approved gateway model of ONE provider and
// print which ones actually answer. Goes straight to the gateway. Never prints any key.
// Usage:  node tools/check.mjs <provider>      e.g.  node tools/check.mjs groq
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';

const provider = process.argv[2];
if (!provider) { console.error('Usage: node tools/check.mjs <provider>'); process.exit(1); }
const paths = defaultPaths();
const secrets = readEnvFile(paths.secretsFile);
const registry = loadRegistry(paths.registryFile);
const blocked = new Ledger(paths.dataDir).blocked();
const gatewayUrl = (secrets.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const models = registry.models.filter(m => m.provider === provider && m.upstream === 'gateway' && decide({ model: m.id, registry, blocked }).allow);
if (models.length === 0) { console.error(`No approved gateway models for provider "${provider}".`); process.exit(1); }

console.log(`Checking ${models.length} approved ${provider} model(s), one small request each, 3 seconds apart.\n`);
const rows = [];
for (const m of models) {
  let status = 'unreachable', served = '', note = '';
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
    if (res.ok) {
      let reply = '';
      try { reply = JSON.parse(text).choices?.[0]?.message?.content ?? ''; } catch { /* ignore */ }
      note = `reply: ${String(reply).replace(/\s+/g, ' ').slice(0, 40)}`;
      if (served && served !== m.routedVia) note += `  (expected ${m.routedVia})`;
    } else {
      let code = '';
      try { const e = JSON.parse(text).error; code = `${e.code ?? e.type ?? ''}: ${String(e.message ?? '').split('Last error:').pop().trim().slice(0, 110)}`; } catch { code = text.slice(0, 110); }
      note = code;
    }
  } catch (err) {
    note = err?.cause?.code ?? err.message;
  }
  rows.push({ model: m.id, status, 'served by': served, result: note });
  console.log(`${status.padEnd(4)} ${m.id}`);
  await new Promise(r => setTimeout(r, 3000));
}
console.log('');
console.table(rows);
