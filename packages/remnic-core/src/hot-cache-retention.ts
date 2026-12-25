/**
 * When the hot-memories cache may keep memories it no longer serves. Holds no
 * memory content itself, only which dirs opted out and how often each dir's
 * memories were released for good.
 */

/** Dirs whose memories are released on every change instead of kept for reuse. */
const releaseOnChange = new Set<string>();

/**
 * `scopedCacheInvalidationEnabled: false` restores the full clear, so nothing is
 * kept for reuse either. A read that began under the other setting is not kept.
 */
export function setHotReuseAllowed(baseDir: string, allowed: boolean): void {
  if (allowed === isHotReuseAllowed(baseDir)) return;
  countRelease(baseDir);
  if (allowed) releaseOnChange.delete(baseDir);
  else releaseOnChange.add(baseDir);
}

export function isHotReuseAllowed(baseDir: string): boolean {
  return !releaseOnChange.has(baseDir);
}

export function resetHotReuse(): void {
  releaseOnChange.clear();
}

const releaseCountByDir = new Map<string, number>();
const releaseCountAtScanStart = new WeakMap<object, number>();

export function countRelease(baseDir: string): void {
  releaseCountByDir.set(baseDir, (releaseCountByDir.get(baseDir) ?? 0) + 1);
}

/** The stamps a scan is about to collect, tied to the moment it starts. */
export function beginScanSnapshot<Stamp>(baseDir: string): Map<string, Stamp> {
  const snapshot = new Map<string, Stamp>();
  releaseCountAtScanStart.set(snapshot, releaseCountByDir.get(baseDir) ?? 0);
  return snapshot;
}

/** True when the memories were released while the scan ran. Its result must not bring them back. */
export function isScanForgotten<Stamp>(baseDir: string, snapshot: Map<string, Stamp>): boolean {
  const atStart = releaseCountAtScanStart.get(snapshot);
  return atStart !== undefined && atStart !== (releaseCountByDir.get(baseDir) ?? 0);
}
