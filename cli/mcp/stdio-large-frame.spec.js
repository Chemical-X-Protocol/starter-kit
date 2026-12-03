import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { makeFixtureProject, KIT_ROOT } from './spec-harness.js';

const CLI = path.join(KIT_ROOT, 'cli', 'index.js');
const PKG = JSON.stringify({ name: 'large-frame-pkg', version: '1.0.0' });

test('stdio e2e: a >240KB response frame completes intact under pipe backpressure and keeps ping responsive (#7958)', async () => {
  const largeText = `${'x'.repeat(59)}\n`.repeat(4200);
  const dir = makeFixtureProject({ 'package.json': PKG, 'big.txt': largeText });
  const server = spawn(process.execPath, [CLI, 'mcp', dir], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  const frames = new Map();
  let buffered = '';
  server.stdout.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split('\n');
    buffered = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const frame = JSON.parse(line);
      const hasId = frame.id !== undefined;
      if (hasId) frames.set(frame.id, frame);
    }
  });
  const send = (msg) => server.stdin.write(`${JSON.stringify(msg)}\n`);
  const waitForId = async (id, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.has(id) && Date.now() < deadline) await wait(20);
    return frames.get(id);
  };

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initFrame = await waitForId(1);
    assert.ok(initFrame?.result?.serverInfo);

    server.stdout.pause();
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'chemx', arguments: { command: 'read big.txt --full', projectRoot: dir } } });
    await wait(80);
    server.stdout.resume();
    send({ jsonrpc: '2.0', id: 3, method: 'ping' });

    const [readFrame, pingFrame] = await Promise.all([waitForId(2), waitForId(3)]);
    assert.ok(readFrame, 'expected complete JSON-RPC response for 240KB read frame');
    assert.strictEqual(readFrame.result.isError, false);
    const bodyText = readFrame.result.content[0].text;
    assert.ok(bodyText.length > 240000, `expected >240KB body, got ${bodyText.length}`);
    assert.ok(pingFrame?.result, 'expected follow-up ping to reply after large frame');
  } finally {
    server.kill();
  }
});
