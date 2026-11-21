// Content provenance for the distributed picker files. Node-only (node:crypto), no file I/O:
// callers pass bytes in. A consumer gate reads its local files, calls verifyProvenance with
// them and its provenance.json, and fails on any mismatch, so a hand-edited copy is caught
// without needing the owner checkout.
import { createHash } from 'node:crypto';

export const PROVENANCE_FILE = 'provenance.json';
// Sorted allowlist of files that carry code; provenance.json itself is the manifest.
export const DISTRIBUTED_FILES = Object.freeze([
  'claude-subscription.d.mts', 'claude-subscription.mjs', 'provenance.d.mts', 'provenance.mjs',
  'selection.d.mts', 'selection.mjs',
]);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Manifest for a Map or object of name -> bytes covering exactly DISTRIBUTED_FILES. */
export function buildProvenance(files) {
  const entries = DISTRIBUTED_FILES.map(name => {
    const bytes = files instanceof Map ? files.get(name) : files[name];
    if (bytes === undefined) throw new Error(`missing distributed file: ${name}`);
    return [name, sha256(bytes)];
  });
  const digest = sha256(entries.map(([name, hash]) => `${name}\0${hash}\n`).join(''));
  return { algorithm: 'sha256', files: Object.fromEntries(entries), digest };
}

/** Problems (empty when the local bytes match the manifest and cover exactly the allowlist). */
export function verifyProvenance(files, manifest) {
  const problems = [];
  const names = files instanceof Map ? [...files.keys()] : Object.keys(files);
  for (const name of names) if (!DISTRIBUTED_FILES.includes(name)) problems.push(`unexpected file: ${name}`);
  let expected;
  try { expected = buildProvenance(files); } catch (error) { return [...problems, error.message]; }
  if (manifest === null || typeof manifest !== 'object' || manifest.algorithm !== expected.algorithm) {
    return [...problems, 'provenance manifest is malformed'];
  }
  for (const name of DISTRIBUTED_FILES) {
    if (manifest.files?.[name] !== expected.files[name]) problems.push(`hash mismatch: ${name}`);
  }
  if (manifest.digest !== expected.digest) problems.push('digest mismatch');
  return problems;
}
