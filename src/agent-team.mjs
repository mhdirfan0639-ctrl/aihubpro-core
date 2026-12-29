// Team mode for the coding agent: the main agent and each helper agent can use a different approved model.
// Pure functions only, so they can be checked without starting anything.

// A helper's model is written into its definition file as a bare model id. An id containing ':' would be
// read by the agent as "<login type>:<model>", so such ids (the local ones) are never assigned to a helper.
export const assignable = id => typeof id === 'string' && id.length > 0 && !id.includes(':') && !/[\r\n"\\]/.test(id);

// First id in `wanted` that is in `capable` (approved, in date, passed the tool-calling test).
export function firstCapable(wanted, capable, { forHelper = false } = {}) {
  const ok = new Set(capable.map(m => m.id));
  for (const id of Array.isArray(wanted) ? wanted : []) {
    if (ok.has(id) && (!forHelper || assignable(id))) return id;
  }
  return null;
}

// { main: id|null, helpers: { name: id|null } }
export function pickTeam(plan, capable) {
  const helpers = {};
  for (const [name, wanted] of Object.entries(plan?.helpers ?? {})) {
    if (/^[a-z0-9-]+$/.test(name)) helpers[name] = firstCapable(wanted, capable, { forHelper: true });
  }
  return { main: firstCapable(plan?.main, capable), helpers };
}

// Return the helper definition with a `model:` line set (or removed when id is null). Only the block
// between the first two '---' lines is touched; a file without that block is returned unchanged.
export function withModel(text, id) {
  const m = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) return text;
  const nl = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const lines = m[2].split(/\r?\n/).filter(l => !/^model\s*:/.test(l));
  if (id && assignable(id)) {
    const value = /^[A-Za-z0-9]/.test(id) ? id : `"${id}"`;
    const at = lines.findIndex(l => /^name\s*:/.test(l));
    lines.splice(at === -1 ? 0 : at + 1, 0, `model: ${value}`);
  }
  return m[1] + lines.join(nl) + m[3] + text.slice(m[0].length);
}
