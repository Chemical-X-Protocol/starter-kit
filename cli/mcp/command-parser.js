// Parses CLI-style MCP command strings (q, team lock) using the same argv helpers as the CLI.
// Imports only leaf CLI parsers (no heavy AST/audit/reader/team modules) to keep MCP startup lazy.
import { parseSearchArgs, hasAnyFlag } from '../search-args.js';
import { readLiteralArgs } from '../search-literal-argv.js';

const LOCK_ACTIONS = new Set(['acquire', 'release', 'unlock', 'status']);

const Q_FLAG_MAP = [
  [['-i', '--inspect'], 'inspect'],
  [['--reindex'], 'reindex'],
  [['--blast-radius', '--blast', '--impact'], 'blastRadius'],
  [['--trace'], 'trace'],
  [['--backtrace'], 'backtrace'],
  [['--semantic'], 'semantic'],
  [['--hybrid'], 'hybrid'],
  [['--columnar'], 'columnar'],
  [['--json', '-j'], 'json']
];

export const tokenizeCommand = (command = '') => {
  const input = String(command).trim();
  const isEmpty = input.length === 0;
  if (isEmpty) return [];
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  let isEscaped = false;
  for (const ch of input) {
    if (isEscaped) {
      const shouldUnescape = quote === '"' && (ch === '"' || ch === '\\');
      current += shouldUnescape ? ch : `\\${ch}`;
      isEscaped = false;
      hasToken = true;
      continue;
    }
    const isBackslash = ch === '\\' && quote !== "'";
    if (isBackslash) {
      isEscaped = true;
      continue;
    }
    const isClosingQuote = quote !== null && ch === quote;
    if (isClosingQuote) {
      quote = null;
      continue;
    }
    const isOpeningQuote = quote === null && (ch === '"' || ch === "'");
    if (isOpeningQuote) {
      quote = ch;
      hasToken = true;
      continue;
    }
    const isBoundary = quote === null && /\s/.test(ch);
    if (isBoundary) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (isEscaped) current += '\\';
  if (hasToken) tokens.push(current);
  return tokens;
};

const LITERAL_BOOL_OPTIONS = [
  ['isBare', 'bare'],
  ['isCaseInsensitive', 'ignoreCase'],
  ['isFilesOnly', 'filesOnly'],
  ['isLineOnly', 'lines'],
  ['isOnlyMatching', 'onlyMatching'],
  ['isUnique', 'unique'],
  ['isRegex', 'regex'],
  ['isHidden', 'hidden']
];

const CONTEXT_FIELDS = ['context', 'beforeContext', 'afterContext'];

const buildLiteralQueryParams = (parsed) => {
  const { pattern, options } = readLiteralArgs(parsed);
  const result = { literal: true };
  const hasPattern = pattern !== undefined && pattern !== null;
  if (hasPattern) result.query = pattern;
  for (const [optKey, mcpKey] of LITERAL_BOOL_OPTIONS) {
    const isEnabled = Boolean(options[optKey]);
    if (isEnabled) result[mcpKey] = true;
  }
  const hasExplicitLimit = parsed.values.limit !== undefined || options.isBare;
  const isValidLimit = hasExplicitLimit && Number.isFinite(options.limit);
  if (isValidLimit) result.limit = options.limit;
  for (const field of CONTEXT_FIELDS) {
    const hasField = options[field] > 0;
    if (hasField) result[field] = options[field];
  }
  const isArrayDir = Array.isArray(options.dir);
  if (isArrayDir) result.paths = options.dir;
  const isStringDir = typeof options.dir === 'string' && options.dir.length > 0;
  if (isStringDir) result.path = options.dir;
  return result;
};

const parseOptionalInt = (raw) => {
  const hasValue = raw !== undefined;
  if (!hasValue) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const buildSymbolQueryParams = (parsed) => {
  const result = {};
  const query = parsed.positionals.join(' ');
  const hasQuery = query.length > 0;
  if (hasQuery) result.query = query;
  if (parsed.values.dir) result.dir = parsed.values.dir;
  if (parsed.values.tier) result.tier = parsed.values.tier;
  const limit = parseOptionalInt(parsed.values.limit);
  const hasLimit = limit !== null;
  if (hasLimit) result.limit = limit;
  const maxDepth = parseOptionalInt(parsed.values.maxDepth);
  const hasMaxDepth = maxDepth !== null;
  if (hasMaxDepth) result.maxDepth = maxDepth;
  for (const [flags, key] of Q_FLAG_MAP) {
    const isSet = hasAnyFlag(parsed, flags);
    if (isSet) result[key] = true;
  }
  return result;
};

export const parseQCommand = (tokens, params = {}) => {
  const parsed = parseSearchArgs(tokens);
  const isLiteral = hasAnyFlag(parsed, ['-g', '--literal']);
  const mapped = isLiteral ? buildLiteralQueryParams(parsed) : buildSymbolQueryParams(parsed);
  return { ...mapped, ...params };
};

const parseLockFlag = (tokens, index) => {
  const token = tokens[index];
  const isNew = token === '--new';
  if (isNew) return { nextIndex: index, patch: { new: true } };
  const hasAsEquals = token.startsWith('--as=') || token.startsWith('--agent=');
  if (hasAsEquals) {
    const agent = token.slice(token.indexOf('=') + 1);
    return { nextIndex: index, patch: { agentId: agent, as: agent } };
  }
  const isAsSpaced = (token === '--as' || token === '--agent') && index + 1 < tokens.length;
  if (isAsSpaced) {
    const agent = tokens[index + 1];
    return { nextIndex: index + 1, patch: { agentId: agent, as: agent } };
  }
  const hasPurposeEquals = token.startsWith('--purpose=');
  if (hasPurposeEquals) return { nextIndex: index, patch: { purpose: token.slice('--purpose='.length) } };
  const isPurposeSpaced = token === '--purpose' && index + 1 < tokens.length;
  if (isPurposeSpaced) return { nextIndex: index + 1, patch: { purpose: tokens[index + 1] } };
  const isSkippedValueFlag = (token === '--priority' || token === '--pid') && index + 1 < tokens.length;
  return { nextIndex: isSkippedValueFlag ? index + 1 : index, patch: {} };
};

export const parseTeamLockCommand = (tokens, params = {}) => {
  const flags = {};
  const positionals = [];
  let isOptionsEnded = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isOptionsEnded) {
      positionals.push(token);
      continue;
    }
    const isTerminator = token === '--';
    if (isTerminator) {
      isOptionsEnded = true;
      continue;
    }
    const isFlag = token.startsWith('-') && token.length > 1;
    if (isFlag) {
      const { nextIndex, patch } = parseLockFlag(tokens, i);
      Object.assign(flags, patch);
      i = nextIndex;
      continue;
    }
    positionals.push(token);
  }
  const first = positionals[0];
  const hasExplicitAction = Boolean(first && LOCK_ACTIONS.has(first));
  const rawAction = hasExplicitAction ? first : 'acquire';
  const action = rawAction === 'unlock' ? 'release' : rawAction;
  const files = hasExplicitAction ? positionals.slice(1) : positionals;
  const pathPatch = buildLockPathPatch(files);
  return { ...flags, action, ...pathPatch, ...params };
};

const buildLockPathPatch = (files) => {
  const isSingle = files.length === 1;
  if (isSingle) return { filePath: files[0] };
  const isMultiple = files.length > 1;
  if (isMultiple) return { filePaths: files };
  return {};
};
