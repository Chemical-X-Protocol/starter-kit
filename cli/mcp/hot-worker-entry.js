// Long-lived MCP worker process: holds loaded tools/SQLite warm and runs tool calls over IPC.
process.stdout.write = (chunk, encoding, callback) => process.stderr.write(chunk, encoding, callback);

const describe = (err) => (err instanceof Error ? err.message : String(err));

const send = (msg) => {
  const canSend = process.connected && typeof process.send === 'function';
  if (!canSend) return;
  try {
    process.send(msg);
  } catch (err) {
    const isClosed = err?.code === 'ERR_IPC_CHANNEL_CLOSED';
    if (!isClosed) process.stderr.write(`[mcp:worker] ipc send failed: ${describe(err)}\n`);
  }
};

const exitNow = () => {
  process.disconnect?.();
  process.exit(0);
};

process.on('disconnect', () => process.exit(0));
process.on('SIGINT', exitNow);
process.on('SIGTERM', exitNow);

let executeMcpTool = null;
let runWithRequestContext = null;

try {
  ({ executeMcpTool } = await import('./tools.js'));
  ({ runWithRequestContext } = await import('../request-context.js'));
  const { LOADED_VERSION, LOADED_FINGERPRINT } = await import('./server-info.js');
  send({ type: 'ready', version: LOADED_VERSION, fingerprint: LOADED_FINGERPRINT });
} catch (err) {
  send({ type: 'load_error', error: describe(err) });
  exitNow();
}

const inflight = new Map();

const runCall = async (msg) => {
  const controller = new AbortController();
  inflight.set(msg.reqId, controller);
  try {
    const output = await runWithRequestContext(
      { signal: controller.signal },
      () => executeMcpTool(msg.toolName, msg.toolArgs, msg.root)
    );
    const isCancelled = controller.signal.aborted;
    if (!isCancelled) send({ type: 'result', reqId: msg.reqId, output: output ?? null });
  } catch (err) {
    const isCancelled = controller.signal.aborted;
    if (!isCancelled) send({ type: 'error', reqId: msg.reqId, error: describe(err) });
  } finally {
    inflight.delete(msg.reqId);
  }
};

const cancelCall = (reqId) => {
  const controller = inflight.get(reqId);
  if (!controller) return;
  controller.abort();
  inflight.delete(reqId);
};

process.on('message', (msg) => {
  const isCall = msg?.type === 'call';
  if (isCall) void runCall(msg);
  else if (msg?.type === 'cancel') cancelCall(msg.reqId);
  else if (msg?.type === 'shutdown') exitNow();
});
