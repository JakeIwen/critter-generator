// Explicit copy and verify of the picker's distributed files into consumer checkouts.
// Targets are always named by the caller; nothing is discovered or written implicitly.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DISTRIBUTED_FILES, PROVENANCE_FILE, buildProvenance, verifyProvenance } from '../../shared/model-picker/provenance.mjs';

const sourceDir = path.resolve(import.meta.dirname, '../../shared/model-picker');

async function canonicalFiles() {
  return new Map(await Promise.all(DISTRIBUTED_FILES.map(async name => [name, await readFile(path.join(sourceDir, name))])));
}
function requireTargets(targets) {
  if (!targets.length) throw new Error('at least one explicit target directory is required');
  for (const target of targets) if (!path.isAbsolute(target)) throw new Error(`target must be an absolute path: ${target}`);
  if (new Set(targets.map(target => path.resolve(target))).size !== targets.length) throw new Error('duplicate target');
  if (targets.some(target => path.resolve(target) === sourceDir)) throw new Error('target is the canonical source');
}

/** Write the allowlisted files and manifest into each target; returns the digest. */
export async function copyPicker(targets) {
  requireTargets(targets);
  const files = await canonicalFiles();
  const manifest = buildProvenance(files);
  for (const target of targets) {
    await mkdir(target, { recursive: true });
    for (const [name, bytes] of files) await writeFile(path.join(target, name), bytes);
    await writeFile(path.join(target, PROVENANCE_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest.digest;
}

/** Problems for every target: bytes must equal the canonical source, the manifest must match, no extras. */
export async function checkPicker(targets) {
  requireTargets(targets);
  const files = await canonicalFiles();
  const canonical = buildProvenance(files);
  const problems = [];
  for (const target of targets) {
    const found = new Map();
    let entries;
    try { entries = await readdir(target); } catch { problems.push(`${target}: not a readable directory`); continue; }
    for (const name of entries) {
      if (name === PROVENANCE_FILE) continue;
      if (!DISTRIBUTED_FILES.includes(name)) { problems.push(`${target}: unexpected file ${name}`); continue; }
      found.set(name, await readFile(path.join(target, name)));
    }
    let manifest = null;
    try { manifest = JSON.parse(await readFile(path.join(target, PROVENANCE_FILE), 'utf8')); } catch { /* reported below */ }
    for (const problem of verifyProvenance(found, manifest)) problems.push(`${target}: ${problem}`);
    for (const name of DISTRIBUTED_FILES) {
      if (found.has(name) && !found.get(name).equals(files.get(name))) problems.push(`${target}: differs from canonical ${name}`);
    }
    if (manifest?.digest !== canonical.digest) problems.push(`${target}: digest is not the canonical ${canonical.digest}`);
  }
  return problems;
}
