import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, isInDate, localOffers } from '../src/policy.mjs';
import { validateRegistry } from '../src/registry.mjs';

const now = new Date('2026-11-15T00:00:00Z');
const registry = validateRegistry({
  recheckDays: 30,
  models: [
    { id: 'free-a', provider: 'p', upstream: 'gateway', routedVia: 'p/free-a', status: 'verified_free', evidence: 'e', verifiedOn: '2026-11-13' },
    { id: 'paid-a', provider: 'p', upstream: 'gateway', routedVia: 'p/paid-a', status: 'paid' },
    { id: 'unknown-a', provider: 'p', upstream: 'gateway', routedVia: 'p/unknown-a', status: 'unknown' },
    { id: 'stale-a', provider: 'p', upstream: 'gateway', routedVia: 'p/stale-a', status: 'verified_free', evidence: 'e', verifiedOn: '2026-10-01' },
    { id: 'local-a', provider: 'local', upstream: 'ollama', status: 'verified_free', evidence: 'runs on this PC', verifiedOn: '2026-11-14' },
  ],
});
const d = (model, blocked) => decide({ model, registry, blocked, now });

test('1. verified_free model in date is allowed', () => {
  const r = d('free-a');
  assert.equal(r.allow, true);
  assert.equal(r.entry.id, 'free-a');
});
test('2. paid model is refused', () => assert.deepEqual([d('paid-a').allow, d('paid-a').code], [false, 'paid']));
test('3a. unknown-status model is refused', () => assert.deepEqual([d('unknown-a').allow, d('unknown-a').code], [false, 'unknown']));
test('3b. unlisted model is refused', () => assert.deepEqual([d('gpt-whatever').allow, d('gpt-whatever').code], [false, 'not_listed']));
test('4. expired verification is refused', () => assert.deepEqual([d('stale-a').allow, d('stale-a').code], [false, 'expired']));
test('5. missing model and "auto" are refused', () => {
  assert.equal(d(undefined).code, 'model_required');
  assert.equal(d('').code, 'model_required');
  assert.equal(d(42).code, 'model_required');
  assert.equal(d('auto').code, 'auto_not_allowed');
  assert.equal(d('AUTO:fast').code, 'auto_not_allowed');
});
test('blocked route is refused', () => assert.equal(d('free-a', new Set(['free-a'])).code, 'route_blocked'));
test('verification exactly at the window edge still counts; one day past does not', () => {
  const e = { verifiedOn: '2026-10-16' };
  assert.equal(isInDate(e, 30, now), true);
  assert.equal(isInDate({ verifiedOn: '2026-10-15' }, 30, now), false);
});
test('a verification date far in the future is not trusted', () => assert.equal(isInDate({ verifiedOn: '2027-06-01' }, 30, now), false));
test('local offers list only approved local models', () => assert.deepEqual(localOffers(registry, new Set(), now), ['local-a']));
test('registry validation rejects verified_free without evidence or date', () => {
  assert.throws(() => validateRegistry({ models: [{ id: 'x', provider: 'p', upstream: 'gateway', routedVia: 'p/x', status: 'verified_free' }] }));
  assert.throws(() => validateRegistry({ models: [{ id: 'x', provider: 'p', upstream: 'gateway', routedVia: 'p/x', status: 'free' }] }));
  assert.throws(() => validateRegistry({ models: 'nope' }));
});
