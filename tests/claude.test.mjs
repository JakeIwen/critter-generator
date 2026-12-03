import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Claude } from '../server/claude.mjs';
import { claudeEnvironment, resolveClaudeExecutable } from '../server/provider-cli.mjs';
import { GENERATION_INSTRUCTIONS } from '../shared/generation-instructions.mjs';

const model = { value: 'fable', displayName: 'Fable', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'], isDefault: true };
function fixture({ messages = [], account = { subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
  initialization, hold = false, models = [model], getSettings } = {}) {
  const calls = [], inputs = [];
  let closed = 0, interrupted = 0, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const query = call => {
    calls.push(call);
    return { initializationResult: initialization ?? (async () => ({})), accountInfo: async () => account,
      supportedModels: async () => models, close: () => { closed++; }, interrupt: async () => { interrupted++; },
      async *[Symbol.asyncIterator]() {
        for await (const input of call.prompt) inputs.push(input);
        entered();
        if (hold) await new Promise(resolve => call.options.abortController.signal.addEventListener('abort', resolve, { once: true }));
        else for (const message of messages) yield message;
      } };
  };
  const provider = new Claude(os.tmpdir(), { query, resolveExecutable: () => '/fixture/claude', discoveryTimeoutMs: 15, getSettings });
  return { provider, calls, inputs, started, closed: () => closed, interrupted: () => interrupted };
}

test('Claude discovers lazily with an idle prompt and restricted subscription environment', async () => {
  const { provider, calls, closed } = fixture();
  assert.equal(calls.length, 0); assert.equal(provider.state.connected, false);
  assert.deepEqual(await provider.models(), [{ id: 'fable', resolvedModel: null, label: 'Fable', description: null,
    efforts: ['low', 'high', 'max'], defaultEffort: 'high', isDefault: true }]);
  const options = calls[0].options;
  assert.deepEqual(options.tools, []); assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true); assert.equal(options.persistSession, false);
  assert.equal(options.permissionMode, 'dontAsk');
  assert.deepEqual(options.extraArgs, { restricted: null, 'disable-slash-commands': null });
  assert.equal(closed(), 1); assert.equal(provider.state.connected, true);
  assert.deepEqual(claudeEnvironment({ HOME: '/fixture', PATH: '/bin', ANTHROPIC_API_KEY: 'secret', OPENAI_BASE_URL: 'gateway',
    CRITTER_PASSCODE: 'secret', CLAUDE_CONFIG_DIR: '/wrong' }), {
    HOME: '/fixture', PATH: '/bin', CLAUDE_AGENT_SDK_CLIENT_APP: 'critter-generator/1.0',
  });
  assert.equal(claudeEnvironment({ HOME: '/fixture', CLAUDE_CODE_OAUTH_TOKEN: 'shared' }).CLAUDE_CODE_OAUTH_TOKEN, 'shared');
});

test('Claude returns structured output, reads a PNG reference, and reports the session id', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'critter-claude-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = path.join(directory, 'reference.not-a-png-extension');
  const bytes = await readFile(new URL('../server/assets/example-lantern-portrait.png', import.meta.url));
  await writeFile(image, bytes);
  const { provider, calls, inputs } = fixture({ messages: [
    { type: 'assistant', session_id: 'thread-1', message: { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'not the JSON' }] } },
    { type: 'result', subtype: 'success', session_id: 'thread-1', structured_output: { count: 4 }, result: 'fallback' },
  ] });
  const schema = { type: 'object', properties: { count: { type: 'integer' } } }, threads = [];
  const result = await provider.run({ prompt: 'Describe this specimen.', schema, imagePaths: [image], model: 'fable', effort: 'max', onThread: id => threads.push(id) });
  assert.deepEqual(result, { text: '{"count":4}', images: [], threadId: 'thread-1' });
  assert.deepEqual(threads, ['thread-1']);
  assert.deepEqual(inputs[0].message.content, [{ type: 'text', text: 'Describe this specimen.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }]);
  assert.equal(calls[1].options.model, 'fable'); assert.equal(calls[1].options.effort, 'max');
  assert.deepEqual(calls[1].options.outputFormat, { type: 'json_schema', schema });
  assert.equal(calls[1].options.systemPrompt, GENERATION_INSTRUCTIONS); assert.equal(calls[1].options.maxTurns, 3);
  // The shared subscription token is safe in the CLI's environment only while sessions have no tools.
  assert.deepEqual(calls[1].options.tools, []);
});

test('Claude falls back to assistant text but never treats error results as a specimen', async () => {
  const { provider } = fixture({ messages: [
    { type: 'assistant', session_id: 'thread', message: { content: [{ type: 'text', text: '{"ok":true}' }] } },
    { type: 'result', subtype: 'success', session_id: 'thread' },
  ] });
  assert.equal((await provider.run({ prompt: 'JSON', schema: { type: 'object' } })).text, '{"ok":true}');
  const failed = fixture({ messages: [{ type: 'result', subtype: 'error_max_turns', errors: ['Oops sk-secret Bearer secret'] }] });
  await assert.rejects(failed.provider.run({ prompt: 'JSON' }), /Oops \[redacted\] Bearer \[redacted\]/);
  await assert.rejects(provider.run({ prompt: 'Image', image: true }), /^Error: Claude cannot generate images$/);
});

test('Claude abort interrupts and closes the session even when the iterator has not returned', async () => {
  const { provider, started, closed, interrupted } = fixture({ hold: true });
  const controller = new AbortController();
  const result = provider.run({ prompt: 'Wait', signal: controller.signal });
  await started; controller.abort();
  await assert.rejects(result, /^Error: Generation cancelled\.$/);
  assert(closed() >= 2); assert.equal(interrupted(), 1);
  await assert.rejects(provider.run({ prompt: 'Already aborted', signal: controller.signal }), /cancelled/);
});

test('Claude discovery rejects API billing, unsigned accounts, missing executables and times out', async () => {
  for (const [account, reason] of [[{ apiProvider: 'gateway' }, /another API provider/],
    [{ apiProvider: 'firstParty', apiKeySource: 'env', subscriptionType: 'Claude Max' }, /API-key billing/],
    [{ apiProvider: 'firstParty', apiKeySource: 'none', subscriptionType: 'Claude Max' }, /API-key billing/],
    [{ apiProvider: 'firstParty', subscriptionType: 'Claude API' }, /could not be confirmed/],
    [{ apiProvider: 'firstParty', tokenSource: 'ANTHROPIC_AUTH_TOKEN' }, /not a subscription sign-in/],
    [{ apiProvider: 'firstParty', tokenSource: 'none' }, /not signed in/],
    [{}, /could not be confirmed/], [null, /could not be confirmed/]]) {
    const { provider } = fixture({ account });
    await assert.rejects(provider.models(), reason); assert.equal(provider.state.connected, false);
  }
  const timeout = fixture({ initialization: () => new Promise(() => {}) });
  await assert.rejects(timeout.provider.models(), /discovery timed out/); assert.equal(timeout.closed(), 1);
  const missing = new Claude(os.tmpdir(), { query: () => assert.fail('Must not spawn any CLI'), resolveExecutable: () => undefined });
  await assert.rejects(missing.models(), /CLI is unavailable/);
});

test('Claude listing strips only a trailing recommended marker and carries the resolved model identity', async () => {
  const { provider } = fixture({ models: [
    { ...model, value: 'default', displayName: 'Default (Recommended)  ', resolvedModel: 'claude-opus-5-5[1m]' },
    { ...model, value: 'sonnet', displayName: 'Sonnet 5.5  (recommended)', resolvedModel: 'claude-sonnet-5-5[1m]' },
    { ...model, value: 'haiku', displayName: 'Haiku 5.5 (RECOMMENDED)', resolvedModel: 'claude-haiku-5-5' },
    { ...model, value: 'named', displayName: 'Named (recommended) preview' },
  ] });
  const models = await provider.models();
  assert.deepEqual(models.map(({ id, label, resolvedModel }) => ({ id, label, resolvedModel })), [
    { id: 'default', label: 'Default', resolvedModel: 'claude-opus-5-5[1m]' },
    { id: 'sonnet', label: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5[1m]' },
    { id: 'haiku', label: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5' },
    { id: 'named', label: 'Named (recommended) preview', resolvedModel: null },
  ]);
});

test('Claude generation timeout reads current settings and closes the timed-out session', async t => {
  let generationTimeoutMinutes = 2;
  const { provider, started, interrupted } = fixture({ hold: true, getSettings: () => ({ generationTimeoutMinutes }) });
  await provider.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = provider.run({ prompt: 'Wait' });
  const rejected = assert.rejects(result, /after 2 minutes/);
  await started;
  t.mock.timers.tick(119_999); assert.equal(interrupted(), 0);
  t.mock.timers.tick(1); await rejected; assert.equal(interrupted(), 1);
  generationTimeoutMinutes = 1;
  const next = provider.run({ prompt: 'Wait again' });
  const nextRejected = assert.rejects(next, /after 1 minute\./);
  t.mock.timers.tick(60_000); await nextRejected;
});

test('discovery preserves the latest resolved Fable alias alongside older releases', async () => {
  const { provider } = fixture({ models: [
    { ...model, resolvedModel: 'claude-fable-8-2', displayName: 'Fable 8.2' },
    { ...model, value: 'claude-fable-8-1', resolvedModel: 'claude-fable-8-1' },
  ] });
  const listed = await provider.models();
  assert.deepEqual(listed.map(({ id, resolvedModel }) => ({ id, resolvedModel })), [
    { id: 'fable', resolvedModel: 'claude-fable-8-2' },
    { id: 'claude-fable-8-1', resolvedModel: 'claude-fable-8-1' },
  ]);
  assert.equal(listed.find(item => item.id === 'fable').label, 'Fable 8.2');
});

test('the isolated-check marker disables even an explicitly resolvable Claude executable', t => {
  const keys = ['CRITTER_CHECK_MARKER', 'CRITTER_CLAUDE_EXECUTABLE'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  } });
  delete process.env.CRITTER_CHECK_MARKER;
  process.env.CRITTER_CLAUDE_EXECUTABLE = process.execPath;
  assert.equal(resolveClaudeExecutable(), process.execPath);
  process.env.CRITTER_CHECK_MARKER = 'isolated-fixture';
  assert.equal(resolveClaudeExecutable(), undefined);
});

test('Claude refusal stop reasons and no-fallback notices become plain declines with original evidence', async () => {
  const reply = 'I cannot write this specimen.\nPlease change the description.';
  for (const messages of [
    [{ type: 'result', subtype: 'success', stop_reason: 'refusal', result: reply }],
    [{ type: 'assistant', message: { stop_reason: 'refusal', content: [{ type: 'text', text: reply }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Refused response.'] }],
    [{ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } },
      { type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'fable', api_refusal_category: 'bio', content: 'Request declined.' },
      { type: 'result', subtype: 'error_max_structured_output_retries', errors: ['Could not produce structured output.'] }],
  ]) {
    const { provider } = fixture({ messages });
    await assert.rejects(provider.run({ prompt: 'Describe', schema: { type: 'object' } }), error => {
      assert.equal(error.message, 'Claude declined to write this specimen: “I cannot write this specimen. Please change the description.”.');
      assert.equal(error.providerResponse.text, reply); assert(error.providerResponse.failure); return true;
    });
  }
});

test('Claude structured-output exhaustion is not itself evidence of a refusal or safety block', async () => {
  const { provider } = fixture({ messages: [
    { type: 'assistant', message: { content: [{ type: 'text', text: '{"unfinished":' }] } },
    { type: 'result', subtype: 'error_max_structured_output_retries', stop_reason: 'end_turn', is_error: true,
      errors: ['Could not produce the required structured response.'] },
  ] });
  await assert.rejects(provider.run({ prompt: 'Describe', schema: { type: 'object' } }), error => {
    assert.equal(error.message, 'Could not produce the required structured response.');
    assert.equal(error.providerResponse.failure.subtype, 'error_max_structured_output_retries'); return true;
  });
});

test('Claude fallback success is not rejected because the original model refused', async () => {
  const { provider } = fixture({ messages: [
    { type: 'assistant', message: { id: 'first', stop_reason: 'refusal', content: [{ type: 'text', text: 'I cannot help.' }] } },
    { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry' },
    { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: '{"ok":' }] } },
    { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: 'true}' }] } },
    { type: 'result', subtype: 'success', stop_reason: 'end_turn' },
  ] });
  assert.deepEqual(JSON.parse((await provider.run({ prompt: 'Describe', schema: { type: 'object' } })).text), { ok: true });
});

