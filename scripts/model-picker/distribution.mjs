// Explicit copy and verify of the picker's distributed files into consumer checkouts.
// Targets are always named by the caller; nothing is discovered or written implicitly.
//
// copy is all-or-nothing in intent: every target is checked before any write, and a target is
// accepted only when it is new, empty, or already a generated picker directory (allowlisted
// files, an optional manifest, nothing else). Files are staged beside their destination and
// renamed into place, so a symlink swapped in after the check is replaced, never followed.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DISTRIBUTED_FILES, PROVENANCE_FILE, buildProvenance, verifyProvenance } from '../../shared/model-picker/provenance.mjs';

const sourceDir = path.resolve(import.meta.dirname, '../../shared/model-picker');
const OWNED_NAMES = new Set([...DISTRIBUTED_FILES, PROVENANCE_FILE]);
const identity = info => `${info.dev}:${info.ino}`;
const lstatOrNull = async file => lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

async function canonicalFiles() {
  return new Map(await Promise.all(DISTRIBUTED_FILES.map(async name => [name, await readFile(path.join(sourceDir, name))])));
}

function requireTargets(targets) {
  if (!targets.length) throw new Error('at least one explicit target directory is required');
  for (const target of targets) {
    if (!path.isAbsolute(target)) throw new Error(`target must be an absolute path: ${target}`);
    if (path.resolve(target) !== target.replace(/(?<=.)\/+$/, '')) throw new Error(`target must be a normalized path: ${target}`);
    if (path.parse(path.resolve(target)).root === path.resolve(target)) throw new Error(`target must not be a filesystem root: ${target}`);
  }
  const lowered = targets.map(target => path.resolve(target).toLowerCase());
  if (new Set(lowered).size !== targets.length) throw new Error('duplicate target');
  for (const a of lowered) for (const b of lowered) {
    if (a !== b && b.startsWith(a + path.sep)) throw new Error(`targets overlap: ${a} contains ${b}`);
  }
}

// Walks the target's existing ancestors with lstat: no symlinks, and nothing that is, or sits
// inside, the canonical source (compared by filesystem identity, so case aliases count too).
async function inspectPath(target, sourceId, sourceReal) {
  if (path.resolve(target).toLowerCase().startsWith(sourceReal.toLowerCase())
    && (path.resolve(target).length === sourceReal.length || path.resolve(target)[sourceReal.length] === path.sep)) {
    throw new Error(`target is inside the canonical source: ${target}`);
  }
  let current = path.parse(target).root;
  const identities = [];
  let leaf = null;
  for (const segment of path.relative(current, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const info = await lstatOrNull(current);
    if (!info) { leaf = null; break; }
    if (info.isSymbolicLink()) throw new Error(`target path contains a symlink: ${current}`);
    if (!info.isDirectory()) throw new Error(`target path component is not a directory: ${current}`);
    if (identity(info) === sourceId) throw new Error(`target is or is inside the canonical source: ${target}`);
    identities.push(identity(info));
    leaf = info;
  }
  return { exists: leaf !== null && current === target, leaf, identities };
}

// A non-empty target is ours only when it holds the full file set and its own stored manifest
// verifies those exact bytes (any release, not just the current one). Drift or user edits refuse.
async function inspectContents(target) {
  const names = await readdir(target);
  if (!names.length) return;
  const found = new Map();
  for (const name of names) {
    if (!OWNED_NAMES.has(name)) throw new Error(`target holds an unrelated file, refusing: ${path.join(target, name)}`);
    const info = await lstat(path.join(target, name));
    if (!info.isFile()) throw new Error(`target entry is not a regular file (symlink or directory): ${path.join(target, name)}`);
    if (info.nlink > 1) throw new Error(`target file is hard-linked elsewhere: ${path.join(target, name)}`);
    if (name !== PROVENANCE_FILE) found.set(name, await readFile(path.join(target, name)));
  }
  const missing = [...OWNED_NAMES].filter(name => !names.includes(name));
  if (missing.length) throw new Error(`target is not a complete picker copy (missing ${missing.join(', ')}), refusing: ${target}`);
  let manifest = null;
  try { manifest = JSON.parse(await readFile(path.join(target, PROVENANCE_FILE), 'utf8')); } catch { /* verified below */ }
  const problems = verifyProvenance(found, manifest);
  if (problems.length) throw new Error(`target does not match its own manifest, refusing to overwrite (${problems.join('; ')}): ${target}`);
}

async function preflight(targets) {
  requireTargets(targets);
  const sourceReal = await realpath(sourceDir);
  const sourceId = identity(await stat(sourceDir));
  const plans = [];
  const claimed = new Set();
  for (const target of targets) {
    const found = await inspectPath(target, sourceId, sourceReal);
    if (found.exists) {
      const id = identity(found.leaf);
      if (claimed.has(id)) throw new Error(`two targets are the same directory: ${target}`);
      claimed.add(id);
      await inspectContents(target);
    }
    plans.push({ target, ...found });
  }
  return plans;
}

async function stage(plan, files, manifestText, staged) {
  await mkdir(plan.target, { recursive: true });
  // Directory created or swapped since the check: refuse rather than write through it.
  const info = await lstat(plan.target);
  if (info.isSymbolicLink() || !info.isDirectory() || (plan.exists && identity(info) !== identity(plan.leaf))) {
    throw new Error(`target changed during copy: ${plan.target}`);
  }
  const suffix = randomBytes(6).toString('hex');
  const outputs = [...files, [PROVENANCE_FILE, manifestText]];
  for (const [name, bytes] of outputs) {
    const temp = path.join(plan.target, `.${name}.${suffix}.tmp`);
    staged.push([temp, path.join(plan.target, name)]);
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o644 });
  }
}

/** Write the allowlisted files and manifest into each target; returns the digest. */
export async function copyPicker(targets) {
  const plans = await preflight(targets);
  const files = await canonicalFiles();
  const manifest = buildProvenance(files);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const stagedAll = [];
  try {
    for (const plan of plans) await stage(plan, files, manifestText, stagedAll);
  } catch (error) {
    await Promise.all(stagedAll.map(([temp]) => rm(temp, { force: true })));
    throw error;
  }
  // Renames replace a destination link itself instead of following it; the manifest lands last in each target.
  for (const [temp, destination] of stagedAll) await rename(temp, destination);
  return manifest.digest;
}

/** Problems for every target: bytes must equal the canonical source, the manifest must match, no extras. */
export async function checkPicker(targets) {
  requireTargets(targets);
  const sourceId = identity(await stat(sourceDir));
  const files = await canonicalFiles();
  const canonical = buildProvenance(files);
  const problems = [];
  for (const target of targets) {
    if (identity(await stat(target).catch(() => ({ dev: 'none', ino: 'none' }))) === sourceId) { problems.push(`${target}: is the canonical source`); continue; }
    const found = new Map();
    let entries;
    try { entries = await readdir(target); } catch { problems.push(`${target}: not a readable directory`); continue; }
    for (const name of entries) {
      if (!OWNED_NAMES.has(name)) { problems.push(`${target}: unexpected file ${name}`); continue; }
      if (!(await lstat(path.join(target, name))).isFile()) { problems.push(`${target}: ${name} is not a regular file`); continue; }
      if (name !== PROVENANCE_FILE) found.set(name, await readFile(path.join(target, name)));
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
