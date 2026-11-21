import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkPicker, copyPicker } from '../scripts/model-picker/distribution.mjs';
import { DISTRIBUTED_FILES, PROVENANCE_FILE, buildProvenance, verifyProvenance } from '../shared/model-picker/provenance.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'shared/model-picker');
const scratch = await mkdtemp(path.join(await realpath(tmpdir()), 'picker-dist-'));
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

test('targets must be explicit, absolute, normalized, distinct and not the source', async () => {
  await assert.rejects(copyPicker([]), /explicit target/);
  await assert.rejects(copyPicker(['relative']), /absolute/);
  await assert.rejects(copyPicker([`${scratch}/g/../g2`]), /normalized/);
  await assert.rejects(copyPicker([dir('g'), dir('g')]), /duplicate/);
  assert.match((await checkPicker([source])).join(), /canonical source/);
  await assert.rejects(copyPicker([source]), /canonical source/);
  await assert.rejects(copyPicker([path.join(source, 'sub')]), /canonical source/);
});

const snapshot = async target => JSON.stringify(await Promise.all((await readdir(target)).sort().map(async n => [n, (await readFile(path.join(target, n))).toString('base64')])));

test('copy refuses unsafe destinations and leaves unrelated bytes untouched', async () => {
  const unrelated = dir('victim'); await mkdir(unrelated); await writeFile(path.join(unrelated, 'notes.txt'), 'keep');
  const before = await snapshot(unrelated);
  for (const spelling of [unrelated, `${unrelated}/`]) {
    await assert.rejects(copyPicker([spelling]), /unrelated file/);
    assert.equal(await snapshot(unrelated), before);
  }

  const outside = dir('outside'); await mkdir(outside); await writeFile(path.join(outside, 'selection.mjs'), 'victim bytes');
  const linkedDir = dir('linked-dir'); await symlink(outside, linkedDir);
  await assert.rejects(copyPicker([linkedDir]), /symlink/);
  await assert.rejects(copyPicker([path.join(linkedDir, 'child')]), /symlink/);

  const fileLink = dir('file-link'); await mkdir(fileLink);
  await symlink(path.join(outside, 'selection.mjs'), path.join(fileLink, 'selection.mjs'));
  await assert.rejects(copyPicker([fileLink]), /not a regular file/);

  const hard = dir('hard'); await mkdir(hard);
  await link(path.join(outside, 'selection.mjs'), path.join(hard, 'selection.mjs'));
  await assert.rejects(copyPicker([hard]), /hard-linked/);

  const badManifest = dir('bad-manifest'); await mkdir(badManifest);
  for (const n of DISTRIBUTED_FILES) await writeFile(path.join(badManifest, n), 'x');
  await writeFile(path.join(badManifest, 'provenance.json'), '{"algorithm":"other"}');
  await assert.rejects(copyPicker([badManifest]), /does not match its own manifest/);

  assert.equal((await readFile(path.join(outside, 'selection.mjs'), 'utf8')), 'victim bytes');
  assert.deepEqual(await readdir(outside), ['selection.mjs']);
});

test('a trailing slash spelling is the same directory as its normalized form', async () => {
  const target = dir('slash');
  await copyPicker([`${target}/`]);
  assert.deepEqual(await checkPicker([`${target}//`]), []);
  assert.deepEqual((await readdir(target)).sort(), [...DISTRIBUTED_FILES, PROVENANCE_FILE].sort());
  await assert.rejects(copyPicker([target, `${target}/`]), /duplicate/);
  await assert.rejects(copyPicker([`${source}/`]), /canonical source/);
});

test('preflight refuses a directory in place of a generated file without staging writes', async () => {
  const target = dir('rename-fail'); await mkdir(target);
  await mkdir(path.join(target, 'selection.mjs'));
  await assert.rejects(copyPicker([target]));
  assert.deepEqual(await readdir(target), ['selection.mjs']);
});

