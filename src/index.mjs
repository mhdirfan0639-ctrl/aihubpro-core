import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { loadRegistry } from './registry.mjs';
import { Ledger } from './ledger.mjs';
import { createServer } from './server.mjs';
import { decide } from './policy.mjs';
import path from 'node:path';
import { CORE_DIR } from './config.mjs';
import { DocsWatcher } from './docwatch.mjs';

let cfg, registry, ledger;
try {
  cfg = loadConfig();
  registry = loadRegistry(cfg.registryFile);
  ledger = new Ledger(cfg.dataDir);
  ledger.blocked(); // fail early on an unreadable block list
} catch (err) {
  // A configuration error is reported once and the process exits; nothing restarts it in a loop.
  console.error(`\n[core] Cannot start: ${err.message}\n`);
  process.exit(1);
}

// Re-read the approved list whenever the file changes, so edits apply without a restart.
// If the new file is invalid, every request is refused until it is fixed.
let registryMtime = fs.statSync(cfg.registryFile).mtimeMs;
function currentRegistry() {
  const mtime = fs.statSync(cfg.registryFile).mtimeMs;
  if (mtime !== registryMtime) {
    registry = loadRegistry(cfg.registryFile);
    registryMtime = mtime;
    const usable = registry.models.filter(m => decide({ model: m.id, registry, blocked: ledger.blocked() }).allow).length;
    console.log(`[core] approved list reloaded: ${usable} of ${registry.models.length} listed models usable`);
  }
  return registry;
}

const server = createServer({ cfg, registry: currentRegistry, ledger });
server.on('error', err => {
  console.error(`\n[core] Cannot start: ${err.code === 'EADDRINUSE' ? `port ${cfg.port} is already in use (is the core already running?)` : err.message}\n`);
  process.exit(1);
});
server.listen(cfg.port, cfg.host, () => {
  const blocked = ledger.blocked();
  const usable = registry.models.filter(m => decide({ model: m.id, registry, blocked }).allow).length;
  console.log(`AIHubPro core running on http://${cfg.host}:${cfg.port}`);
  console.log(`FREE_ONLY: on  |  approved and in date: ${usable} of ${registry.models.length} listed models  |  blocked: ${blocked.size}`);
  console.log(`Gateway: ${cfg.gatewayUrl}  |  Ledger: ${ledger.ledgerFile}`);
});

// Night Shift: once a minute, start the queued jobs if the nightly window is open. Nothing runs when nothing is queued.
setInterval(() => { try { server.nightShift.tick(); } catch (err) { console.error(`[core] Night Shift check failed: ${err?.message ?? err}`); } }, 60 * 1000).unref();

// Keep the index of your own documents up to date: look at the indexed folder every five minutes and re-index when it changed.
// Not while Night Shift is working, so the two do not compete for the graphics card.
const docsWatcher = new DocsWatcher({ indexDir: path.join(cfg.dataDir, 'docs'), indexer: path.join(CORE_DIR, 'tools', 'docs-index.mjs'),
  busy: () => Boolean(server.nightShift.status().running), log: text => console.log(`[core] ${text}`) });
server.docsWatcher = docsWatcher;
const lookAtDocs = () => docsWatcher.check().catch(err => console.error(`[core] Document check failed: ${err?.message ?? err}`));
setTimeout(lookAtDocs, 60 * 1000).unref();
setInterval(lookAtDocs, 5 * 60 * 1000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n[core] shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
