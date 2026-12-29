// Diagnostic: ask the GATEWAY directly (skipping the core's forwarding, not its rules) and
// print the gateway's full answer, including which provider hops it tried and why they failed.
// Usage:  node tools/diagnose.mjs <model>
// Only models the FREE_ONLY policy allows right now can be diagnosed. Never prints any key.
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';

const model = process.argv[2];
if (!model) { console.error('Usage: node tools/diagnose.mjs <model>'); process.exit(1); }
const paths = defaultPaths();
const secrets = readEnvFile(paths.secretsFile);
const registry = loadRegistry(paths.registryFile);
const decision = decide({ model, registry, blocked: new Ledger(paths.dataDir).blocked() });
if (!decision.allow) { console.error(`Refused by FREE_ONLY policy (${decision.code}): ${decision.message}`); process.exit(1); }
if (decision.entry.upstream !== 'gateway') { console.error('That model does not go through the gateway.'); process.exit(1); }
const gatewayUrl = (secrets.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');

let res;
try {
  res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.GATEWAY_KEY}` },
    body: JSON.stringify({ model: decision.entry.gatewayModel ?? decision.entry.id, messages: [{ role: 'user', content: 'Say hello in exactly five words.' }] }),
    signal: AbortSignal.timeout(130000),
  });
} catch (err) {
  console.error(`Could not reach the gateway at ${gatewayUrl}. Is the "1 - AIHubPro GATEWAY" window running? (${err?.cause?.code ?? err.message})`);
  process.exit(1);
}
const text = await res.text();
console.log(`model sent to gateway : ${decision.entry.gatewayModel ?? decision.entry.id}`);
console.log(`expected served-by    : ${decision.entry.routedVia}`);
console.log(`gateway status        : ${res.status}`);
for (const h of ['x-routed-via', 'x-fallback-attempts', 'x-fallback-trail', 'x-fallback-detail', 'retry-after']) {
  const v = res.headers.get(h);
  if (v) console.log(`${h.padEnd(22)}: ${v.slice(0, 900)}`);
}
console.log(`gateway body          : ${text.slice(0, 1500)}`);
