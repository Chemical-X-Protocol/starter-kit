import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createMcpHandler } from './server.js';
import { createHotWorker } from './hot-worker.js';
import { spawnHotWorker } from './hot-worker-client.js';
import { LOADED_VERSION, LOADED_FINGERPRINT } from './server-info.js';
import { auditCode } from '../audit/rules.js';
import { makeFixtureProject, KIT_ROOT } from './spec-harness.js';

const PKG = JSON.stringify({ name: 'hot-pkg', version: '4.5.6', scripts: { test: 'node --test' } });
let seq = 800;
const call = (handler, args) => handler.handleRequest({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'chemx', arguments: args } });
const itemsOf = (res) => res.result.content.map((c) => c.text);
const joined = (res) => itemsOf(res).join('');

const isPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const makeFakeWorker = ({ pid, version, fingerprint, onCall }) => {
  let alive = true;
  let draining = false;
  let inflight = 0;
  const exitListeners = new Set();
  const finishExit = () => {
    if (!alive) return;
    alive = false;
    for (const fn of [...exitListeners]) fn();
    exitListeners.clear();
  };
  const maybeStop = () => {
    const canStop = draining && inflight === 0;
    if (canStop) finishExit();
  };
  return {
    pid,
    version,
    fingerprint,
    isAlive: () => alive,
    inflightCount: () => inflight,
    onExit: (fn) => {
      if (!alive) { fn(); return; }
      exitListeners.add(fn);
    },
    call: async (req) => {
      inflight += 1;
      try {
        return await onCall(req, { version, fingerprint, pid });
      } finally {
        inflight -= 1;
        maybeStop();
      }
    },
    drain: () => {
      draining = true;
      maybeStop();
    },
    kill: () => finishExit()
  };
};

test('hot-worker: warm reuse reports worker identity in serverInfo and footer with zero banners', async () => {
  const project = makeFixtureProject({ 'package.json': PKG });
  let spawns = 0;
  const worker = makeFakeWorker({
    pid: 101,
    version: '2.1.0',
    fingerprint: 'aaaa1111bbbb',
    onCall: async ({ toolArgs }) => ({ kind: 'ok', output: `ran:${toolArgs.action}`, version: '2.1.0', fingerprint: 'aaaa1111bbbb' })
  });
  const handler = createMcpHandler({
    bootDir: KIT_ROOT,
    hotReload: {
      readDisk: () => ({ version: '2.1.0', fingerprint: 'aaaa1111bbbb' }),
      spawnWorker: async () => { spawns += 1; return { ok: true, worker }; },
      checkTtlMs: 0
    }
  });
  try {
    const first = await call(handler, { action: 'p', projectRoot: project });
    const second = await call(handler, { action: 'p', projectRoot: project });
    const init = await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.strictEqual(spawns, 1);
    assert.strictEqual(itemsOf(first)[0], 'ran:p');
    assert.match(joined(second), /\(projectRoot\) v2\.1\.0\+cli\.aaaa1111bbbb$/);
    assert.strictEqual(init.result.serverInfo.version, '2.1.0+cli.aaaa1111bbbb');
    assert.doesNotMatch(joined(first), /stale chemx MCP server/);
  } finally {
    handler.close();
  }
});

test('hot-worker: rapid source changes within debounceMs trigger one restart', async () => {
  let disk = { version: '2.1.0', fingerprint: 'fp0000000001' };
  let spawns = 0;
  let nextPid = 200;
  const hw = createHotWorker({
    readDisk: () => disk,
    spawnWorker: async () => {
      spawns += 1;
      const snapshot = { ...disk };
      const worker = makeFakeWorker({
        pid: ++nextPid,
        ...snapshot,
        onCall: async () => ({ kind: 'ok', output: `ok:${snapshot.fingerprint}`, ...snapshot })
      });
      return { ok: true, worker };
    },
    debounceMs: 40,
    checkTtlMs: 1500
  });
  try {
    const p = hw.prepare(false);
    await p.execute('chemx', { action: 'p' }, '/tmp');
    assert.strictEqual(spawns, 1);
    disk = { version: '2.1.0', fingerprint: 'fp0000000002' };
    hw.notifySourceChange();
    await wait(10);
    disk = { version: '2.1.0', fingerprint: 'fp0000000003' };
    hw.notifySourceChange();
    hw.notifySourceChange();
    await wait(90);
    assert.strictEqual(spawns, 2);
    const p2 = hw.prepare(false);
    const out = await p2.execute('chemx', { action: 'p' }, '/tmp');
    assert.strictEqual(out, 'ok:fp0000000003');
    assert.deepStrictEqual(p2.banners, []);
    assert.strictEqual(p2.identity().fingerprint, 'fp0000000003');
  } finally {
    hw.close();
  }
});

