// Save the web search key for the chat page's Research switch.
// The key is typed or pasted without being shown, is checked with the search service before it is
// saved, and is never printed. Checking it uses one search from the free monthly allowance.
//   node tools/set-search-key.mjs            add or replace the key
//   node tools/set-search-key.mjs --remove   remove the key and switch Research off
import readline from 'node:readline';
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile, writeEnvFile } from '../src/envfile.mjs';
import { webSearch, SearchError } from '../src/research.mjs';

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

try {
  const secrets = readEnvFile(secretsFile);
  if (!secrets.CORE_API_KEY) throw new Error(`${secretsFile} has no core key. Run "npm run setup" in the core folder first.`);
  if (process.argv.includes('--remove')) {
    delete secrets.TAVILY_API_KEY;
    writeEnvFile(secretsFile, secrets);
    console.log('The web search key was removed. Research is off.');
    process.exit(0);
  }
  const key = await askHidden('Paste the Tavily API key (starts with tvly-), then press Enter. It will not be shown: ');
  if (!/^tvly-[A-Za-z0-9_-]{16,}$/.test(key)) throw new Error('That does not look like a Tavily key (it should start with tvly- and contain no spaces). Nothing was saved.');
  console.log('Checking the key with one small search...');
  const out = await webSearch({ query: 'What is the capital of India?', key, maxResults: 1, url: process.env.SEARCH_URL || undefined });
  if (!out.results.length) throw new Error('The key was accepted but the test search returned nothing. Nothing was saved; try again in a minute.');
  writeEnvFile(secretsFile, { ...secrets, TAVILY_API_KEY: key });
  console.log(`The search service accepted the key (test search returned a result from ${new URL(out.results[0].url).hostname}).`);
  console.log('Saved. Research is ready: reload the chat page and click "Research: off" to switch it on.');
} catch (err) {
  console.error(`\nProblem: ${err instanceof SearchError ? err.message.replace(' Run: node tools\\set-search-key.mjs', '') : err.message}`);
  process.exit(1);
}
