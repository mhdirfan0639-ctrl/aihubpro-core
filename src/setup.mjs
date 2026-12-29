// One-time setup: creates secrets/core.env with a fresh core API key and your gateway key.
// The gateway key is typed or pasted without being shown on screen and is never printed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { defaultPaths } from './config.mjs';
import { readEnvFile, writeEnvFile } from './envfile.mjs';

const { secretsFile } = defaultPaths();

function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = text => { if (!muted) rl.output.write(text); };
    rl.question(question, answer => { rl.close(); process.stdout.write('\n'); resolve(answer.trim()); });
    muted = true;
  });
}

const existing = readEnvFile(secretsFile);
fs.mkdirSync(path.dirname(secretsFile), { recursive: true });

const gatewayKey = await askHidden('Paste the gateway unified API key (starts with freellmapi-), then press Enter. It will not be shown: ');
if (!gatewayKey.startsWith('freellmapi-') || gatewayKey.length < 30) {
  console.error('That does not look like a gateway unified key. Nothing was written.');
  process.exit(1);
}
// Check the key against the running gateway before saving, so a wrong or doubled paste is caught now.
const gatewayUrl = String(process.env.GATEWAY_URL ?? existing.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
try {
  const res = await fetch(`${gatewayUrl}/v1/usage`, { headers: { authorization: `Bearer ${gatewayKey}` }, signal: AbortSignal.timeout(8000) });
  if (res.status === 401 || res.status === 403) {
    console.error(`The gateway at ${gatewayUrl} rejected that key (HTTP ${res.status}; the key you pasted was ${gatewayKey.length} characters long). Nothing was written.`);
    console.error('Copy the key again from Keys > Unified API key > Copy, paste it once, and rerun: npm run setup');
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`Could not confirm the key: the gateway answered HTTP ${res.status}. Nothing was written.`);
    process.exit(1);
  }
  console.log('The gateway accepted the key.');
} catch {
  console.error(`Could not reach the gateway at ${gatewayUrl} to check the key. Start the gateway first, then rerun: npm run setup. Nothing was written.`);
  process.exit(1);
}

const coreApiKey = existing.CORE_API_KEY && existing.CORE_API_KEY.length >= 24
  ? existing.CORE_API_KEY
  : `aihubpro-${crypto.randomBytes(24).toString('hex')}`;

writeEnvFile(secretsFile, { ...existing, CORE_API_KEY: coreApiKey, GATEWAY_KEY: gatewayKey });
console.log(`Saved ${secretsFile}`);
console.log(existing.CORE_API_KEY ? 'Kept the existing core API key.' : 'Created a new core API key (stored in that file; not shown here).');
console.log('Next: npm start');
