import { openTeamContext } from '../team/coordination-db.js';
import { toColumnar } from '../columnar.js';
import {
  requestFileLock,
  releaseFileLock,
  getFileLockStatus
} from '../team/team-db.js';
import { handleError } from '../errors/index.js';
import { isPathTraversal } from '../path-scope.js';
import { resolveAgentId } from '../team/agent-identity.js';

const resolveTargetPaths = (args) => {
  const hasFilePaths = Array.isArray(args.filePaths);
  if (hasFilePaths) return { paths: [...new Set(args.filePaths)], isMulti: true };
  const hasFiles = Array.isArray(args.files);
  if (hasFiles) return { paths: [...new Set(args.files)], isMulti: true };
  const hasFilePathArray = Array.isArray(args.filePath);
  if (hasFilePathArray) return { paths: [...new Set(args.filePath)], isMulti: true };
  return { paths: args.filePath ? [args.filePath] : [], isMulti: false };
};

const classifyAcquire = (res) => {
  const isGranted = res.granted === true;
  if (isGranted) return 'granted';
  const isQueued = res.queued === true;
  if (isQueued) return 'queued';
  return 'refused';
};

const classifyRelease = (res) => {
  const isDequeued = Boolean(res.dequeued);
  if (isDequeued) return 'dequeued';
  const isReleased = Boolean(res.success);
  if (isReleased) return 'released';
  return 'failed';
};

const acquireMultiple = (db, paths, agentId, lockOptions) => {
  const results = paths.map((file) => requestFileLock(db, file, agentId, lockOptions));
  const summary = { granted: 0, queued: 0, refused: 0 };
  for (const res of results) summary[classifyAcquire(res)] += 1;
  return { results: paths.map((file, i) => ({ file, ...results[i] })), summary };
};

const releaseMultiple = (db, paths, agentId, cwd) => {
  const results = paths.map((file) => releaseFileLock(db, file, agentId, { cwd }));
  const summary = { released: 0, dequeued: 0, failed: 0 };
  for (const res of results) summary[classifyRelease(res)] += 1;
  return { results: paths.map((file, i) => ({ file, ...results[i] })), summary };
};

export const handleChemxTeamLock = async (args = {}, cwd = process.cwd()) => {
  const { db, refused } = openTeamContext(cwd);
  if (!db) return { error: refused || 'sqlite_unavailable' };
  const action = args.action || 'status';
  const { paths, isMulti } = resolveTargetPaths(args);

  const hasTraversalPath = paths.some((p) => Boolean(p) && isPathTraversal(p, cwd));
  if (hasTraversalPath) return { error: 'path_traversal' };

  const isEmptyMulti = isMulti && paths.length === 0;
  if (isEmptyMulti) return { error: 'filePath required' };

  // The MCP server outlives a single call, so its pid makes dead-holder cleanup meaningful.
  const agentId = resolveAgentId(args.agentId || args.as);
  const lockOptions = {
    purpose: args.purpose,
    ttlMs: args.ttlMs,
    pid: process.pid,
    requireExisting: args.new !== true,
    cwd
  };
  const isAcquire = action === 'acquire';
  if (isAcquire) {
    if (isMulti) return acquireMultiple(db, paths, agentId, lockOptions);
    return requestFileLock(db, paths[0] ?? args.filePath, agentId, lockOptions);
  }
  const isRelease = action === 'release';
  if (isRelease) {
    if (isMulti) return releaseMultiple(db, paths, agentId, cwd);
    return releaseFileLock(db, paths[0] ?? args.filePath, agentId, { cwd });
  }
  const isStatus = action === 'status';
  if (isStatus) {
    if (isMulti) return { error: 'one_path_only', message: 'team_lock status accepts a single filePath' };
    const status = getFileLockStatus(db, paths[0] ?? args.filePath, { cwd });
    if (!status) return null;
    return {
      lease: status.lease,
      expiredLease: status.expiredLease,
      waiters: toColumnar(status.waiters, ['id', 'agent_id', 'priority', 'status', 'requested_at'])
    };
  }
  return { error: `Unknown lock action: ${action}` };
};

export const handleChemxReportIssue = async (args = {}, cwd = process.cwd()) => {
  const errorObj = new Error(args.error || 'Unknown error');
  const hasStack = Boolean(args.stack);
  if (hasStack) errorObj.stack = args.stack;

  const result = await handleError(errorObj, {
    cwd,
    command: args.command,
    repo: args.repo,
    autoPost: Boolean(args.autoPost),
    labels: args.labels,
    silent: true,
    preview: false, // stdio protocol: the agent gets the exact issue in the result instead
    context: args.context,
    skipFileWrite: true
  });

  return {
    success: true,
    issue: {
      title: result.issue.title,
      body: result.issue.body,
      webUrl: result.issue.webUrl,
      targetRepo: result.issue.targetRepo,
      labels: result.issue.labels
    },
    published: result.publishResult.success,
    publishedUrl: result.publishResult.url,
    issueNumber: result.publishResult.issueNumber,
    savedPath: result.savedPath || null
  };
};
