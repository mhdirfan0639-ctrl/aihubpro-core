const DAY_MS = 24 * 60 * 60 * 1000;

/** True when a verified_free entry's verification is still inside the re-check window. */
export function isInDate(entry, recheckDays, now = new Date()) {
  const verified = Date.parse(`${entry.verifiedOn}T00:00:00Z`);
  if (Number.isNaN(verified)) return false;
  return now.getTime() - verified <= recheckDays * DAY_MS && verified <= now.getTime() + DAY_MS;
}

/**
 * The FREE_ONLY decision. Default deny: a request is allowed only when the exact
 * model is listed, verified_free, in date and not blocked.
 * @returns {{allow: boolean, code: string, message: string, entry?: object}}
 */
export function decide({ model, registry, blocked = new Set(), now = new Date() }) {
  if (typeof model !== 'string' || !model.trim()) {
    return deny('model_required', 'Name the exact model to use. Automatic model selection is not allowed in FREE_ONLY mode.');
  }
  const id = model.trim();
  if (id.toLowerCase() === 'auto' || id.toLowerCase().startsWith('auto:')) {
    return deny('auto_not_allowed', 'Automatic model selection is not allowed in FREE_ONLY mode. Name an approved model.');
  }
  const entry = registry.models.find(m => m.id === id);
  if (!entry) return deny('not_listed', `Model "${id}" is not on the approved list, so its cost is unknown.`);
  if (entry.status === 'paid') return deny('paid', `Model "${id}" is marked paid.`, entry);
  if (entry.status !== 'verified_free') return deny('unknown', `Model "${id}" has not been verified as free.`, entry);
  if (!isInDate(entry, registry.recheckDays, now)) {
    return deny('expired', `The free verification for "${id}" dated ${entry.verifiedOn} is older than ${registry.recheckDays} days. Re-check the provider and update verifiedOn.`, entry);
  }
  if (blocked.has(id)) return deny('route_blocked', `Model "${id}" is blocked after a policy violation. Review data/core/blocked.json.`, entry);
  return { allow: true, code: 'ok', message: 'allowed', entry };
}

function deny(code, message, entry) {
  return { allow: false, code, message, entry };
}

/** Approved local models to offer when free cloud quota runs out. */
export function localOffers(registry, blocked = new Set(), now = new Date()) {
  return registry.models
    .filter(m => m.upstream === 'ollama' && decide({ model: m.id, registry, blocked, now }).allow)
    .sort((a, b) => (b.default === true) - (a.default === true))
    .map(m => m.id);
}
