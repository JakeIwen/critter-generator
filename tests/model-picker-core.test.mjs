import test from 'node:test';
import assert from 'node:assert/strict';
import { pickerOption, resolveExactChoice, signInLabel, signInNotice, subscriptionRoute, uniqueModelMatch } from '../shared/model-picker/selection.mjs';
import { claudeSubscriptionProblem } from '../shared/model-picker/claude-subscription.mjs';

const claude = { route: 'claude-subscription', model: 'm1', efforts: ['low', 'high'] };
const codex = { route: 'codex-subscription', model: 'm1', efforts: [null, 'max'], unavailableReason: null };

test('routes and labels cover exactly the two sign-ins', () => {
  assert.equal(subscriptionRoute('claude'), 'claude-subscription');
  assert.equal(subscriptionRoute('codex'), 'codex-subscription');
  for (const bad of ['openai', 'API', '', 'constructor', '__proto__', null, undefined, 7, {}]) {
    assert.equal(subscriptionRoute(bad), null);
    assert.equal(signInLabel(bad), null);
  }
  assert.equal(signInLabel('claude-subscription'), 'Claude subscription sign-in');
  assert.equal(signInLabel('codex-subscription'), 'Codex via ChatGPT sign-in');
  assert.match(signInNotice, /^API grants do not apply to these sign-ins\. Plan limits apply\./);
  assert.doesNotMatch(signInNotice, /free|no charge|covered/i);
});

test('exact choice resolves the matching route even when ids are identical', () => {
  const rows = [claude, codex];
  assert.deepEqual(resolveExactChoice({ route: 'codex-subscription', model: 'm1', effort: null }, rows), { ok: true, row: codex });
  assert.deepEqual(resolveExactChoice({ route: 'claude-subscription', model: 'm1', effort: 'high' }, rows), { ok: true, row: claude });
});

test('exact choice fails closed without substituting', () => {
  const code = (choice, rows) => resolveExactChoice(choice, rows).code;
  const good = { route: 'claude-subscription', model: 'm1', effort: 'low' };
  assert.equal(code(good, [{ ...claude, model: 'other' }]), 'missing');
  assert.equal(code(good, []), 'missing');
  assert.equal(code(good, [claude, { ...claude }]), 'ambiguous');
  assert.equal(code(good, [{ ...claude, unavailableReason: 'signed out' }]), 'unavailable');
  assert.equal(code({ ...good, effort: 'max' }, [claude]), 'effort');
  assert.equal(code({ ...good, effort: null }, [claude]), 'effort');
  assert.equal(code({ ...good, route: 'api' }, [claude]), 'invalid');
  for (const bad of [null, undefined, 'x', {}, { ...good, model: '' }, { ...good, effort: undefined }, { ...good, effort: 3 }, { ...good, effort: '' }]) {
    assert.equal(code(bad, [claude]), 'invalid');
  }
  assert.equal(code(good, null), 'invalid');
  assert.equal(code(good, 'rows'), 'invalid');
});

test('malformed rows are never admitted and never skipped past', () => {
  const good = { route: 'claude-subscription', model: 'm1', effort: 'low' };
  for (const row of [null, 5, { ...claude, route: 'unknown' }, { ...claude, model: 7 }]) {
    assert.equal(resolveExactChoice(good, [row]).code, 'missing');
  }
  for (const row of [{ ...claude, efforts: 'low' }, { ...claude, efforts: [3] }, { ...claude, efforts: undefined }]) {
    assert.equal(resolveExactChoice(good, [row]).code, 'invalid');
    assert.equal(resolveExactChoice(good, [row, claude]).code, 'ambiguous');
    assert.equal(resolveExactChoice(good, [claude, row]).code, 'ambiguous');
  }
});

test('an unavailable duplicate is still ambiguous, not silently resolved', () => {
  const good = { route: 'claude-subscription', model: 'm1', effort: 'low' };
  assert.equal(resolveExactChoice(good, [claude, { ...claude, unavailableReason: 'x' }]).code, 'ambiguous');
});

