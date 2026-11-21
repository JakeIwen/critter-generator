import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Claude } from '../server/claude.mjs';
import { GenerationJobs } from '../server/generation-jobs.mjs';
import { ModelCatalog } from '../server/model-catalog.mjs';
import { createSettingsRoutes } from '../server/settings-routes.mjs';
import { Store } from '../server/store.mjs';
import { readTrace } from '../server/generation-trace.mjs';
import { GENERATION_MODEL_KEY, PROVIDERS } from '../shared/generation-models.mjs';
import { signInNotice } from '../shared/model-picker/selection.mjs';
import { Settings, example } from '../shared/specimen.mjs';
import { mountSettingsPage } from '../src/settings-page.js';

const SHARED_ID = 'shared-model';
const claudeModel = { value: SHARED_ID, displayName: 'Shared', supportsEffort: true, supportedEffortLevels: ['low', 'high'], isDefault: true };
const codexModel = { id: SHARED_ID, label: 'Shared', description: null, efforts: ['low', 'max'], defaultEffort: 'low', isDefault: true };
const SUBSCRIBED = { subscriptionType: 'Claude Max', apiProvider: 'firstParty' };

// Real HTTP settings routes, real catalog and jobs, real Claude adapter over a fake SDK; fake Codex executor.
async function harness(t, { account = SUBSCRIBED, codexModels = [codexModel] } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'critter-routes-'));
  const store = new Store(directory), executed = [], sdkInputs = [];
  const png = await readFile(new URL('../server/assets/example-lantern-portrait.png', import.meta.url));
  let currentAccount = account;
  const query = call => ({
    initializationResult: async () => ({}), accountInfo: async () => currentAccount,
    supportedModels: async () => [claudeModel], close() {}, interrupt: async () => {},
    async *[Symbol.asyncIterator]() {
      for await (const input of call.prompt) sdkInputs.push({ model: call.options.model, effort: call.options.effort, input });
      yield { type: 'result', subtype: 'success', structured_output: { issues: [] }, result: '' };
    },
  });
  const claude = new Claude(directory, { query, resolveExecutable: () => '/fixture/claude', discoveryTimeoutMs: 50 });
  const codex = { state: { connected: true, model: SHARED_ID, reason: null }, connect: async () => {}, models: async () => codexModels,
    run: async options => {
      executed.push({ provider: 'codex', stage: options.stage, model: options.model, effort: options.effort });
      return options.image ? { text: '', images: [{ result: png.toString('base64') }], threadId: 'c' } : { text: JSON.stringify({ issues: [] }), images: [], threadId: 'c' };
    } };
  const providers = { [PROVIDERS.CODEX]: codex, [PROVIDERS.CLAUDE]: claude };
  const catalog = new ModelCatalog({ getSettings: () => store.appSettings(),
    discoverers: Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id, () => provider.models()])) });
  const app = express(); app.use(express.json());
  app.use(createSettingsRoutes({ store, catalog, isOwner: req => req.headers['test-owner'] === 'yes' }));
  const listener = app.listen(0, '127.0.0.1'); await once(listener, 'listening');
  t.after(async () => { await new Promise(resolve => listener.close(resolve)); store.db.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${listener.address().port}`;
  const request = (route, { selection, owner = true } = {}) => fetch(origin + route, { method: selection ? 'PUT' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(owner ? { 'test-owner': 'yes' } : {}) }, ...(selection ? { body: JSON.stringify(selection) } : {}) });
  const jobs = new GenerationJobs({ store, providers, catalog });
  const settings = Settings.parse({ prompt: 'A nonhuman animal.', absurdity: 50, deviancy: 0, lethality: 0, height: 100, review: true });
  // A portrait-only job: native image stage on Codex, then the advisory image review on the selected provider.
  let runs = 0;
  const runJob = async () => {
    const { jobId } = jobs.start({ settings, existing: { ...example, settings, id: `saved-${++runs}`, image: false, createdAt: '2026-01-01T00:00:00Z' } });
    await jobs.current?.promise;
    return { job: store.get('jobs', jobId), trace: readTrace(store, jobId) };
  };
  return { store, request, runJob, executed, sdkInputs, setAccount: value => { currentAccount = value; } };
}
const steps = trace => trace.steps.filter(step => step.provider).map(step => [step.stage, step.provider]);

test('saved Claude and Codex selections with an identical model id reach only their own executor', async t => {
  const h = await harness(t);
  const catalog = await (await h.request('/api/models')).json();
  assert.equal(catalog.catalog.signInNotice, signInNotice);
  assert.deepEqual(catalog.catalog.providers.map(item => [item.provider, item.route, item.signInLabel]), [
    ['codex', 'codex-subscription', 'Codex via ChatGPT sign-in'], ['claude', 'claude-subscription', 'Claude subscription sign-in']]);
  assert.equal((await h.request('/api/settings/generation', { selection: { provider: 'claude', model: SHARED_ID, effort: 'high' } })).status, 200);
  let run = await h.runJob();
  assert.deepEqual(steps(run.trace), [['design-review', 'claude'], ['image', 'codex'], ['image-review', 'claude']]);
  assert.deepEqual(h.executed.map(call => call.stage), ['image']);
  assert.deepEqual(h.sdkInputs.map(call => [call.model, call.effort]), [[SHARED_ID, 'high'], [SHARED_ID, 'high']]);
  h.executed.length = 0; h.sdkInputs.length = 0;
  assert.equal((await h.request('/api/settings/generation', { selection: { provider: 'codex', model: SHARED_ID, effort: 'max' } })).status, 200);
  run = await h.runJob();
  assert.deepEqual(steps(run.trace), [['design-review', 'codex'], ['image', 'codex'], ['image-review', 'codex']]);
  assert.deepEqual(h.executed.map(call => [call.stage, call.model, call.effort]), [['design-review', SHARED_ID, 'max'], ['image', SHARED_ID, 'max'], ['image-review', SHARED_ID, 'max']]);
  assert.deepEqual(h.sdkInputs, []);
});

test('a Claude session that stops proving a subscription is rejected with no input and no other executor', async t => {
  const h = await harness(t);
  await h.request('/api/settings/generation', { selection: { provider: 'claude', model: SHARED_ID, effort: 'high' } });
  h.setAccount({ apiProvider: 'firstParty', apiKeySource: 'env', subscriptionType: 'Claude Max' });
  const { trace } = await h.runJob();
  assert.equal(h.sdkInputs.length, 0, 'zero input read or yielded');
  assert.deepEqual(h.executed.map(call => call.stage), ['image'], 'the review is not rerouted to Codex');
  assert.equal(trace.steps.filter(step => step.stage === 'image-review' && step.provider === 'codex').length, 0);
  assert.match(JSON.stringify(trace), /subscription|signed in|confirmed|API-key/);
});

test('selections for unsupported routes, efforts, unknown models and duplicate rows never save or dispatch', async t => {
  const h = await harness(t, { codexModels: [codexModel, codexModel] });
  const before = h.store.generationModel();
  for (const selection of [{ provider: 'openai-api', model: SHARED_ID, effort: 'low' }, { provider: 'anthropic-api', model: SHARED_ID, effort: null },
    { provider: 'claude', model: SHARED_ID, effort: 'max' }, { provider: 'claude', model: 'nope', effort: 'low' },
    { provider: 'codex', model: SHARED_ID, effort: 'low' }, { provider: 'claude', model: SHARED_ID, effort: 'low', route: 'api' }]) {
    const rejected = await h.request('/api/settings/generation', { selection });
    if (selection.provider === 'codex') assert.match((await rejected.json()).error, /more than one Codex via ChatGPT sign-in entry/);
    assert.equal(rejected.status, 400);
  }
  assert.deepEqual(h.store.generationModel(), before);
  assert.equal((await h.request('/api/settings/generation', { selection: { provider: 'claude', model: SHARED_ID, effort: 'low' }, owner: false })).status, 403);
  // A stored legacy choice naming an unsupported provider fails before any executor runs.
  h.store.setMetadata(GENERATION_MODEL_KEY, { provider: 'openai-api', model: SHARED_ID, effort: 'low' });
  const { job } = await h.runJob();
  assert.equal(job.status === 'completed', false);
  assert.deepEqual(h.executed, []); assert.deepEqual(h.sdkInputs, []);
});

test('Settings labels each group with its sign-in lane and explains billing through a tap control', async t => {
  const section = { innerHTML: '', querySelector: () => ({ focus() {} }) };
  const providers = [{ provider: 'codex', route: 'codex-subscription', signInLabel: 'Codex via ChatGPT sign-in', available: true, reason: null, models: [codexModel] },
    { provider: 'claude', route: 'claude-subscription', signInLabel: 'Claude subscription sign-in', available: false, reason: 'Claude is not signed in on this host.', models: [] }];
  t.mock.method(globalThis, 'fetch', async url => {
    const bodies = { '/api/models': { catalog: { providers, refreshing: false, signInNotice }, selection: { provider: 'codex', model: SHARED_ID, effort: 'low' } },
      '/api/settings/app': { values: (await import('../shared/app-settings.mjs')).DEFAULT_APP_SETTINGS, efforts: ['low'] },
      '/api/settings/access': { emails: [], owner: null, emailSignIn: false }, '/api/stats': { recent: [], totals: [], durations: [], byModel: [] },
      '/api/appearance': { active: (await import('../shared/appearance.mjs')).defaultActiveTheme(), themes: [] } };
    return { ok: true, json: async () => bodies[url] };
  });
  const page = mountSettingsPage(() => section, { onError: error => assert.fail(error) });
  await page.show();
  assert.match(section.innerHTML, /<optgroup label="Codex via ChatGPT sign-in">/);
  assert.match(section.innerHTML, /<optgroup label="Claude subscription sign-in"><option value="" disabled>Claude is not signed in/);
  assert.match(section.innerHTML, /id="settings-sign-in-notice"[^>]* hidden>API grants do not apply/);
  // The info control is a sibling of the model label, not inside it, so the select's accessible name stays "Model".
  assert.match(section.innerHTML, /<label for="settings-model">Model<\/label><button type="button" id="settings-sign-in-info"[^>]*aria-label="About sign-in billing"/);
  assert.doesNotMatch(section.innerHTML, /<label[^>]*>(?:(?!<\/label>).)*settings-sign-in-info/s);
  section.onclick({ target: { closest: selector => selector === '#settings-sign-in-info' ? {} : null } });
  assert.match(section.innerHTML, /aria-expanded="true"/);
  assert.doesNotMatch(section.innerHTML, /id="settings-sign-in-notice"[^>]* hidden>/);
  assert.doesNotMatch(section.innerHTML, /\b(free|no charge|covered)\b/i);
});
