// Hot-reloading MCP worker manager: swaps in a fresh worker when cli/ sources change while draining old calls.
import fs from 'node:fs';
import { LOADED_VERSION, LOADED_FINGERPRINT } from './server-info.js';
import { defaultProbe, computeSnapshot } from './staleness.js';
import { formatFreshNotice, formatLoadWarning, formatMutatingRefusal, formatFreshFailure } from './stale-exec.js';
import { createFreshRunner } from './fresh-runner.js';
import { spawnHotWorker } from './hot-worker-client.js';
import { scheduleTimeout } from '../timers.js';

const identityKey = (id) => (id ? `${id.version}+${id.fingerprint}` : '');

const isSourceFile = (filename) => {
  if (!filename) return true;
  const text = String(filename);
  return text.endsWith('.js') && !text.endsWith('.spec.js');
};

export const createHotWorker = ({
  readDisk = defaultProbe,
  spawnWorker = spawnHotWorker,
  runFresh = createFreshRunner(),
  runLoaded = null,
  env = process.env,
  debounceMs = 150,
  checkTtlMs = 1500,
  watchDir = null,
  watch = null,
  now = Date.now
} = {}) => {
  const initialIdentity = { version: LOADED_VERSION, fingerprint: LOADED_FINGERPRINT };
  const draining = new Set();
  let current = null;
  let broken = null;
  let reloadInFlight = null;
  let cachedDisk = null;
  let diskCheckedAt = -Infinity;
  let cancelDebounce = null;
  let watcher = null;
  let isClosed = false;

  const identity = () => (current?.isAlive() ? { version: current.version, fingerprint: current.fingerprint } : initialIdentity);

  const readSnapshot = (force = false) => {
    const withinTtl = now() - diskCheckedAt < checkTtlMs;
    const canReuse = !force && withinTtl && cachedDisk !== null;
    if (canReuse) return cachedDisk;
    diskCheckedAt = now();
    cachedDisk = readDisk();
    return cachedDisk;
  };

  const swapIn = (nextWorker) => {
    const previous = current;
    current = nextWorker;
    broken = null;
    nextWorker.onExit(() => {
      const isCurrent = current === nextWorker;
      if (isCurrent) current = null;
    });
    if (!previous) return;
    draining.add(previous);
    previous.onExit(() => draining.delete(previous));
    previous.drain();
  };

  const reload = async (targetDisk) => {
    if (isClosed) return { ok: false, kind: 'closed', message: 'hot worker closed' };
    const targetKey = identityKey(targetDisk);
    const isAlreadyCurrent = Boolean(current?.isAlive()) && identityKey(current) === targetKey;
    if (isAlreadyCurrent) return { ok: true, worker: current };
    const isSameInFlight = Boolean(reloadInFlight) && reloadInFlight.key === targetKey;
    if (isSameInFlight) return reloadInFlight.promise;
    if (reloadInFlight) {
      await reloadInFlight.promise;
      return reload(targetDisk);
    }
    const promise = (async () => {
      const booted = await spawnWorker({ env });
      if (isClosed) {
        if (booted.ok) booted.worker.kill();
        return { ok: false, kind: 'closed', message: 'hot worker closed' };
      }
      if (booted.ok) {
        swapIn(booted.worker);
        return { ok: true, worker: booted.worker };
      }
      const isLoadError = booted.kind === 'load';
      if (isLoadError) broken = { version: targetDisk.version, fingerprint: targetDisk.fingerprint, message: booted.message };
      return booted;
    })();
    const entry = { key: targetKey, promise };
    reloadInFlight = entry;
    try {
      return await promise;
    } finally {
      const isOwnInFlight = reloadInFlight === entry;
      if (isOwnInFlight) reloadInFlight = null;
    }
  };

  const notifySourceChange = () => {
    diskCheckedAt = -Infinity;
    cancelDebounce?.();
    cancelDebounce = scheduleTimeout(async () => {
      cancelDebounce = null;
      const shouldSkip = isClosed || !current?.isAlive();
      if (shouldSkip) return;
      const disk = readSnapshot(true);
      const sameAsCurrent = identityKey(disk) === identityKey(current);
      const sameAsBroken = Boolean(broken) && identityKey(disk) === identityKey(broken);
      const isUnchangedOrBroken = sameAsCurrent || sameAsBroken;
      if (isUnchangedOrBroken) return;
      await reload(disk);
    }, debounceMs, { unref: true });
  };

  if (watchDir) {
    try {
      const watchFn = watch || fs.watch;
      watcher = watchFn(watchDir, { recursive: true }, (_event, filename) => {
        if (isSourceFile(filename)) notifySourceChange();
      });
      watcher?.unref?.();
    } catch (err) {
      process.stderr.write(`[mcp:hot-worker] watch disabled for ${watchDir}: ${err?.message || err}\n`);
    }
  }

  const runOnWorker = async (worker, callArgs, banner = null) => {
    const res = await worker.call(callArgs);
    const workerId = { version: res.version ?? worker.version, fingerprint: res.fingerprint ?? worker.fingerprint };
    const isOk = res.kind === 'ok';
    if (isOk) return { output: res.output, banner, identity: workerId };
    const message = res.kind === 'error' ? res.error : formatFreshFailure(res);
    const err = new Error(message);
    err.mcpBanner = banner;
    err.mcpIdentity = workerId;
    throw err;
  };

  const runBrokenFallback = async (message, disk, { toolName, toolArgs, root, isMutating }) => {
    if (isMutating) throw new Error(formatMutatingRefusal(message));
    const active = identity();
    const warning = formatLoadWarning(message, computeSnapshot(active, disk).label);
    if (current?.isAlive()) return runOnWorker(current, { toolName, toolArgs, root }, warning);
    const hasLoadedRunner = typeof runLoaded === 'function';
    if (!hasLoadedRunner) throw new Error(warning);
    try {
      const output = await runLoaded(toolName, toolArgs, root);
      return { output, banner: warning, identity: initialIdentity };
    } catch (err) {
      err.mcpBanner = warning;
      err.mcpIdentity = initialIdentity;
      throw err;
    }
  };

  const runOneShotFallback = async (disk, { toolName, toolArgs, root, isMutating }) => {
    const fresh = await runFresh({ toolName, toolArgs, root, env });
    const isLoadFailure = fresh.kind === 'load';
    if (isLoadFailure) {
      broken = { version: disk.version, fingerprint: disk.fingerprint, message: fresh.message };
      return runBrokenFallback(fresh.message, disk, { toolName, toolArgs, root, isMutating });
    }
    const banner = formatFreshNotice(computeSnapshot(identity(), disk));
    const freshId = { version: fresh.version ?? disk.version, fingerprint: fresh.fingerprint ?? disk.fingerprint };
    const isOk = fresh.kind === 'ok';
    if (isOk) return { output: fresh.output, banner, identity: freshId };
    const message = fresh.kind === 'error' ? fresh.error : formatFreshFailure(fresh);
    const err = new Error(message);
    err.mcpBanner = banner;
    err.mcpIdentity = freshId;
    throw err;
  };

  const runCall = async ({ toolName, toolArgs, root, isMutating }) => {
    const disk = readSnapshot();
    const isCurrentHealthy = Boolean(current?.isAlive()) && identityKey(current) === identityKey(disk);
    if (isCurrentHealthy) return runOnWorker(current, { toolName, toolArgs, root });
    cancelDebounce?.();
    cancelDebounce = null;
    const isSameBroken = Boolean(broken) && identityKey(broken) === identityKey(disk);
    if (isSameBroken) return runBrokenFallback(broken.message, disk, { toolName, toolArgs, root, isMutating });
    broken = null;
    const booted = await reload(disk);
    if (booted.ok) return runOnWorker(booted.worker, { toolName, toolArgs, root });
    const isLoadFailure = booted.kind === 'load';
    if (isLoadFailure) return runBrokenFallback(booted.message, disk, { toolName, toolArgs, root, isMutating });
    return runOneShotFallback(disk, { toolName, toolArgs, root, isMutating });
  };

  const prepare = (isMutating) => {
    const banners = [];
    let execIdentity = identity();
    const addBanner = (text) => {
      const canAdd = Boolean(text) && banners.length === 0;
      if (canAdd) banners.push(text);
    };
    const execute = async (toolName, toolArgs, root) => {
      try {
        const outcome = await runCall({ toolName, toolArgs, root, isMutating });
        if (outcome.identity) execIdentity = outcome.identity;
        addBanner(outcome.banner);
        return outcome.output;
      } catch (err) {
        if (err?.mcpBanner) addBanner(err.mcpBanner);
        if (err?.mcpIdentity) execIdentity = err.mcpIdentity;
        throw err;
      }
    };
    return { execute, banners, identity: () => execIdentity };
  };

  const close = () => {
    isClosed = true;
    cancelDebounce?.();
    cancelDebounce = null;
    try {
      watcher?.close?.();
    } catch (err) {
      process.stderr.write(`[mcp:hot-worker] watcher close failed: ${err?.message || err}\n`);
    }
    watcher = null;
    current?.kill();
    current = null;
    for (const worker of [...draining]) worker.kill();
    draining.clear();
  };

  return {
    prepare,
    identity,
    notifySourceChange,
    close,
    currentPid: () => current?.pid ?? null,
    drainingCount: () => draining.size
  };
};
