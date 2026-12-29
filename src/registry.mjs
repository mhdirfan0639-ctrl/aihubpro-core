import fs from 'node:fs';

const STATUSES = new Set(['verified_free', 'paid', 'unknown']);
const UPSTREAMS = new Set(['gateway', 'ollama']);

/** Load and validate the approved-model registry. A broken file is an error, never an empty allowlist by accident. */
export function loadRegistry(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`Cannot read registry ${file}: ${err.message}`);
  }
  return validateRegistry(parsed);
}

export function validateRegistry(reg) {
  if (!reg || !Array.isArray(reg.models)) throw new Error('Registry must have a "models" array.');
  const recheckDays = Number(reg.recheckDays ?? 30);
  if (!(recheckDays > 0)) throw new Error('Registry "recheckDays" must be a positive number.');
  const seen = new Set();
  for (const m of reg.models) {
    for (const f of ['id', 'provider', 'upstream', 'status']) {
      if (typeof m[f] !== 'string' || !m[f]) throw new Error(`Registry entry is missing "${f}": ${JSON.stringify(m)}`);
    }
    if (seen.has(m.id)) throw new Error(`Registry has a duplicate id: ${m.id}`);
    seen.add(m.id);
    if (!STATUSES.has(m.status)) throw new Error(`Registry entry ${m.id}: unknown status "${m.status}".`);
    if (!UPSTREAMS.has(m.upstream)) throw new Error(`Registry entry ${m.id}: unknown upstream "${m.upstream}".`);
    if (m.status === 'verified_free') {
      if (!m.evidence) throw new Error(`Registry entry ${m.id}: verified_free needs "evidence".`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(m.verifiedOn ?? '')) throw new Error(`Registry entry ${m.id}: verified_free needs "verifiedOn" as YYYY-MM-DD.`);
    }
    if (m.upstream === 'gateway' && !m.routedVia) throw new Error(`Registry entry ${m.id}: gateway models need "routedVia".`);
  }
  return { recheckDays, models: reg.models };
}
