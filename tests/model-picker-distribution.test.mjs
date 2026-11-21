import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkPicker, copyPicker } from '../scripts/model-picker/distribution.mjs';
import { DISTRIBUTED_FILES, PROVENANCE_FILE, buildProvenance, verifyProvenance } from '../shared/model-picker/provenance.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'shared/model-picker');
const scratch = await mkdtemp(path.join(tmpdir(), 'picker-dist-'));
test.after(() => rm(scratch, { recursive: true, force: true }));
const dir = name => path.join(scratch, name);

test('copy writes exactly the allowlist plus a manifest, and check passes every consumer', async () => {
  const targets = [dir('a'), dir('b/nested')];
  const digest = await copyPicker(targets);
  for (const target of targets) {
    assert.deepEqual((await readdir(target)).sort(), [...DISTRIBUTED_FILES, PROVENANCE_FILE].sort());
    for (const name of DISTRIBUTED_FILES) assert.deepEqual(await readFile(path.join(target, name)), await readFile(path.join(source, name)));
    assert.equal(JSON.parse(await readFile(path.join(target, PROVENANCE_FILE), 'utf8')).digest, digest);
  }
  assert.deepEqual(await checkPicker(targets), []);
});

test('check reports drift, extras, a forged manifest and a missing target', async () => {
  const [a, b] = [dir('c'), dir('d')];
  await copyPicker([a, b]);
  await writeFile(path.join(a, 'selection.mjs'), '// edited\n');
  await writeFile(path.join(b, 'extra.mjs'), '');
  const problems = (await checkPicker([a, b, dir('absent')])).join('\n');
  assert.match(problems, /c: hash mismatch: selection\.mjs/);
  assert.match(problems, /c: differs from canonical selection\.mjs/);
  assert.match(problems, /d: unexpected file extra\.mjs/);
  assert.match(problems, /absent: not a readable directory/);

  const forged = dir('e');
  await copyPicker([forged]);
  const bytes = new Map(await Promise.all(DISTRIBUTED_FILES.map(async n => [n, await readFile(path.join(forged, n))])));
  bytes.set('selection.mjs', Buffer.from('// edited\n'));
  await writeFile(path.join(forged, 'selection.mjs'), bytes.get('selection.mjs'));
  await writeFile(path.join(forged, PROVENANCE_FILE), JSON.stringify(buildProvenance(bytes)));
  const forgedProblems = (await checkPicker([forged])).join('\n');
  assert.match(forgedProblems, /differs from canonical selection\.mjs/);
  assert.match(forgedProblems, /digest is not the canonical/);
});

test('a consumer verifies its own bytes without the owner checkout', async () => {
  const target = dir('f');
  await copyPicker([target]);
  const files = new Map(await Promise.all(DISTRIBUTED_FILES.map(async n => [n, await readFile(path.join(target, n))])));
  const manifest = JSON.parse(await readFile(path.join(target, PROVENANCE_FILE), 'utf8'));
  assert.deepEqual(verifyProvenance(files, manifest), []);
  files.set('selection.mjs', Buffer.from('x'));
  assert.deepEqual(verifyProvenance(files, manifest), ['hash mismatch: selection.mjs', 'digest mismatch']);
  assert.deepEqual(verifyProvenance(files, null), ['provenance manifest is malformed']);
  files.delete('selection.mjs');
  assert.match(verifyProvenance(files, manifest)[0], /missing distributed file/);
});

test('targets must be explicit, absolute, distinct and not the source', async () => {
  await assert.rejects(copyPicker([]), /explicit target/);
  await assert.rejects(copyPicker(['relative']), /absolute/);
  await assert.rejects(copyPicker([dir('g'), dir('g')]), /duplicate/);
  await assert.rejects(checkPicker([source]), /canonical source/);
});

test('the CLI is deterministic, writes only to named targets and rejects bad usage', async () => {
  const run = args => spawnSync(process.execPath, [path.join(root, 'scripts/model-picker.mjs'), ...args], { encoding: 'utf8' });
  const [one, two] = [dir('h'), dir('i')];
  assert.equal(run(['copy', '--target', one]).status, 0);
  assert.equal(run(['copy', '--target', two]).status, 0);
  assert.deepEqual(await readFile(path.join(one, PROVENANCE_FILE)), await readFile(path.join(two, PROVENANCE_FILE)));
  assert.equal(run(['check', '--target', one, '--target', two]).status, 0);
  await writeFile(path.join(two, 'selection.d.mts'), '');
  const bad = run(['check', '--target', one, '--target', two]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /selection\.d\.mts/);
  assert.equal(run(['copy']).status, 2);
  assert.equal(run(['bogus']).status, 2);
});

test('published picker artifacts are portable: no absolute paths, credentials or outside imports', async () => {
  const files = [...DISTRIBUTED_FILES.map(n => path.join(source, n)),
    ...['scripts/model-picker.mjs', 'scripts/model-picker/distribution.mjs'].map(f => path.join(root, f))];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /\/Users\/|\/home\/|sk-ant|BEGIN [A-Z ]*PRIVATE KEY/, file);
  }
  for (const name of DISTRIBUTED_FILES) {
    const specifiers = [...(await readFile(path.join(source, name), 'utf8')).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    for (const specifier of specifiers) assert.match(specifier, /^(?:node:[a-z/]+|\.\/[\w.-]+)$/, `${name} imports ${specifier}`);
  }
});

test('the portability scan rejects generic leak fixtures', () => {
  const leak = /\/Users\/|\/home\/|sk-ant|BEGIN [A-Z ]*PRIVATE KEY/;
  for (const text of ['/Users/someone/app', '/home/user/x', 'sk-ant-abc', '-----BEGIN RSA PRIVATE KEY-----']) assert.match(text, leak);
  assert.doesNotMatch('export const x = 1;', leak);
});
