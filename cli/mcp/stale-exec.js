// Chooses where one MCP call runs. A current server runs it in-process. A stale server runs it in a
// fresh process that loads the code on disk; if that code does not load, mutating calls are refused
// and read-only calls run from the loaded (old) code under a warning.
import { LOADED_VERSION, LOADED_FINGERPRINT } from './server-info.js';

export const FRESH_NOTICE = 'chemx MCP server code is stale; this call ran in a fresh process with the code on disk (slower). Reload the MCP server (or /mcp in Claude Code) to restore speed.';

export const formatFreshNotice = (snap = null) => {
  const hasLabel = Boolean(snap?.label);
  if (!hasLabel) return FRESH_NOTICE;
  return `chemx MCP server code is stale (${snap.label}); this call ran in a fresh process with the code on disk (slower). Reload the MCP server (or /mcp in Claude Code) to restore speed.`;
};

export const formatLoadWarning = (message, label = 'stale') => `WARNING: stale chemx MCP server (${label}). The code on disk does not load (${message}), so this read-only call ran on the previous loaded code. Fix the load error to resume automatic hot reload.`;

export const formatMutatingRefusal = (message) => `Refusing a mutating call: the chemx MCP server code on disk does not load (${message}). The code did not finish loading, so the call did not start. Fix the load error to resume automatic hot reload.`;

const crashMessage = (message) => `The fresh process for this stale-server call died after the code loaded (${message}). The outcome is unknown and the call may have partly run: check the files it targeted before retrying.`;

const TIMEOUT_MESSAGE = 'the fresh process for this stale-server call timed out and was killed';
const CANCELLED_MESSAGE = 'the fresh process for this stale-server call was cancelled';

const FRESH_FAILURES = {
  cancelled: () => CANCELLED_MESSAGE,
  timeout: () => TIMEOUT_MESSAGE,
  crash: (fresh) => crashMessage(fresh.message)
};

export const formatFreshFailure = (fresh) => {
  const formatter = FRESH_FAILURES[fresh?.kind];
  return formatter ? formatter(fresh) : (fresh?.message || 'The fresh process failed unexpectedly.');
};

const readSnapshot = (staleness) => {
  const hasSnapshot = typeof staleness?.snapshot === 'function';
  if (hasSnapshot) return staleness.snapshot();
  const notice = staleness?.check?.() ?? null;
  return notice ? { isStale: true, label: null, notice, disk: null } : null;
};

// Returns { execute, banners, identity }. banners is filled while execute runs; read it after the call.
export const prepareExecution = ({ staleness, runFresh, runLoaded, isMutating, env }) => {
  const banners = [];
  const snap = readSnapshot(staleness);
  let execIdentity = { version: LOADED_VERSION, fingerprint: LOADED_FINGERPRINT };
  const identity = () => execIdentity;
  const isCurrent = !snap?.isStale;
  if (isCurrent) return { execute: runLoaded, banners, identity };
  let loadFailure = null;
  const addBanner = (text) => {
    const isFirst = banners.length === 0;
    if (isFirst) banners.push(text);
  };
  const onLoadFailure = (message, call) => {
    if (isMutating) throw new Error(formatMutatingRefusal(message));
    loadFailure = message;
    addBanner(formatLoadWarning(message, snap.label || 'stale'));
    return runLoaded(...call);
  };
  const onFresh = (fresh) => {
    const formatFailure = FRESH_FAILURES[fresh.kind];
    if (formatFailure) throw new Error(formatFailure(fresh));
    execIdentity = {
      version: fresh.version ?? snap.disk?.version ?? LOADED_VERSION,
      fingerprint: fresh.fingerprint ?? snap.disk?.fingerprint ?? LOADED_FINGERPRINT
    };
    addBanner(formatFreshNotice(snap));
    const isToolError = fresh.kind === 'error';
    if (isToolError) throw new Error(fresh.error);
    return fresh.output;
  };
  const execute = async (toolName, toolArgs, root) => {
    const hasFailedToLoad = loadFailure !== null;
    const fresh = hasFailedToLoad ? { kind: 'load', message: loadFailure } : await runFresh({ toolName, toolArgs, root, env });
    const isLoadFailure = fresh.kind === 'load';
    return isLoadFailure ? onLoadFailure(fresh.message, [toolName, toolArgs, root]) : onFresh(fresh);
  };
  return { execute, banners, identity };
};
