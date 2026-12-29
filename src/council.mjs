// Ask three: the same question goes to several approved models from different providers, and one more model
// merges their answers and lists where they disagreed. A disagreement is the cheapest warning that one of them invented something.
// Every request goes through the core's own chat route, so the free-only rules, the local-only rules and the ledger all apply.
import { decide } from './policy.mjs';
import { judgePrompt, DISAGREE_HEADING } from './prompts.mjs';

const LETTERS = ['A', 'B', 'C', 'D', 'E'];
const SAFETY = 0.8;      // stop using a model at 80% of its recorded daily limit: the limits are estimates

/**
 * Which models are near or past their daily limit, from today's ledger rows.
 * A limit marked `shared` is one allowance for the whole provider, so the provider's requests are added together.
 * Returns a function id -> reason string, or null when the model may be used.
 */
export function quotaCheck({ registry, today, exhausted = new Set() }) {
  const byId = new Map(registry.models.map(m => [m.id, m]));
  const sentBy = {};
  for (const [id, t] of Object.entries(today ?? {})) {
    const p = byId.get(id)?.provider;
    if (p) sentBy[p] = (sentBy[p] ?? 0) + (t.sent ?? 0);
  }
  return id => {
    const m = byId.get(id);
    if (!m) return 'not listed';
    if (exhausted.has(id) || exhausted.has(`provider:${m.provider}`)) return 'limit reached earlier in this run';
    const cap = Number(m.limits?.requestsPerDay);
    if (!Number.isFinite(cap) || cap <= 0) return null;
    const used = m.limits?.shared ? (sentBy[m.provider] ?? 0) : (today?.[id]?.sent ?? 0);
    return used >= Math.floor(cap * SAFETY) ? `near its daily limit (${used} of about ${cap} used today)` : null;
  };
}

/** Choose the panel. Returns { members: [id], judge: id|null, single: id|null, skipped: [{id, why}] }. */
export function pickCouncil({ plan, registry, blocked, now, skip = () => null, size = 3 }) {
  const usable = id => typeof id === 'string' && decide({ model: id, registry, blocked, now }).allow;
  const entry = id => registry.models.find(m => m.id === id);
  const skipped = [], members = [], providers = new Set();
  const ok = id => {
    if (!usable(id)) { skipped.push({ id, why: 'not approved or not in date' }); return false; }
    const why = skip(id);
    if (why) { skipped.push({ id, why }); return false; }
    return true;
  };
  for (const id of Array.isArray(plan?.members) ? plan.members : []) {
    if (members.length >= size) break;
    const e = entry(id);
    if (!e || e.upstream === 'ollama' || providers.has(e.provider) || members.includes(id)) continue;
    if (ok(id)) { members.push(id); providers.add(e.provider); }
  }
  const first = list => (Array.isArray(list) ? list : []).find(id => entry(id) && ok(id)) ?? null;
  // Prefer a judge that is not also on the panel, so no model marks its own work.
  const judgeList = Array.isArray(plan?.judge) ? plan.judge : [];
  const judge = first(judgeList.filter(id => !members.includes(id))) ?? first(judgeList);
  return { members, judge, single: first(plan?.single), skipped };
}

const textOf = j => {
  const m = j?.choices?.[0]?.message;
  return typeof m?.content === 'string' ? m.content.trim() : '';
};

/**
 * Wrap the core's own chat route as ask(model, messages) -> { ok, status, text, servedBy, code, message }.
 * `baseUrl` is the core itself. Never throws.
 */
export function makeAsk({ baseUrl, coreKey, fetchImpl = fetch, longWait = false, onLimit = () => {} }) {
  return async (model, messages, { signal, maxTokens } = {}) => {
    try {
      const res = await fetchImpl(`${baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${coreKey}`, ...(longWait ? { 'x-aihubpro-long-wait': '1' } : {}) },
        body: JSON.stringify({ model, messages, stream: false, ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
        signal,
      });
      const j = await res.json().catch(() => ({}));
      if (res.status === 429) onLimit(model);
      if (!res.ok) return { ok: false, status: res.status, text: '', code: j?.error?.code ?? 'failed', message: String(j?.error?.message ?? `The model answered with an error (${res.status}).`).slice(0, 400) };
      const text = textOf(j);
      if (!text) return { ok: false, status: 200, text: '', code: 'empty', message: 'The model sent an empty answer.' };
      return { ok: true, status: 200, text, servedBy: res.headers.get('x-aihubpro-served-by'), policy: res.headers.get('x-aihubpro-policy') };
    } catch (err) {
      return { ok: false, status: 0, text: '', code: err?.name === 'AbortError' ? 'stopped' : 'unreachable', message: err?.name === 'AbortError' ? 'Stopped.' : 'The core could not be reached.' };
    }
  };
}

/**
 * Run the panel. `messages` is the conversation (system message first, if any); its last user message is the question.
 * Returns { ok, answer, parts: [{label, model, provider, ok, text, message}], judge, merged, note }.
 */
export async function runCouncil({ ask, registry, members, judge, messages, signal }) {
  const provider = id => registry.models.find(m => m.id === id)?.provider ?? 'unknown';
  const answers = await Promise.all(members.map(id => ask(id, messages, { signal })));
  const parts = members.map((id, i) => ({ label: LETTERS[i], model: id, provider: provider(id), ok: answers[i].ok, text: answers[i].text, message: answers[i].ok ? undefined : answers[i].message }));
  const good = parts.filter(p => p.ok);
  if (!good.length) return { ok: false, parts, judge: null, merged: false, answer: '', note: 'None of the models answered. ' + parts.map(p => `${p.model}: ${p.message}`).join(' ') };
  if (good.length === 1 || !judge) {
    return { ok: true, parts, judge: null, merged: false, answer: good[0].text,
      note: good.length === 1 ? `Only one model answered (${good[0].model}), so nothing could be compared. Treat this as a single unchecked answer.` : 'No model was available to merge the answers; this is the first one, unmerged.' };
  }
  const question = [...messages].reverse().find(m => m.role === 'user');
  const convo = messages.filter(m => m.role !== 'system');
  const merged = await ask(judge, [{ role: 'system', content: judgePrompt(good) }, ...convo.slice(0, -1), { role: 'user', content: typeof question?.content === 'string' ? question.content : '' }], { signal });
  if (!merged.ok) {
    return { ok: true, parts, judge, merged: false, answer: good[0].text,
      note: `The merging model (${judge}) did not answer: ${merged.message} Showing the answer from ${good[0].model} unmerged; open "What each model said" to compare them yourself.` };
  }
  const flagged = new RegExp(`${DISAGREE_HEADING}[\\s\\S]*`, 'i').exec(merged.text)?.[0] ?? '';
  const disagreed = Boolean(flagged) && !/nothing of substance/i.test(flagged);
  return { ok: true, parts, judge, merged: true, answer: merged.text, disagreed,
    note: good.length < parts.length ? `${parts.length - good.length} of ${parts.length} models did not answer, so fewer answers were compared.` : null };
}
