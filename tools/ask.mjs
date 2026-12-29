// Send one test question through the AIHubPro core and print what happened.
// Usage:  node tools/ask.mjs <model> ["question"]
// Reads the core API key from ..\secrets\core.env. Never prints any key.
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';

const [model, question = 'Say hello in exactly five words.'] = process.argv.slice(2);
if (!model) {
  console.error('Usage: node tools/ask.mjs <model> ["question"]');
  process.exit(1);
}
const secrets = readEnvFile(defaultPaths().secretsFile);
const port = secrets.CORE_PORT ?? '3100';
if (!secrets.CORE_API_KEY) {
  console.error('No CORE_API_KEY found. Run "npm run setup" in the core folder first.');
  process.exit(1);
}

let res;
try {
  res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.CORE_API_KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: question }] }),
    signal: AbortSignal.timeout(130000),
  });
} catch (err) {
  console.error(`Could not reach the core on port ${port}. Is the "2 - AIHubPro CORE" window running? (${err?.cause?.code ?? err.message})`);
  process.exit(1);
}

const text = await res.text();
console.log(`model asked : ${model}`);
console.log(`status      : ${res.status}`);
console.log(`policy      : ${res.headers.get('x-aihubpro-policy') ?? '(none)'}`);
console.log(`served by   : ${res.headers.get('x-aihubpro-served-by') ?? '(none)'}`);
let json = null;
try { json = JSON.parse(text); } catch { /* not JSON */ }
if (res.ok && json) {
  console.log(`reply       : ${json.choices?.[0]?.message?.content ?? '(no text in reply)'}`);
  console.log(`usage       : ${json.usage ? JSON.stringify(json.usage) : '(not reported)'}`);
} else {
  console.log(`error body  : ${text.slice(0, 1500)}`);
}
