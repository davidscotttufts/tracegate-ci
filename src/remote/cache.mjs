/** Remote gate: what the worker already has, so a submission sends only the rest.
 *
 * Plain data under the worker's own `cacheRoot`: Git pack files plus `tips`, the
 * commits whose whole history those packs hold. Git never runs in here, so nothing
 * in it can be configuration. Nothing in it is trusted either: a rebuild copies the
 * packs into its own new repository and `git fsck --full` re-hashes every object
 * there, so a damaged or tampered cache can only fail a rebuild. A failed rebuild
 * drops the cache, and the submitter then sends everything, as before there was one.
 *
 * It is written after a candidate was verified and before any of its code runs.
 */
import assert from 'node:assert/strict';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PACK_FILE = /^pack-[a-f0-9]{40}\.(?:pack|idx|rev)$/;
export const MAX_TIPS = 2000;
const MAX_PACKS = 60;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

const current = cacheRoot => join(cacheRoot, 'current');
function packFiles(directory) {
  return readdirSync(directory).filter(n => PACK_FILE.test(n) && lstatSync(join(directory, n)).isFile());
}
function copyPacks(from, to) {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  // A copy, never a hard link: the gate's own Git must not share files with the cache.
  // The index goes last, so a pack is never visible before its bytes are there.
  for (const n of packFiles(from).sort((a, b) => a.endsWith('.idx') - b.endsWith('.idx'))) {
    if (!existsSync(join(to, n))) copyFileSync(join(from, n), join(to, n), constants.COPYFILE_FICLONE);
  }
}

/** The commits a submitter may leave out. Empty when there is no usable cache. */
export function cachedTips(cacheRoot) {
  if (!cacheRoot) return [];
  try {
    const lines = readFileSync(join(current(cacheRoot), 'tips'), 'utf8').split('\n').filter(Boolean);
    return lines.length <= MAX_TIPS && lines.every(l => /^[a-f0-9]{40}$/.test(l)) ? lines : [];
  } catch { return []; }
}

/** Copy the cached packs into a new repository's object store; returns their tips. */
export function lendCache(cacheRoot, objectsDirectory) {
  const tips = cachedTips(cacheRoot);
  assert(tips.length > 0, 'nothing cached to build an incremental submission on');
  copyPacks(join(current(cacheRoot), 'pack'), join(objectsDirectory, 'pack'));
  return tips;
}

export function dropCache(cacheRoot) {
  if (cacheRoot) rmSync(current(cacheRoot), { recursive: true, force: true });
}

/** Replace the cache with a VERIFIED repository's packs. `tips` are the commits it was
 * just proven to hold. Past a bound the cache is dropped instead, so the next full
 * upload starts it again. Best effort: the caller's gate never depends on it. */
export function keepCache(cacheRoot, objectsDirectory, tips) {
  if (!cacheRoot) return false;
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const from = join(objectsDirectory, 'pack');
  const files = packFiles(from);
  const bytes = files.reduce((n, f) => n + lstatSync(join(from, f)).size, 0);
  const unique = [...new Set(tips)];
  if (unique.length > MAX_TIPS || bytes > MAX_BYTES || files.filter(f => f.endsWith('.pack')).length > MAX_PACKS) {
    dropCache(cacheRoot); return false;
  }
  for (const n of readdirSync(cacheRoot)) if (n.startsWith('next-')) rmSync(join(cacheRoot, n), { recursive: true, force: true });
  const next = mkdtempSync(join(cacheRoot, 'next-'));
  try {
    copyPacks(from, join(next, 'pack'));
    writeFileSync(join(next, 'tips'), `${unique.join('\n')}\n`, { mode: 0o600 });
    dropCache(cacheRoot);
    renameSync(next, current(cacheRoot));
    return true;
  } catch (error) { rmSync(next, { recursive: true, force: true }); throw error; }
}