test('uniqueModelMatch returns only a sole match', () => {
  const models = [{ id: 'a' }, { id: 'b' }, { id: 'a' }];
  assert.equal(uniqueModelMatch(models, m => m.id === 'b'), models[1]);
  assert.equal(uniqueModelMatch(models, m => m.id === 'a'), null);
  assert.equal(uniqueModelMatch(models, () => false), null);
  assert.equal(uniqueModelMatch(null, () => true), null);
  assert.equal(uniqueModelMatch(models, 'a'), null);
});

test('picker option names the sign-in lane and carries availability', () => {
  assert.deepEqual(pickerOption(codex, 'GPT'), { route: codex.route, model: 'm1', label: 'GPT · Codex via ChatGPT sign-in', disabled: false, reason: null });
  const off = pickerOption({ ...claude, unavailableReason: 'Claude is not signed in on this host.' });
  assert.equal(off.disabled, true);
  assert.equal(off.label, 'm1 · Claude subscription sign-in');
});

test('picker option refuses unsupported rows instead of showing an enabled null route', () => {
  for (const row of [null, undefined, 'x', {}, { ...claude, route: 'api' }, { ...claude, model: '' }, { ...claude, efforts: 'low' }]) {
    assert.equal(pickerOption(row), null);
  }
  assert.equal(pickerOption(claude, '').label, 'm1 · Claude subscription sign-in');
});

const sub = 'CLAUDE_CODE_OAUTH_TOKEN';
const problem = account => claudeSubscriptionProblem({ apiProvider: 'firstParty', ...account });
test('subscription proof admits named plans and subscription tokens only', () => {
  assert.equal(problem({ subscriptionType: 'Claude Max' }), null);
  assert.equal(problem({ subscriptionType: 'Claude Ultra', tokenSource: sub }), null);
  assert.equal(problem({ tokenSource: sub }), null);
  assert.equal(problem({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR' }), null);
});

test('subscription proof refuses API, other providers and ambiguity', () => {
  const state = account => claudeSubscriptionProblem(account)?.state;
  assert.equal(state({}), 'not-subscription');
  assert.equal(state({ apiProvider: 'bedrock', subscriptionType: 'Claude Max' }), 'not-subscription');
  assert.equal(state({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', apiKeySource: 'ANTHROPIC_API_KEY' }), 'not-subscription');
  assert.equal(state({ apiProvider: 'firstParty', subscriptionType: 'Claude API' }), 'not-subscription');
  assert.equal(problem({ subscriptionType: 'Claude Max', tokenSource: 'ANTHROPIC_AUTH_TOKEN' }).state, 'not-subscription');
  assert.equal(problem({ tokenSource: 'apiKeyHelper', subscriptionType: 'Claude Pro' }).state, 'not-subscription');
  assert.equal(problem({ tokenSource: 'none' }).state, 'signed-out');
  assert.equal(problem({}).state, 'signed-out');
  assert.equal(problem({ tokenSource: 'none', subscriptionType: 'Claude Max' }).state, 'not-subscription');
  assert.equal(problem({ subscriptionType: 'Pro' }).state, 'not-subscription');
  assert.equal(problem({ subscriptionType: 'Claude' }).state, 'not-subscription');
  assert.equal(problem({ tokenSource: 'mystery' }).state, 'not-subscription');
  assert.equal(problem({ tokenSource: sub, subscriptionType: 7 }).state, 'not-subscription');
  for (const malformed of [null, undefined, 'x', 3, []]) assert.equal(claudeSubscriptionProblem(malformed).state, 'not-subscription');
});

test('refusal reasons never echo raw account values', () => {
  const secret = 'sk-ant-SECRET-value';
  const accounts = [{ tokenSource: secret }, { subscriptionType: secret }, { apiProvider: secret }, { apiKeySource: secret },
    { subscriptionType: { secret } }, { tokenSource: `${secret}\u0000`.repeat(30) }];
  for (const extra of accounts) {
    const result = claudeSubscriptionProblem({ apiProvider: 'firstParty', ...extra });
    assert.ok(result.reason.length < 200);
    assert.doesNotMatch(JSON.stringify(result), /SECRET|sk-ant/);
  }
});
