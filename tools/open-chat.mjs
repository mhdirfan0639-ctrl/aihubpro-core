// Open the AIHubPro chat page in your browser, already signed in.
// Asks the running core for a one-time login code (valid for one minute, usable once) and opens
// http://127.0.0.1:<port>/#code=... The core API key itself never leaves this program.
import { spawn } from 'node:child_process';
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';

const secrets = readEnvFile(defaultPaths().secretsFile);
const port = secrets.CORE_PORT ?? '3100';
const base = `http://127.0.0.1:${port}`;
if (!secrets.CORE_API_KEY) {
  console.error('No CORE_API_KEY found. Run "npm run setup" in the core folder first.');
  process.exit(1);
}

let code;
try {
  const res = await fetch(`${base}/ui/login-code`, { method: 'POST', headers: { authorization: `Bearer ${secrets.CORE_API_KEY}` }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`the core answered HTTP ${res.status}`);
  code = (await res.json()).code;
} catch (err) {
  const refused = err?.cause?.code === 'ECONNREFUSED';
  console.error(refused
    ? `The AIHubPro core is not running on port ${port}. Start it first: double-click "Start AIHubPro Core" (and "Start AIHubPro Gateway" for cloud models).`
    : `Could not get a login code from the core: ${err.message}`);
  process.exit(1);
}

const url = `${base}/#code=${code}`;
if (process.argv.includes('--print-only')) {
  console.log(base);
} else {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  console.log(`Opened the AIHubPro chat page at ${base}`);
}