test('late Claude fallback notices preserve the replacement reply rather than clearing it', async () => {
  const { provider } = fixture({ messages: [
    { type: 'assistant', message: { id: 'first', stop_reason: 'refusal', content: [{ type: 'text', text: 'I cannot help.' }] } },
    { type: 'assistant', message: { id: 'second', content: [{ type: 'thinking', thinking: 'private' }] } },
    { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: '{"ok":true}' }] } },
    { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry' },
    { type: 'result', subtype: 'success', stop_reason: 'end_turn' },
  ] });
  assert.equal((await provider.run({ prompt: 'Describe', schema: { type: 'object' } })).text, '{"ok":true}');
});

// The per-prompt gate: the exact session that would carry the prompt must prove a subscription first.
function gateFixture({ account, images = [], getAccount, ...rest } = {}) {
  const reads = [];
  let current = account ?? { subscriptionType: 'Claude Max', apiProvider: 'firstParty' };
  const fixed = fixture({ ...rest, account: undefined, messages: [{ type: 'result', subtype: 'success', result: 'ok' }] });
  const provider = fixed.provider;
  const base = provider.query;
  provider.query = call => { const session = base(call); session.accountInfo = async () => getAccount ? getAccount(call) : current; return session; };
  provider.readImage = async file => { reads.push(file); return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]); };
  return { ...fixed, reads, setAccount: value => { current = value; }, images };
}