test('a destination aliasing the source by symlink or case is refused', async () => {
  const alias = dir('source-alias'); await symlink(source, alias);
  await assert.rejects(copyPicker([alias]), /symlink|canonical source/);
  await assert.rejects(copyPicker([source.toUpperCase()]), /canonical source|symlink/);
});

test('a refused second target leaves the first untouched, and an accepted rerun replaces a generated directory', async () => {
  const first = dir('first'); const second = dir('second'); await mkdir(second); await writeFile(path.join(second, 'stray.txt'), 'x');
  await assert.rejects(copyPicker([first, second]), /unrelated file/);
  await assert.rejects(readdir(first), { code: 'ENOENT' });

  await copyPicker([first]);
  // A valid older release (its own manifest matches its own bytes) is replaced...
  const older = new Map(await Promise.all(DISTRIBUTED_FILES.map(async n => [n, Buffer.from(`// older ${n}\n`)])));
  for (const [n, bytes] of older) await writeFile(path.join(first, n), bytes);
  await writeFile(path.join(first, PROVENANCE_FILE), JSON.stringify(buildProvenance(older)));
  await copyPicker([first]);
  assert.deepEqual(await checkPicker([first]), []);
  assert.deepEqual((await readdir(first)).sort(), [...DISTRIBUTED_FILES, PROVENANCE_FILE].sort());
  // ...but a user-edited or tampered copy is never overwritten.
  await writeFile(path.join(first, 'selection.mjs'), '// user edit\n');
  await assert.rejects(copyPicker([first]), /does not match its own manifest/);
  assert.equal(await readFile(path.join(first, 'selection.mjs'), 'utf8'), '// user edit\n');

  const empty = dir('empty'); await mkdir(empty);
  await copyPicker([empty]);
  assert.deepEqual(await checkPicker([empty]), []);
});

test('partial sets, root and overlapping targets are refused', async () => {
  const partial = dir('partial'); await mkdir(partial); await writeFile(path.join(partial, 'selection.mjs'), 'mine');
  await assert.rejects(copyPicker([partial]), /not a complete picker copy/);
  assert.equal(await readFile(path.join(partial, 'selection.mjs'), 'utf8'), 'mine');
  const generated = dir('gen'); await copyPicker([generated]);
  await rm(path.join(generated, PROVENANCE_FILE));
  await assert.rejects(copyPicker([generated]), /not a complete picker copy/);
  await assert.rejects(copyPicker(['/']), /filesystem root/);
  await assert.rejects(copyPicker([dir('outer'), dir('outer/inner')]), /overlap/);
  await assert.rejects(readdir(dir('outer')), { code: 'ENOENT' });
});

test('check refuses a symlinked output file', async () => {
  const target = dir('check-link'); await copyPicker([target]);
  await rm(path.join(target, 'selection.mjs')); await symlink(path.join(source, 'selection.mjs'), path.join(target, 'selection.mjs'));
  assert.match((await checkPicker([target])).join(), /selection\.mjs is not a regular file/);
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
  const leak = /\/Users\/|\/home\/|sk-ant|BEGIN [A-Z ]*PRIVATE KEY/;
  const files = [...DISTRIBUTED_FILES.map(n => path.join(source, n)),
    ...['scripts/model-picker.mjs', 'scripts/model-picker/distribution.mjs'].map(f => path.join(root, f))];
  for (const file of files) assert.doesNotMatch(await readFile(file, 'utf8'), leak, file);
  for (const name of DISTRIBUTED_FILES) {
    const specifiers = [...(await readFile(path.join(source, name), 'utf8')).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    for (const specifier of specifiers) {
      assert.match(specifier, /^(?:node:[a-z/]+|\.\/[\w.-]+)$/, `${name} imports ${specifier}`);
      if (specifier.startsWith('./')) assert.ok(DISTRIBUTED_FILES.includes(specifier.slice(2)), `${name} imports undistributed ${specifier}`);
    }
  }
});