test('hot-worker: in-flight call finishes on old worker while new calls use swapped worker', async () => {
  const project = makeFixtureProject({ 'package.json': PKG });
  let disk = { version: '2.1.0', fingerprint: 'old000000001' };
  let releaseOldCall = null;
  let oldCallStarted = null;
  const startedPromise = new Promise((resolve) => { oldCallStarted = resolve; });
  const workers = [];
  const handler = createMcpHandler({
    bootDir: KIT_ROOT,
    hotReload: {
      readDisk: () => disk,
      spawnWorker: async () => {
        const snapshot = { ...disk };
        const idx = workers.length;
        const worker = makeFakeWorker({
          pid: 300 + idx,
          ...snapshot,
          onCall: async () => {
            const isFirstWorker = idx === 0;
            if (isFirstWorker) {
              oldCallStarted();
              await new Promise((resolve) => { releaseOldCall = resolve; });
            }
            return { kind: 'ok', output: `from:${snapshot.fingerprint}`, ...snapshot };
          }
        });
        workers.push(worker);
        return { ok: true, worker };
      },
      checkTtlMs: 0
    }
  });
  try {
    const slowPending = call(handler, { action: 'p', projectRoot: project });
    await startedPromise;
    assert.strictEqual(workers[0].isAlive(), true);
    disk = { version: '2.1.0', fingerprint: 'new000000002' };
    const fastRes = await call(handler, { action: 'p', projectRoot: project });
    assert.strictEqual(itemsOf(fastRes)[0], 'from:new000000002');
    assert.match(joined(fastRes), /v2\.1\.0\+cli\.new000000002$/);
    assert.strictEqual(workers[0].isAlive(), true, 'old worker stays alive while call 1 is in flight');
    releaseOldCall();
    const slowRes = await slowPending;
    assert.strictEqual(itemsOf(slowRes)[0], 'from:old000000001');
    assert.match(joined(slowRes), /v2\.1\.0\+cli\.old000000001$/);
    assert.strictEqual(workers[0].isAlive(), false, 'old worker stops once drained');
  } finally {
    handler.close();
  }
});

test('hot-worker: broken source keeps old worker for reads under WARNING, refuses writes, avoids broken respawn, and recovers when fixed', async () => {
  const project = makeFixtureProject({ 'package.json': PKG, 'a.txt': 'alpha\n' });
  let disk = { version: '2.1.0', fingerprint: 'good00000001' };
  let isBroken = false;
  let spawns = 0;
  const handler = createMcpHandler({
    bootDir: KIT_ROOT,
    hotReload: {
      readDisk: () => disk,
      spawnWorker: async () => {
        spawns += 1;
        if (isBroken) return { ok: false, kind: 'load', message: 'SyntaxError: broken cli' };
        const snapshot = { ...disk };
        const worker = makeFakeWorker({
          pid: 400 + spawns,
          ...snapshot,
          onCall: async () => ({ kind: 'ok', output: `served:${snapshot.fingerprint}`, ...snapshot })
        });
        return { ok: true, worker };
      },
      checkTtlMs: 0
    }
  });
  try {
    const warm = await call(handler, { action: 'p', projectRoot: project });
    assert.strictEqual(itemsOf(warm)[0], 'served:good00000001');
    assert.strictEqual(spawns, 1);

    isBroken = true;
    disk = { version: '2.1.0', fingerprint: 'bad000000002' };
    const readWhileBroken1 = await call(handler, { action: 'read', projectRoot: project, params: { path: 'a.txt' } });
    const readWhileBroken2 = await call(handler, { action: 'read', projectRoot: project, params: { path: 'a.txt' } });
    assert.strictEqual(spawns, 2, 'broken fingerprint does not respawn on repeated reads');
    assert.strictEqual(readWhileBroken1.result.isError, false);
    assert.match(itemsOf(readWhileBroken1)[0], /^WARNING: stale chemx MCP server/);
    assert.match(itemsOf(readWhileBroken1)[0], /SyntaxError: broken cli/);
    assert.match(joined(readWhileBroken1), /served:good00000001/);
    assert.match(joined(readWhileBroken1), /v2\.1\.0\+cli\.good00000001$/);
    assert.doesNotMatch(joined(readWhileBroken1), /chemx root:[^\n]*\nstale chemx MCP server/);
    assert.match(itemsOf(readWhileBroken2)[0], /^WARNING: stale chemx MCP server/);

    const refusedWrite = await call(handler, {
      action: 'patch',
      projectRoot: project,
      params: { path: 'a.txt', agentId: '@spec-a', blocks: [{ search: 'alpha', replace: 'beta' }] }
    });
    assert.strictEqual(refusedWrite.result.isError, true);
    assert.match(joined(refusedWrite), /Refusing a mutating call/);
    assert.strictEqual(fs.readFileSync(path.join(project, 'a.txt'), 'utf-8'), 'alpha\n');

    isBroken = false;
    disk = { version: '2.1.0', fingerprint: 'fixed0000003' };
    const recovered = await call(handler, { action: 'p', projectRoot: project });
    assert.strictEqual(spawns, 3);
    assert.strictEqual(itemsOf(recovered)[0], 'served:fixed0000003');
    assert.match(joined(recovered), /v2\.1\.0\+cli\.fixed0000003$/);
    assert.doesNotMatch(joined(recovered), /WARNING:|stale chemx MCP server/);
  } finally {
    handler.close();
  }
});

