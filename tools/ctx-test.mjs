// Measure how large a context window a local Ollama model can use before it spills off the GPU.
// Talks only to Ollama on this PC. Changes no settings: each size is requested for one call only.
// Usage:  node tools/ctx-test.mjs <model> [sizes...]     e.g.  node tools/ctx-test.mjs gpt-oss:20b 8192 16384 32768
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';

const [model, ...sizeArgs] = process.argv.slice(2);
if (!model) { console.error('Usage: node tools/ctx-test.mjs <model> [sizes...]'); process.exit(1); }
const sizes = (sizeArgs.length ? sizeArgs : ['4096', '8192', '16384', '32768']).map(Number).filter(n => n > 0);
const base = (readEnvFile(defaultPaths().secretsFile).OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const gb = n => (n / 1024 ** 3).toFixed(1);

console.log(`Testing ${model} at context sizes: ${sizes.join(', ')}. Each size reloads the model, so allow up to a minute per size.\n`);
const rows = [];
for (const num_ctx of sizes) {
  const row = { context: num_ctx, 'memory GB': '', 'on GPU GB': '', 'GPU %': '', 'tokens/s': '', note: '' };
  try {
    const res = await fetch(`${base}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: 'Reply with the single word: ok', stream: false, options: { num_ctx }, keep_alive: '2m' }),
      signal: AbortSignal.timeout(300000),
    });
    if (!res.ok) {
      row.note = `Ollama error ${res.status}: ${(await res.text()).slice(0, 120)}`;
    } else {
      const out = await res.json();
      if (out.eval_count && out.eval_duration) row['tokens/s'] = (out.eval_count / (out.eval_duration / 1e9)).toFixed(1);
      const ps = await (await fetch(`${base}/api/ps`)).json();
      const m = (ps.models ?? []).find(x => x.name === model || x.model === model);
      if (m) {
        row['memory GB'] = gb(m.size);
        row['on GPU GB'] = gb(m.size_vram ?? 0);
        row['GPU %'] = m.size ? Math.round(((m.size_vram ?? 0) / m.size) * 100) : '';
        if (m.context_length && m.context_length !== num_ctx) row.note = `Ollama loaded context ${m.context_length}`;
      } else {
        row.note = 'model not listed as loaded';
      }
    }
  } catch (err) {
    row.note = err?.cause?.code === 'ECONNREFUSED' ? 'Ollama is not running' : (err.message ?? String(err));
  }
  rows.push(row);
  console.log(`context ${String(num_ctx).padStart(6)}: ${row['GPU %'] === '' ? row.note : `${row['GPU %']}% on GPU, ${row['memory GB']} GB, ${row['tokens/s']} tokens/s`}`);
}
console.log('');
console.table(rows);
console.log('A size is safe when "GPU %" is 100. Below 100, part of the model runs on the processor and it slows down.');
