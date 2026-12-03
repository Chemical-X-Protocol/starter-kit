// Parent-side IPC client for one long-lived MCP worker process: handshake, calls, cancel and drain.
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timeoutMsFor } from './fresh-runner.js';
import { currentRequestSignal } from '../request-context.js';
import { scheduleTimeout } from '../timers.js';

export const WORKER_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hot-worker-entry.js');
const DEFAULT_BOOT_TIMEOUT_MS = 15000;
const SHUTDOWN_GRACE_MS = 2000;

const safeKill = (child) => {
  try {
    if (!child.killed) child.kill('SIGKILL');
  } catch (err) {
    const isGone = err?.code === 'ESRCH';
    if (!isGone) process.stderr.write(`[mcp:worker-client] kill failed: ${err?.message || err}\n`);
  }
};

const attachStreams = (child, quietStderr) => {
  const stderrLines = [];
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk) => {
    if (!quietStderr) process.stderr.write(chunk);
    const lines = String(chunk).split('\n').filter(Boolean);
    for (const line of lines) {
      stderrLines.push(line);
      const hasOverflow = stderrLines.length > 20;
      if (hasOverflow) stderrLines.shift();
    }
  });
  return () => stderrLines.slice(-3).join(' | ') || 'no stderr';
};

const createWorkerHandle = (child, readyMsg, stderrSummary) => {
  let isAlive = true;
  let isDraining = false;
  let isStopping = false;
  let cancelKillFallback = null;
  let seq = 0;
  const pending = new Map();
  const exitListeners = new Set();

  const safeSend = (msg) => {
    const canSend = isAlive && child.connected && typeof child.send === 'function';
    if (!canSend) return false;
    try {
      child.send(msg);
      return true;
    } catch (err) {
      const isClosed = err?.code === 'ERR_IPC_CHANNEL_CLOSED';
      if (!isClosed) process.stderr.write(`[mcp:worker-client] ipc send failed: ${err?.message || err}\n`);
      return false;
    }
  };

  const stopGracefully = () => {
    const shouldSkip = isStopping || !isAlive;
    if (shouldSkip) return;
    isStopping = true;
    safeSend({ type: 'shutdown' });
    cancelKillFallback = scheduleTimeout(() => safeKill(child), SHUTDOWN_GRACE_MS, { unref: true });
  };

  const maybeFinishDrain = () => {
    const shouldStop = isDraining && pending.size === 0;
    if (shouldStop) stopGracefully();
  };

  const settlePending = (reqId, result) => {
    const entry = pending.get(reqId);
    if (!entry) return;
    pending.delete(reqId);
    entry.cleanup();
    entry.resolve(result);
    maybeFinishDrain();
  };

  const settleAll = (makeResult) => {
    for (const reqId of [...pending.keys()]) settlePending(reqId, makeResult());
  };

  const markExited = (reason) => {
    if (!isAlive) return;
    isAlive = false;
    cancelKillFallback?.();
    cancelKillFallback = null;
    settleAll(() => ({ kind: 'crash', message: reason }));
    for (const fn of [...exitListeners]) fn();
    exitListeners.clear();
  };

  child.on('message', (msg) => {
    const isResult = msg?.type === 'result';
    const isError = msg?.type === 'error';
    if (isResult) settlePending(msg.reqId, { kind: 'ok', output: msg.output, version: readyMsg.version, fingerprint: readyMsg.fingerprint });
    else if (isError) settlePending(msg.reqId, { kind: 'error', error: msg.error, version: readyMsg.version, fingerprint: readyMsg.fingerprint });
  });
  child.once('exit', (code) => markExited(`hot worker exited ${code}: ${stderrSummary()}`));
  child.once('close', (code) => markExited(`hot worker closed ${code}: ${stderrSummary()}`));
  child.on('error', (err) => markExited(`hot worker error: ${err?.message || err}`));

  const call = ({ toolName, toolArgs, root }) => {
    const signal = currentRequestSignal();
    if (signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
    const canAccept = isAlive && !isDraining;
    if (!canAccept) return Promise.resolve({ kind: 'crash', message: 'hot worker is unavailable' });
    return new Promise((resolve) => {
      const reqId = ++seq;
      const onAbort = () => {
        safeSend({ type: 'cancel', reqId });
        settlePending(reqId, { kind: 'cancelled' });
      };
      const cancelTimer = scheduleTimeout(() => {
        safeSend({ type: 'cancel', reqId });
        settlePending(reqId, { kind: 'timeout' });
      }, timeoutMsFor(toolArgs));
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        cancelTimer();
        signal?.removeEventListener('abort', onAbort);
      };
      pending.set(reqId, { resolve, cleanup });
      const sent = safeSend({ type: 'call', reqId, toolName, toolArgs, root });
      if (!sent) settlePending(reqId, { kind: 'crash', message: 'IPC channel closed while sending call' });
    });
  };

  const drain = () => {
    isDraining = true;
    maybeFinishDrain();
  };

  const kill = () => {
    if (!isAlive) { safeKill(child); return; }
    isAlive = false;
    cancelKillFallback?.();
    cancelKillFallback = null;
    settleAll(() => ({ kind: 'cancelled' }));
    for (const fn of [...exitListeners]) fn();
    exitListeners.clear();
    safeKill(child);
  };

  const onExit = (fn) => {
    if (!isAlive) { fn(); return; }
    exitListeners.add(fn);
  };

  return {
    version: readyMsg.version,
    fingerprint: readyMsg.fingerprint,
    pid: child.pid,
    isAlive: () => isAlive,
    inflightCount: () => pending.size,
    onExit,
    call,
    drain,
    kill
  };
};

export const spawnHotWorker = ({
  spawn = nodeSpawn,
  entry = WORKER_ENTRY,
  env = process.env,
  bootTimeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
  quietStderr = false
} = {}) => new Promise((resolve) => {
  let child = null;
  try {
    child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  } catch (err) {
    resolve({ ok: false, kind: 'spawn', message: `cannot spawn hot worker: ${err?.message || err}` });
    return;
  }
  const stderrSummary = attachStreams(child, quietStderr);
  let isSettled = false;
  let cancelBootTimer = null;
  const finish = (outcome) => {
    if (isSettled) return;
    isSettled = true;
    cancelBootTimer?.();
    child.removeListener('message', onBootMessage);
    child.removeListener('error', onBootError);
    child.removeListener('exit', onBootExit);
    resolve(outcome);
  };
  const onBootMessage = (msg) => {
    const isReady = msg?.type === 'ready';
    const isLoadError = msg?.type === 'load_error';
    if (isReady) finish({ ok: true, worker: createWorkerHandle(child, msg, stderrSummary) });
    else if (isLoadError) {
      safeKill(child);
      finish({ ok: false, kind: 'load', message: msg.error || 'hot worker failed to load' });
    }
  };
  const onBootError = (err) => {
    safeKill(child);
    finish({ ok: false, kind: 'spawn', message: `cannot start hot worker: ${err?.message || err}` });
  };
  const onBootExit = (code) => finish({ ok: false, kind: 'spawn', message: `hot worker exited ${code} before ready: ${stderrSummary()}` });
  cancelBootTimer = scheduleTimeout(() => {
    safeKill(child);
    finish({ ok: false, kind: 'spawn', message: `hot worker timed out booting after ${bootTimeoutMs} ms` });
  }, bootTimeoutMs, { unref: true });
  child.on('message', onBootMessage);
  child.once('error', onBootError);
  child.once('exit', onBootExit);
});