test('hot-worker: spawn failure falls back to one-shot runFresh with a single top notice and no duplicate footer', async () => {
  const project = makeFixtureProject({ 'package.json': PKG });
  const handler = createMcpHandler({
    bootDir: KIT_ROOT,
    runFresh: async () => ({ kind: 'ok', output: 'ONESHOT-OK', version: '2.1.0', fingerprint: 'fresh1111222' }),
    hotReload: {
      readDisk: () => ({ version: '2.1.0', fingerprint: 'fresh1111222' }),
      spawnWorker: async () => ({ ok: false, kind: 'spawn', message: 'cannot spawn worker' }),
      checkTtlMs: 0
    }
  });
  try {
    const res = await call(handler, { action: 'p', projectRoot: project });
    const items = itemsOf(res);
    assert.strictEqual(res.result.isError, false);
    assert.match(items[0], /^chemx MCP server code is stale/);
    assert.strictEqual(items[1], 'ONESHOT-OK');
    assert.match(joined(res), /v2\.1\.0\+cli\.fresh1111222$/);
    assert.doesNotMatch(joined(res), /chemx root:[^\n]*\nstale chemx MCP server/);
  } finally {
    handler.close();
  }
});

test('hot-worker integration: real spawned workers swap on disk change, finish in-flight calls, and terminate on close', async () => {
  const project = makeFixtureProject({ 'package.json': PKG, 'a.txt': 'real-body\n' });
  let disk = { version: LOADED_VERSION, fingerprint: LOADED_FINGERPRINT };
  const spawned = [];
  const handler = createMcpHandler({
    bootDir: KIT_ROOT,
    env: { ...process.env, CHEMX_MCP_ALLOW_SHELL: '1' },
    hotReload: {
      readDisk: () => disk,
      spawnWorker: async (opts) => {
        const res = await spawnHotWorker({ ...opts, quietStderr: true });
        if (res.ok) spawned.push(res.worker);
        return res;
      },
      checkTtlMs: 0
    }
  });
  try {
    const first = await call(handler, { action: 'read', projectRoot: project, params: { path: 'a.txt' } });
    assert.strictEqual(first.result.isError, false);
    assert.match(joined(first), /real-body/);
    assert.strictEqual(spawned.length, 1);
    const pid1 = spawned[0].pid;

    const slowInFlight = call(handler, {
      action: 'build',
      projectRoot: project,
      params: { command: 'node -e "setTimeout(() => console.log(\'done-slow\'), 200)"' }
    });
    await wait(40);
    disk = { version: LOADED_VERSION, fingerprint: 'simulated0001' };
    const afterSwap = await call(handler, { action: 'read', projectRoot: project, params: { path: 'a.txt' } });
    assert.strictEqual(afterSwap.result.isError, false);
    assert.strictEqual(spawned.length, 2);
    const pid2 = spawned[1].pid;
    assert.notStrictEqual(pid2, pid1);

    const slowRes = await slowInFlight;
    assert.strictEqual(slowRes.result.isError, false);
    assert.match(joined(slowRes), /done-slow/);

    const deadline = Date.now() + 3000;
    while (isPidAlive(pid1) && Date.now() < deadline) await wait(25);
    assert.strictEqual(isPidAlive(pid1), false, 'drained first worker exited');
    handler.close();
    const closeDeadline = Date.now() + 2000;
    while (isPidAlive(pid2) && Date.now() < closeDeadline) await wait(25);
    assert.strictEqual(isPidAlive(pid2), false, 'second worker exited on close');
  } finally {
    handler.close();
  }
});

test('hot-worker modules comply with TIMER_DISCIPLINE', () => {
  const files = ['cli/mcp/hot-worker.js', 'cli/mcp/hot-worker-client.js', 'cli/mcp/hot-worker-entry.js'];
  for (const rel of files) {
    const abs = path.join(KIT_ROOT, rel);
    const violations = auditCode(fs.readFileSync(abs, 'utf-8'), rel, rel);
    const timers = violations.filter((v) => v.rule === 'TIMER_DISCIPLINE');
    assert.deepStrictEqual(timers.map((v) => `${v.line}: ${v.hazard}`), []);
  }
});
