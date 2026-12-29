// Start everything AIHubPro needs, then open the chat page.
// Starts only what is not already running: the gateway (cloud models), the core, and the browser page.
// Each service opens in its own titled window; closing that window stops it.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const secrets = readEnvFile(defaultPaths().secretsFile);
const coreUrl = `http://127.0.0.1:${secrets.CORE_PORT ?? '3100'}`;
const gatewayUrl = (secrets.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const ollamaUrl = (secrets.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');

async function isUp(url) {
  try { await fetch(url, { signal: AbortSignal.timeout(1500) }); return true; } catch { return false; }
}
async function waitUp(url, seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await isUp(url)) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}
function openWindow(cmdFile) {
  if (process.platform !== 'win32') { console.error(`  (Not Windows: start ${cmdFile} by hand.)`); return; }
  spawn('cmd', ['/c', 'start', '', path.join(here, cmdFile)], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

if (!secrets.CORE_API_KEY || !secrets.GATEWAY_KEY) {
  console.error('Setup is not complete. In the core folder run: npm run setup');
  process.exit(1);
}

let ok = true;
process.stdout.write('Gateway (cloud models) ... ');
if (await isUp(gatewayUrl)) console.log('already running');
else {
  openWindow('start-gateway.cmd');
  if (await waitUp(gatewayUrl, 60)) console.log('started');
  else { console.log('did NOT start within 60 seconds. Look at the "1 - AIHubPro GATEWAY" window for the reason. Local models will still work.'); }
}

process.stdout.write('Core (FREE_ONLY rules)  ... ');
if (await isUp(`${coreUrl}/health`)) console.log('already running');
else {
  openWindow('start-core.cmd');
  if (await waitUp(`${coreUrl}/health`, 30)) console.log('started');
  else { console.log('did NOT start within 30 seconds. Look at the "2 - AIHubPro CORE" window for the reason.'); ok = false; }
}

process.stdout.write('Ollama (local models)   ... ');
console.log((await isUp(ollamaUrl)) ? 'running' : 'not running. Local models will not answer until Ollama is started (it normally starts with Windows).');

if (!ok) process.exit(1);
if (process.argv.includes('--no-browser')) process.exit(0);
process.stdout.write('Chat page               ... ');
await import('./open-chat.mjs');