test('a prompt session whose sign-in turns unprovable receives no prompt data and reads no images', async () => {
  const g = gateFixture();
  assert.equal((await g.provider.run({ prompt: 'ok' })).text, 'ok');
  assert.equal(g.inputs.length, 1);
  for (const account of [{ apiProvider: 'firstParty', apiKeySource: 'env', subscriptionType: 'Claude Max' },
    { apiProvider: 'bedrock' }, { apiProvider: 'firstParty', tokenSource: 'SOME_NEW_SOURCE' }, undefined, { apiProvider: 'firstParty' }]) {
    const before = g.inputs.length, closedBefore = g.closed();
    g.setAccount(account);
    await assert.rejects(g.provider.run({ prompt: 'secret prompt', imagePaths: ['/fixture/a.png'] }), /subscription|signed in|confirmed|another API provider/);
    assert.equal(g.inputs.length, before, 'no input is yielded'); assert.deepEqual(g.reads, []);
    assert(g.closed() > closedBefore, 'the denied session is closed');
    assert.equal(g.provider.active, false);
  }
});

test('an accountInfo failure, hang or malformed value denies the prompt within the bounded lifetime', async () => {
  for (const getAccount of [async () => { throw new Error('boom sk-secret'); }, () => Promise.reject(''), () => new Promise(() => {}), async () => 'not an account']) {
    const g = gateFixture({ getAccount: (call) => call.options.model ? getAccount() : { subscriptionType: 'Claude Max', apiProvider: 'firstParty' } });
    await assert.rejects(g.provider.run({ prompt: 'p', imagePaths: ['/fixture/a.png'] }), error => !/sk-secret/.test(error.message));
    assert.equal(g.inputs.length, 0); assert.deepEqual(g.reads, []);
  }
});

