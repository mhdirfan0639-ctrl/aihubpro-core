import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from './envfile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CORE_DIR = path.resolve(here, '..');
export const ROOT_DIR = path.resolve(CORE_DIR, '..');

export function defaultPaths(root = ROOT_DIR, coreDir = CORE_DIR) {
  return {
    secretsFile: path.join(root, 'secrets', 'core.env'),
    dataDir: path.join(root, 'data', 'core'),
    registryFile: path.join(coreDir, 'config', 'registry.json'),
    mediaDir: path.join(root, 'media'),
    audioDir: path.join(root, 'audio'),
    reportsDir: path.join(root, 'reports'),
  };
}

/** Build the runtime config. Throws with a clear message on anything unsafe or missing. */
export function loadConfig(env = process.env, paths = defaultPaths()) {
  const secrets = readEnvFile(paths.secretsFile);
  const get = (k, d) => env[k] ?? secrets[k] ?? d;

  const freeOnlyRaw = String(get('FREE_ONLY', '1')).toLowerCase();
  if (!['1', 'true', 'on', 'yes'].includes(freeOnlyRaw)) {
    throw new Error('FREE_ONLY cannot be switched off: paid mode does not exist in this version.');
  }
  const host = get('CORE_HOST', '127.0.0.1');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error(`CORE_HOST must be a loopback address; got "${host}".`);
  }
  const coreApiKey = get('CORE_API_KEY', '');
  if (coreApiKey.length < 24) {
    throw new Error(`CORE_API_KEY is missing or too short in ${paths.secretsFile}. Run: npm run setup`);
  }
  const gatewayKey = get('GATEWAY_KEY', '');
  if (!gatewayKey) {
    throw new Error(`GATEWAY_KEY is missing in ${paths.secretsFile}. Run: npm run setup`);
  }
  return {
    freeOnly: true,
    host,
    port: Number(get('CORE_PORT', '3100')),
    coreApiKey,
    gatewayKey,
    gatewayUrl: String(get('GATEWAY_URL', 'http://127.0.0.1:3001')).replace(/\/$/, ''),
    ollamaUrl: String(get('OLLAMA_URL', 'http://127.0.0.1:11434')).replace(/\/$/, ''),
    timeoutMs: Number(get('CORE_TIMEOUT_MS', '120000')),
    maxBodyBytes: Number(get('CORE_MAX_BODY_MB', '10')) * 1024 * 1024,
    searchKey: String(get('TAVILY_API_KEY', '')),
    searchUrl: String(get('SEARCH_URL', 'https://api.tavily.com/search')),
    ...paths,
  };
}
