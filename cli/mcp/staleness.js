// Detects a long-running MCP server whose code on disk has moved on (new version or edited cli/).
import { LOADED_VERSION, readPackageVersion } from './server-info.js';
import { fingerprintCliSources } from './fingerprint.js';

export { fingerprintCliSources };

export const defaultProbe = () => ({ version: readPackageVersion(), fingerprint: fingerprintCliSources() });

export const computeSnapshot = (baseline, disk) => {
  const isVersionChanged = disk.version !== baseline.version;
  const isSourceChanged = disk.fingerprint !== baseline.fingerprint;
  const isStale = isVersionChanged || isSourceChanged;
  const diskLabel = isVersionChanged ? disk.version : `${disk.version} with changed cli/ sources`;
  const label = `loaded ${baseline.version}, disk ${diskLabel}`;
  const notice = isStale ? `stale chemx MCP server (${label}): reload the MCP server (or /mcp in Claude Code)` : null;
  return { isStale, isVersionChanged, isSourceChanged, loaded: baseline, disk, diskLabel, label, notice };
};

export const createStalenessProbe = ({ readDisk = defaultProbe, loaded = null, ttlMs = 2000, now = Date.now } = {}) => {
  const baseline = loaded ?? { version: LOADED_VERSION, fingerprint: readDisk().fingerprint };
  let cachedSnapshot = null;
  let checkedAt = -Infinity;
  const snapshot = () => {
    const isFresh = now() - checkedAt < ttlMs && cachedSnapshot !== null;
    if (isFresh) return cachedSnapshot;
    checkedAt = now();
    cachedSnapshot = computeSnapshot(baseline, readDisk());
    return cachedSnapshot;
  };
  const check = () => snapshot().notice;
  const invalidate = () => { checkedAt = -Infinity; };
  return { check, snapshot, invalidate };
};