test('an aborted or closed run never opens the gate, even if the account would pass', async () => {
  const controller = new AbortController();
  const g = gateFixture({ getAccount: () => new Promise(resolve => setTimeout(() => resolve({ subscriptionType: 'Claude Max', apiProvider: 'firstParty' }), 5)) });
  await g.provider.models();
  const run = g.provider.run({ prompt: 'p', imagePaths: ['/fixture/a.png'], signal: controller.signal });
  controller.abort();
  await assert.rejects(run, /cancelled/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(g.inputs.length, 0); assert.deepEqual(g.reads, []);
  const again = gateFixture({ getAccount: () => new Promise(resolve => setTimeout(() => resolve({ subscriptionType: 'Claude Max', apiProvider: 'firstParty' }), 5)) });
  await again.provider.models();
  const closing = again.provider.run({ prompt: 'p', imagePaths: ['/fixture/a.png'] });
  closing.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 1));
  again.provider.close();
  await closing.catch(() => {});
  assert.equal(again.inputs.length, 0); assert.deepEqual(again.reads, []);
});

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// The SDK may pull the input generator as soon as the session exists, so the fake does too.
function eagerProvider({ initialization, readImage }) {
  const calls = [], inputs = [];
  const query = call => {
    calls.push(call);
    const pulled = (async () => { for await (const input of call.prompt) inputs.push(input); })();
    return { initializationResult: initialization ?? (async () => ({})), accountInfo: async () => ({ subscriptionType: 'Claude Max', apiProvider: 'firstParty' }),
      supportedModels: async () => [model], close() {}, interrupt: async () => {},
      async *[Symbol.asyncIterator]() { await pulled; yield { type: 'result', subtype: 'success', result: 'ok' }; } };
  };
  return { provider: new Claude(os.tmpdir(), { query, resolveExecutable: () => '/fixture/claude', readImage }), calls, inputs };
}

test('close() during connect aborts the held run before any prompt session is created', async () => {
  const gate = deferred(); let first = true;
  const { provider, calls, inputs } = eagerProvider({ initialization: async () => { if (first) { first = false; await gate.promise; } },
    readImage: async () => assert.fail('no image read') });
  const run = provider.run({ prompt: 'p', imagePaths: ['/fixture/a.png'] });
  run.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 1));
  provider.close(); gate.resolve();
  await assert.rejects(run, /cancelled/);
  assert.equal(calls.length, 1, 'only the discovery probe ran'); assert.deepEqual(inputs, []); assert.equal(provider.active, false);
});

test('close() while an image read is in flight yields nothing, and a closed run reads no further image', async () => {
  const first = deferred(), reads = [];
  const { provider, inputs } = eagerProvider({ readImage: async file => { reads.push(file); await first.promise; return PNG; } });
  await provider.models();
  const run = provider.run({ prompt: 'p', imagePaths: ['/fixture/a.png', '/fixture/b.png'] });
  run.catch(() => {});
  while (!reads.length) await new Promise(resolve => setTimeout(resolve, 1));
  provider.close(); first.resolve();
  await run.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(reads, ['/fixture/a.png']); assert.deepEqual(inputs, []);
});
