// tools/call orchestration: scope every call (and every batch item), run it, and wrap the result.
import { executeMcpTool } from './tools.js';
import { resolveCallScope, extractCallTarget, bindToRoot, isMutatingCall } from './call-scope.js';
import { prepareExecution } from './stale-exec.js';
import { createFreshRunner } from './fresh-runner.js';
import { isBatchCall, expandBatchItems, runBatchItems, batchEnvelope } from './batch.js';
import { toEnvelope, errorEnvelope, scopeLine, textItem } from './envelope.js';

const BOOT_HINT = 'chemx: no root was declared, so the server start directory was used. Pass projectRoot to target another project.';
const MASTER_TOOL_NAMES = new Set(['chemx', 'chemx_master']);

const describeError = (err) => (err instanceof Error ? err.message : String(err));

export const createToolCaller = ({ scopeInputs, staleness = null, hotWorker = null, runFresh = createFreshRunner() }) => {
  let hasShownBootHint = false;

  // Fallback calls outside the live worker attach a single notice banner at the top of the result.
  const prepare = async (isMutating) => (
    hotWorker
      ? hotWorker.prepare(isMutating)
      : prepareExecution({ staleness, runFresh, runLoaded: executeMcpTool, isMutating, env: (await scopeInputs()).env })
  );
  const isMutatingArgs = (toolName, args) => isMutatingCall(extractCallTarget(toolName, args));
  const bannerItems = (banners) => banners.map((text) => textItem(`${text}\n`));

  const decorate = (envelope, scope, banners = [], identity = null) => {
    const isBoot = scope?.rootSource === 'boot';
    const shouldHint = isBoot && (envelope.isError || !hasShownBootHint);
    if (shouldHint) hasShownBootHint = true;
    const trailer = [
      scopeLine(scope, identity),
      shouldHint ? textItem(`\n${BOOT_HINT}`) : null
    ].filter(Boolean);
    return { ...envelope, content: [...bannerItems(banners), ...envelope.content, ...trailer] };
  };

  const scopeFor = async (toolName, toolArgs) => resolveCallScope({ target: extractCallTarget(toolName, toolArgs), ...(await scopeInputs()) });

  const callBatch = async (toolName, toolArgs) => {
    const items = expandBatchItems(toolArgs);
    const scoped = [];
    for (const item of items) {
      const scope = item.invalid ? { ok: false, error: item.invalid } : await scopeFor('chemx', item.args);
      scoped.push({ ...item, scope });
    }
    const refusals = scoped.filter((item) => !item.scope.ok).map((item) => `item ${item.index + 1} (${item.label}): ${item.scope.error}`);
    const isRefused = refusals.length > 0;
    // An item refused before scoping (nested batch, non-object) still reports the batch-level root.
    const batchScope = async () => scoped.find((item) => item.scope.root)?.scope ?? await scopeFor('chemx', { projectRoot: toolArgs.projectRoot });
    const fallbackIdentity = hotWorker?.identity() ?? null;
    if (isRefused) return decorate(errorEnvelope(`Refusing batch; no item ran.\n${refusals.join('\n')}`), await batchScope(), [], fallbackIdentity);
    const isEmpty = scoped.length === 0;
    if (isEmpty) return decorate(errorEnvelope('Empty batch: nothing ran.'), await batchScope(), [], fallbackIdentity);
    const isMutating = scoped.some((item) => isMutatingArgs('chemx', item.args));
    const { execute, banners, identity } = await prepare(isMutating);
    const outcome = await runBatchItems(scoped, (item) => execute(toolName, bindToRoot('chemx', item.args, item.scope.root), item.scope.root));
    return decorate(batchEnvelope(outcome), scoped[0].scope, banners, identity());
  };

  return async (toolName, toolArgs) => {
    const isBatch = MASTER_TOOL_NAMES.has(toolName) && isBatchCall(toolArgs);
    if (isBatch) return callBatch(toolName, toolArgs);
    const scope = await scopeFor(toolName, toolArgs);
    const isScopeRefused = !Boolean(scope.ok);
    if (isScopeRefused) return decorate(errorEnvelope(`Error executing tool "${toolName}": ${scope.error}`), scope, [], hotWorker?.identity() ?? null);
    const { execute, banners, identity } = await prepare(isMutatingArgs(toolName, toolArgs));
    try {
      const output = await execute(toolName, bindToRoot(toolName, toolArgs, scope.root), scope.root);
      return decorate(toEnvelope(output), scope, banners, identity());
    } catch (err) {
      return decorate(errorEnvelope(`Error executing tool "${toolName}": ${describeError(err)}`), scope, banners, identity());
    }
  };
};
