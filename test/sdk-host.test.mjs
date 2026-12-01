// Real SDK host behaviors: before_agent_start for custom runs, handled input, and
// steering into a notification run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { info } from './support/component.mjs';
import { make, send, until, sleep, hold } from './support/sdk.mjs';

const status = x => info(x).states;
async function later(ms, fn) { const now = Date.now; Date.now = () => now() + ms; try { return await fn(); } finally { Date.now = now; } }

test('real SDK: a slow before_agent_start hook on the peer run does not pause peers', { timeout: 30000 }, async () => {
  let hooks = 0;
  const extra = pi => pi.on('before_agent_start', async event => { if (event.messageType === 'custom') { hooks++; await sleep(5600); } });
  const a = await make('slow-hook-A'), b = await make('slow-hook-B', { rpc: true, extra });
  try {
    await send(a, b, 'SLOW_HOOK_PEER_1');
    await until(() => b.calls.length === 1 && b.settled, 'slow peer run settled', 12000);
    assert.equal(hooks, 1, 'the slow hook ran for the peer run');
    assert.equal(info(b).stopped, false, 'a run still preparing is not a failed submission');
    assert.match(JSON.stringify(b.calls[0].messages), /SLOW_HOOK_PEER_1/);
    await send(a, b, 'SLOW_HOOK_PEER_2');
    await until(() => b.calls.length === 2 && b.settled, 'second peer run settled', 12000);
    assert.equal(info(b).stopped, false);
    assert.deepEqual(status(b).map(row => row.state), ['submitted', 'submitted']);
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  } finally { await b.close(); await a.close(); }
});

test('real SDK: a handled input stops holding peers busy after the grace period', { timeout: 20000 }, async () => {
  const extra = pi => pi.on('input', e => e.text === 'HANDLED_BY_EXTENSION' ? { action: 'handled' } : undefined);
  const a = await make('handled-A'), b = await make('handled-B', { rpc: true, extra });
  try {
    await b.session.prompt('HANDLED_BY_EXTENSION', { source: 'interactive' });
    assert.equal(b.calls.length, 0, 'handled input starts no run');
    await assert.rejects(send(a, b, 'right after the handled input'), e => e.code === 'busy', 'a run may still start right away');
    await later(61_000, () => send(a, b, 'HANDLED_LATER'));
    await until(() => b.calls.length === 1 && b.settled, 'peer run settled');
    assert.match(JSON.stringify(b.calls[0].messages), /HANDLED_LATER/);
    assert.equal(info(b).stopped, false);
    await b.session.prompt('USER_AFTER', { source: 'interactive' });
    assert.equal(b.calls.length, 2); assert.equal(info(b).stopped, false);
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  } finally { await b.close(); await a.close(); }
});

test('real SDK: a user steering a notification run does not pause peers', { timeout: 20000 }, async () => {
  let fixture;
  const a = await make('steer-A'), b = await make('steer-B', { rpc: true, extra: pi => { fixture = pi; } });
  const gate = hold(); b.setGate(gate);
  try {
    fixture.sendMessage({ customType: 'fixture-notify', content: 'background job finished', display: true }, { triggerTurn: true });
    await until(() => b.calls.length === 1, 'notification run started');
    await b.session.prompt('USER_STEER', { source: 'interactive', streamingBehavior: 'steer' });
    gate.release();
    await until(() => b.calls.length === 2 && b.settled, 'steered run settled');
    assert.match(JSON.stringify(b.calls[1].messages), /USER_STEER/);
    assert.equal(info(b).stopped, false, 'steering is not a cancellation');
    await send(a, b, 'AFTER_STEER');
    await until(() => b.calls.length === 3 && b.settled, 'peer run settled');
    assert.match(JSON.stringify(b.calls[2].messages), /AFTER_STEER/);
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  } finally { gate.release(); await b.close(); await a.close(); }
});
