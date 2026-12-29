// Start the coding agent (Qwen Code) on a project folder, using only AIHubPro's approved free and local models.
//   node tools/code.mjs <project folder>                 interactive session in that folder
//   node tools/code.mjs <project folder> --model <id>    choose the model
//   node tools/code.mjs --list                           show the models that passed the tool-calling test
//   node tools/code.mjs --ask                            ask for the folder (used by the desktop icon)
//   node tools/code.mjs <project folder> --team          main agent on the strongest free cloud model, each helper
//                                                        agent on its own model (see config\agent-models.json)
// Without --team everything runs on the model on this PC, so your code never leaves it.
// The agent talks only to the AIHubPro core on this PC. Its settings live in data\agent, not in your user profile.
// By default it asks before it edits a file or runs a command.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT_DIR, loadConfig } from '../src/config.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { decide } from '../src/policy.mjs';
import { Ledger } from '../src/ledger.mjs';
import { pickTeam, withModel } from '../src/agent-team.mjs';

const args = process.argv.slice(2);
const valueOf = n => { const i = args.indexOf(n); return i === -1 ? null : args[i + 1]; };
const wantModel = valueOf('--model');
let folderArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--model');
// --ask: used by the desktop icon. Ask for the project folder instead of taking it from the command line.
if (args.includes('--ask') && !folderArg) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('AIHubPro coding agent\n');
  console.log('Type or paste the project folder, or drag the folder into this window, then press Enter.');
  folderArg = (await rl.question('Project folder: ')).trim().replace(/^["']|["']$/g, '');
  if (!args.includes('--team') && !wantModel) {
    console.log('\nWhich models should do the work?');
    console.log('  1  This PC only. Your code never leaves this PC, and there is no daily limit. (default)');
    console.log('  2  Team. The main agent uses the strongest free cloud model and each helper its own model.');
    console.log('     Faster and more capable, but the code the agent reads is sent to those free providers.');
    if ((await rl.question('Type 1 or 2 and press Enter: ')).trim() === '2') args.push('--team');
  }
  rl.close();
  console.log('');
}

try {
  const cfg = loadConfig();
  const registry = loadRegistry(cfg.registryFile);
  const blocked = new Ledger(cfg.dataDir).blocked();
  const usable = registry.models.filter(m => decide({ model: m.id, registry, blocked }).allow);
  const order = ['local', 'groq', 'nvidia', 'cloudflare', 'zhipu', 'openrouter', 'google'];
  const rank = m => (order.indexOf(m.provider) + 1 || 99);
  const capable = usable.filter(m => m.toolCalls?.ok).sort((a, b) => rank(a) - rank(b));

  if (args.includes('--list')) {
    if (!capable.length) console.log('No model has passed the tool-calling test yet. Run: node tools\\finish.mjs');
    else console.table(capable.map(m => ({ model: m.id, provider: m.provider, tested_on: m.toolCalls.on })));
    process.exit(0);
  }

  if (!folderArg) throw new Error('Say which project folder to work in, for example:  node tools\\code.mjs D:\\projects\\my-app');
  const folder = path.resolve(folderArg);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder.`);
  const inside = (p, root) => { const r = path.relative(root, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  if (inside(folder, ROOT_DIR)) throw new Error('Do not run the coding agent inside the AIHubPro folder: it holds your keys. Choose a project folder elsewhere.');
  if (path.parse(folder).root === folder) throw new Error('Choose a project folder, not a whole drive.');

  const core = `http://127.0.0.1:${cfg.port}`;
  try { await fetch(`${core}/health`, { signal: AbortSignal.timeout(2500) }); }
  catch { throw new Error('The AIHubPro core is not running. Double-click the AIHubPro desktop icon first.'); }

  // Team mode: a model for the main agent and one for each helper, all taken from the approved list.
  const teamMode = args.includes('--team');
  let team = { main: null, helpers: {} };
  if (teamMode) {
    let plan = {};
    try { plan = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'config', 'agent-models.json'), 'utf8')); }
    catch { console.log('Note: config\\agent-models.json is missing or unreadable, so team mode has no plan and every part uses one model.'); }
    team = pickTeam(plan, capable);
  }
  let model = wantModel ? usable.find(m => m.id === wantModel)
    : ((team.main && capable.find(m => m.id === team.main)) ?? capable[0] ?? usable.find(m => m.default) ?? usable[0]);
  if (!model) throw new Error(wantModel ? `"${wantModel}" is not an approved, in-date model. See: node tools\\code.mjs --list` : 'There is no usable model.');
  if (!model.toolCalls?.ok) console.log(`Note: ${model.id} has not passed the tool-calling test, so the agent may not be able to edit files with it.`);

  // The agent's own settings folder, kept out of the user profile. It never contains a key.
  const home = path.join(ROOT_DIR, 'data', 'agent', 'qwen');
  fs.mkdirSync(home, { recursive: true });
  // Tell the agent the real size of a local model's window, so it trims the conversation before the model overflows.
  const entryFor = m => {
    const e = { id: m.id, name: `${m.id} (${m.provider})`, envKey: 'OPENAI_API_KEY', baseUrl: `${core}/v1` };
    if (m.upstream === 'ollama') e.generationConfig = { timeout: 300000, contextWindowSize: (k => (k ? Number(k[1]) * 1024 : 8192))(/-(\d{1,3})k$/.exec(m.id)) };
    return e;
  };
  const list = (capable.length ? capable : usable).map(entryFor);
  if (!list.some(m => m.id === model.id)) list.unshift(entryFor(model));
  const settingsFile = path.join(home, 'settings.json');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { /* first run */ }
  settings.privacy = { ...settings.privacy, usageStatisticsEnabled: false };
  settings.general = { ...settings.general, enableAutoUpdate: false };
  settings.telemetry = { ...settings.telemetry, enabled: false };
  settings.security = { ...settings.security, auth: { ...settings.security?.auth, selectedType: 'openai' } };
  settings.model = { ...settings.model, name: model.id };
  settings.modelProviders = { openai: list };
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

  // Working-method skills (spec, plan, test, review, debug, safe changes): copied into the agent's own
  // settings folder so it can load them when a task calls for one. Plain instruction files, no code.
  const skillsFrom = path.join(ROOT_DIR, 'core', 'agent-skills');
  let skillCount = 0;
  if (fs.existsSync(skillsFrom)) {
    for (const name of fs.readdirSync(skillsFrom)) {
      const src = path.join(skillsFrom, name, 'SKILL.md');
      if (!/^[a-z0-9-]+$/.test(name) || !fs.existsSync(src)) continue;
      fs.mkdirSync(path.join(home, 'skills', name), { recursive: true });
      fs.copyFileSync(src, path.join(home, 'skills', name, 'SKILL.md'));
      skillCount += 1;
    }
  }

  // Helper agents (a reviewer, a test writer, a planner) the main agent can hand focused work to.
  const helpersFrom = path.join(ROOT_DIR, 'core', 'agent-helpers');
  let helperCount = 0;
  if (fs.existsSync(helpersFrom)) {
    fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
    for (const f of fs.readdirSync(helpersFrom)) {
      if (!/^[a-z0-9-]+\.md$/.test(f)) continue;
      // Rewritten on every start, so leaving team mode also removes the helper's own model again.
      const text = fs.readFileSync(path.join(helpersFrom, f), 'utf8');
      const own = team.helpers[f.slice(0, -3)] ?? null;
      fs.writeFileSync(path.join(home, 'agents', f), withModel(text, own === model.id ? null : own));
      helperCount += 1;
    }
  }

  const probe = spawnSync('qwen --version', { shell: true, encoding: 'utf8', timeout: 30000 });
  if (probe.status !== 0) throw new Error('Qwen Code is not installed. Install it with:  npm install -g @qwen-code/qwen-code');

  console.log(`Coding agent: Qwen Code ${String(probe.stdout).trim().split(/\s+/).pop()}`);
  console.log(`Project folder: ${folder}`);
  console.log(`Model: ${model.id} (${model.provider}), through the AIHubPro core, free only.`);
  if (teamMode) {
    console.log('Team mode: the code the agent reads is sent to these free providers. Leave out --team to keep it on this PC.');
    for (const [name, id] of Object.entries(team.helpers)) {
      const m = id && id !== model.id ? capable.find(c => c.id === id) : null;
      console.log(`  ${name}: ${m ? `${m.id} (${m.provider})` : 'same model as the main agent'}`);
    }
  }
  if (helperCount) console.log(`Helpers: ${helperCount} helper agents installed (code-reviewer, test-writer, planner). Type /agents manage inside the agent to see them.`);
  if (skillCount) console.log(`Skills: ${skillCount} working-method skills installed. Type /skills inside the agent to see them.`);
  console.log('Default mode: it asks before editing files or running commands. Type /quit to leave.\n');

  const passThrough = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
  const quoted = passThrough.map(a => `"${a.replace(/"/g, '\\"')}"`).join(' ');
  // Always start in Default mode: the agent asks before every file edit and every command.
  const mode = passThrough.includes('--approval-mode') ? '' : '--approval-mode default';
  const child = spawn(`qwen ${mode} ${quoted}`.trim(), {
    cwd: folder, shell: true, stdio: 'inherit',
    env: { ...process.env, QWEN_HOME: home, QWEN_USAGE_STATISTICS_ENABLED: 'false',
      OPENAI_API_KEY: cfg.coreApiKey, OPENAI_BASE_URL: `${core}/v1`, OPENAI_MODEL: model.id, QWEN_MODEL: model.id },
  });
  child.on('exit', code => process.exit(code ?? 0));
} catch (err) {
  console.error(`\nProblem: ${err.message}`);
  process.exit(1);
}
