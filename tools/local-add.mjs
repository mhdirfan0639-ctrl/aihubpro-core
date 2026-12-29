// Add a model that runs on this PC (through Ollama) to AIHubPro, with a real test before it is approved.
//   node tools/local-add.mjs <ollama model>             download it if needed, make a 32K-context copy, test it, approve it
//   node tools/local-add.mjs <ollama model> --ctx 16    use a 16K context instead (for a model that only just fits the graphics card)
//   node tools/local-add.mjs <ollama model> --remove    take it off the approved list (the download stays; delete it with "ollama rm")
// Nothing is approved unless the model answers on this PC. A local model costs nothing and sends nothing anywhere.
import fs from 'node:fs';
import { defaultPaths } from '../src/config.mjs';
import { readEnvFile } from '../src/envfile.mjs';
import { validateRegistry } from '../src/registry.mjs';

const paths = defaultPaths();
const args = process.argv.slice(2);
const base = args.find(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--ctx');
const ctxK = Number(args[args.indexOf('--ctx') + 1]) || 32;
const ollamaUrl = ((() => { try { return readEnvFile(paths.secretsFile).OLLAMA_URL; } catch { return null; } })() ?? process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const readReg = () => JSON.parse(fs.readFileSync(paths.registryFile, 'utf8').replace(/^\uFEFF/, ''));
const writeReg = reg => { validateRegistry(reg); const tmp = `${paths.registryFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(reg, null, 2)); fs.renameSync(tmp, paths.registryFile); };
const gb = n => `${(n / 1073741824).toFixed(1)} GB`;
const api = async (p, body, timeoutMs = 60000) => {
  const res = await fetch(ollamaUrl + p, { method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  return res;
};
// Ollama reports long jobs (download, copy) as one JSON object per line.
async function follow(p, body, onLine) {
  const res = await fetch(ollamaUrl + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, stream: true }) });
  if (!res.ok) throw new Error(`Ollama answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let carry = ''; const dec = new TextDecoder();
  for await (const chunk of res.body) {
    carry += dec.decode(chunk, { stream: true });
    const lines = carry.split('\n'); carry = lines.pop() ?? '';
    for (const l of lines) { if (!l.trim()) continue; let j; try { j = JSON.parse(l); } catch { continue; } if (j.error) throw new Error(String(j.error).slice(0, 300)); onLine(j); }
  }
}

try {
  if (!base || !/^[a-z0-9][a-z0-9._/-]*(:[a-z0-9._-]+)?$/i.test(base)) throw new Error('Say which Ollama model, for example:  node tools\\local-add.mjs gemma4:12b');
  if (!(ctxK >= 4 && ctxK <= 128)) throw new Error('--ctx must be between 4 and 128 (thousand tokens).');
  const id = `${base.includes(':') ? base : base + ':latest'}-${ctxK}k`;

  if (args.includes('--remove')) {
    const reg = readReg(); const before = reg.models.length;
    reg.models = reg.models.filter(m => !(m.upstream === 'ollama' && (m.id === id || m.id === base)));
    if (reg.models.length === before) throw new Error(`Neither ${id} nor ${base} is on the approved list.`);
    writeReg(reg);
    console.log(`Taken off the approved list. To delete the download too:  ollama rm ${id}   and   ollama rm ${base}`);
    process.exit(0);
  }

  let tags;
  try { tags = (await (await api('/api/tags')).json()).models ?? []; } catch { throw new Error('Ollama is not running. Start it (it is in the Windows tray), then run this again.'); }
  const has = name => tags.some(t => t.name === name || t.model === name);

  if (!has(base) && !has(`${base}:latest`)) {
    console.log(`Downloading ${base} through Ollama. This is free and needs no account. It can take a while; a stopped download continues where it left off.\n`);
    let last = '';
    await follow('/api/pull', { model: base }, j => {
      const line = j.total ? `  ${j.status}: ${gb(j.completed ?? 0)} of ${gb(j.total)}` : `  ${j.status}`;
      if (line !== last) { process.stdout.write(`\r${line.padEnd(70)}`); last = line; }
    });
    console.log('\n  downloaded.\n');
    tags = (await (await api('/api/tags')).json()).models ?? [];
  } else console.log(`${base} is already downloaded.`);
  const size = tags.find(t => t.name === base || t.model === base || t.name === `${base}:latest`)?.size ?? 0;

  console.log(`Making ${id}: the same model with a ${ctxK * 1024}-token context window (no second download).`);
  await follow('/api/create', { model: id, from: base, parameters: { num_ctx: ctxK * 1024 } }, () => {});

  console.log('Testing it on this PC. The first answer includes loading the model, so it can take a minute or two...');
  const chat = async body => { const r = await api('/api/chat', { model: id, stream: false, ...body }, 600000); if (!r.ok) throw new Error(`The model did not answer (${r.status}): ${(await r.text()).slice(0, 300)}`); return r.json(); };
  await chat({ messages: [{ role: 'user', content: 'Reply with the single word: ready' }], options: { num_predict: 40 } });           // loads the model
  // The approval test uses the same door the AIHubPro core uses (/v1/chat/completions), so a pass here means the chat page will get an answer.
  const ask = async extra => {
    const started = Date.now();
    const r = await api('/v1/chat/completions', { model: id, stream: false, max_tokens: 3000, messages: [{ role: 'user', content: 'In about 120 words, explain why engine oil needs changing.' }], ...extra }, 600000);
    const j = await r.json().catch(() => ({}));
    const m = j.choices?.[0]?.message ?? {};
    return { status: r.status, answer: String(m.content ?? '').trim(), thinking: String(m.reasoning ?? m.reasoning_content ?? m.thinking ?? '').length,
      finish: j.choices?.[0]?.finish_reason ?? null, tokens: j.usage?.completion_tokens ?? null, seconds: (Date.now() - started) / 1000, error: j.error?.message ?? null };
  };
  let t = await ask({}), how = 'as the chat page asks';
  const tries = [`plain request: status ${t.status}, ${t.answer.length} characters of answer, ${t.thinking} of thinking, ${t.tokens ?? '?'} tokens, ended "${t.finish}"${t.error ? `, error: ${t.error}` : ''}`];
  if (!t.answer) {
    // Some models think first and can spend the whole reply doing so. See whether it answers with thinking kept short.
    const low = await ask({ reasoning_effort: 'low' });
    tries.push(`with thinking kept short: status ${low.status}, ${low.answer.length} characters of answer, ${low.thinking} of thinking, ${low.tokens ?? '?'} tokens, ended "${low.finish}"${low.error ? `, error: ${low.error}` : ''}`);
    const off = await api('/api/chat', { model: id, stream: false, think: false, messages: [{ role: 'user', content: 'In about 120 words, explain why engine oil needs changing.' }], options: { num_predict: 600 } }, 600000);
    const oj = await off.json().catch(() => ({}));
    tries.push(`with thinking off (Ollama's own door): status ${off.status}, ${String(oj.message?.content ?? '').trim().length} characters of answer, ended "${oj.done_reason ?? '?'}"${oj.error ? `, error: ${String(oj.error).slice(0, 160)}` : ''}`);
    console.log('\nWhat the model did:'); for (const l of tries) console.log('  - ' + l);
    throw new Error('The model loaded but gave the chat page\'s kind of request an empty answer, so it was not approved. Send the lines above back; they say why.');
  }
  const answer = t.answer;
  const speed = t.tokens && t.seconds ? Math.round(t.tokens / t.seconds) : null;

  // How much of it is on the graphics card. Below 100% the rest runs on the processor and it is much slower.
  let onGpu = null, inMemory = null;
  try {
    const ps = ((await (await api('/api/ps')).json()).models ?? []).find(m => m.name === id || m.model === id);
    if (ps?.size) { onGpu = Math.round(100 * (ps.size_vram ?? 0) / ps.size); inMemory = ps.size; }
  } catch { /* reported as unknown */ }

  // Can it call tools? The coding agent needs that.
  let toolsOk = false, toolsNote = '';
  try {
    const r = await chat({ messages: [{ role: 'user', content: 'What time is it in Hyderabad? Use the get_time tool.' }],
      tools: [{ type: 'function', function: { name: 'get_time', description: 'Get the current time in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }] });
    toolsOk = Array.isArray(r.message?.tool_calls) && r.message.tool_calls.some(c => c.function?.name === 'get_time');
  } catch (err) { toolsNote = ` (${String(err.message).slice(0, 120)})`; }

  const today = new Date().toISOString().slice(0, 10);
  const facts = [`Runs on this PC through Ollama (${size ? gb(size) + ' download' : 'size unknown'}).`,
    `Tested on ${today}: answered a short question${speed ? ` at ${speed} tokens per second` : ''}${onGpu !== null ? `, ${onGpu}% on the graphics card, ${gb(inMemory)} in memory` : ', share on the graphics card not reported'}, with a ${ctxK * 1024}-token context window.`,
    'No provider, no account, no network.'].join(' ');
  const reg = readReg();
  reg.models = reg.models.filter(m => m.id !== id);
  reg.models.push({ id, provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: facts, verifiedOn: today, tested: true,
    toolCalls: { ok: toolsOk, on: today },
    limits: { requestsPerDay: null, note: `No daily cap. Context window ${ctxK * 1024} tokens.${onGpu !== null && onGpu < 100 ? ` Only ${onGpu}% fits on the graphics card, so it is slower than a model that fits completely.` : ''}` } });
  writeReg(reg);

  console.log('\n=== LOCAL MODEL REPORT ===');
  console.table([
    { item: 'Model', result: id },
    { item: 'Answer speed', result: speed ? `${speed} tokens per second` : 'not reported' },
    { item: 'On the graphics card', result: onGpu === null ? 'not reported' : `${onGpu}%${onGpu < 100 ? '  <- partly on the processor: expect it to be slow' : ''}` },
    { item: 'Memory used', result: inMemory ? gb(inMemory) : 'not reported' },
    { item: 'Can call tools (needed by the coding agent)', result: toolsOk ? 'yes' : `no${toolsNote}` },
    { item: 'Approved', result: 'yes: it is now in the model list of the chat page' },
  ]);
  console.log(`Sample answer: ${answer.replace(/\s+/g, ' ').slice(0, 220)}${answer.length > 220 ? '…' : ''}`);
  console.log('\nReload the chat page (Ctrl+F5) to see it. No restart is needed. Send this report back.');
} catch (err) {
  console.error(`\nProblem: ${err.message}`);
  process.exit(1);
}
