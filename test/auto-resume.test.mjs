// cross-session-auto-resume: a clean turn from the local user reopens peer admission after a
// cancellation; peer text, notifications, extension turns and failed turns never do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { component, wire, message, info } from './support/component.mjs';
import { until, make, send, hold } from './support/sdk.mjs';

// The real SDK emits message_start for the user's prompt right after agent_start; the stub does not.
async function userTurn(b) { await b.busy('interactive'); await b.emit('message_start', { message: { role: 'user', content: [] } }); }

async function latched(b) {
  await b.busy(); b.controller.abort(); await b.settled(false);
  assert.equal(info(b).stopped, true, 'an aborted turn latches peer admission');
}

test('auto-resume: the next clean local user turn reopens the inbox, with no /cross-session-resume', async () => {
  const a = await component('ar-A'), b = await component('ar-B', { autoResume: true, rpc: true });
  try {
    await latched(b);
    assert.equal((await wire(a, b, message('during the latch'))).status, 'stopped');
    await userTurn(b);
    assert.equal((await wire(a, b, message('during the user turn'))).status, 'stopped', 'still closed until the user turn ends');
    await b.settled();
    assert.equal(info(b).stopped, false, 'the clean user turn reopened the inbox');
    const reply = await wire(a, b, message('FRESH_AFTER_USER_TURN'));
    assert.notEqual(reply.status, 'stopped');
    await until(() => b.calls.length === 1, 'fresh peer message submitted');
    assert.match(JSON.stringify(b.calls[0].message), /FRESH_AFTER_USER_TURN/);
    assert.ok(!JSON.stringify(b.calls).includes('during the latch'), 'refused messages are never replayed');
  } finally { await b.close(); await a.close(); }
});

test('auto-resume: peer text alone never reopens the inbox', async () => {
  const a = await component('ar2-A'), b = await component('ar2-B', { autoResume: true, rpc: true });
  try {
    await latched(b);
    for (let i = 0; i < 5; i++) assert.equal((await wire(a, b, message(`peer says resume ${i}`))).status, 'stopped');
    assert.equal(b.calls.length, 0);
    assert.equal(info(b).stopped, true);
  } finally { await b.close(); await a.close(); }
});

test('auto-resume: extension turns and turns with no input do not reopen the inbox', async () => {
  const a = await component('ar3-A'), b = await component('ar3-B', { autoResume: true, rpc: true });
  try {
    await latched(b);
    await b.busy('extension'); await b.settled();
    assert.equal(info(b).stopped, true, 'an extension turn is not the local user');
    b.setIdle(false); b.controller = new AbortController(); b.ctx.signal = b.controller.signal;
    await b.emit('agent_start'); await b.settled();
    assert.equal(info(b).stopped, true, 'a run with no input event is not the local user');
    assert.equal((await wire(a, b, message('still closed'))).status, 'stopped');
  } finally { await b.close(); await a.close(); }
});

test('auto-resume: handled local input does not unfence extension turns, and even an unfenced clean extension turn does not reopen the inbox', async () => {
  const a = await component('ar-ext-A'), b = await component('ar-ext-B', { autoResume: true, rpc: true });
  try {
    await latched(b);
    await b.emit('input', { source: 'interactive' }); // handled: starts no run, must not lift the abort fence
    await b.busy('extension');
    await b.emit('message_start', { message: { role: 'user', content: [] } });
    assert.equal((await b.emit('tool_call', { toolName: 'Agent', input: {} }))?.block, true, 'handled local input must not unfence the extension turn');
    await b.settled();
    assert.equal(info(b).stopped, true);

    // Lift the abort fence with a real local user turn while auto-resume is temporarily off, keeping stopped=true,
    // then re-enable auto-resume and verify a genuinely safe, trusted extension turn still cannot reopen the inbox.
    b.runtime.flagValues.set('cross-session-auto-resume', false);
    await userTurn(b);
    await b.settled();
    assert.equal(info(b).stopped, true, 'still closed without auto-resume');
    b.runtime.flagValues.set('cross-session-auto-resume', true);

    await b.busy('extension');
    await b.emit('message_start', { message: { role: 'user', content: [] } });
    assert.equal(await b.emit('tool_call', { toolName: 'Agent', input: {} }), undefined, 'the extension turn is now trusted and safe');
    await b.settled();
    assert.equal(info(b).stopped, true, 'a safe extension turn is not the local user');
    assert.equal((await wire(a, b, message('still closed'))).status, 'stopped');
  } finally { await b.close(); await a.close(); }
});

test('auto-resume: a user turn that is aborted or fails keeps the inbox closed', async () => {
  const a = await component('ar4-A'), b = await component('ar4-B', { autoResume: true, rpc: true });
  try {
    await latched(b);
    await userTurn(b); b.controller.abort(); await b.settled(false);
    assert.equal(info(b).stopped, true, 'aborted user turn');
    await userTurn(b);
    await b.emit('message_end', { message: { role: 'assistant', stopReason: 'error' } });
    await b.settled(false);
    assert.equal(info(b).stopped, true, 'failed user turn');
    await userTurn(b);
    await b.emit('message_end', { message: { role: 'assistant', stopReason: 'length' } });
    await b.settled(false);
    assert.equal(info(b).stopped, true, 'user turn that ended on length');
  } finally { await b.close(); await a.close(); }
});

test('without the flag a clean user turn keeps the inbox closed (upstream default)', async () => {
  const a = await component('ar5-A'), b = await component('ar5-B', { rpc: true });
  try {
    await latched(b);
    await userTurn(b); await b.settled();
    assert.equal(info(b).stopped, true);
    assert.equal((await wire(a, b, message('flag off'))).status, 'stopped');
  } finally { await b.close(); await a.close(); }
});

test('a new incarnation clears the "peers paused" footer together with the latch', async () => {
  const statuses = [];
  const configure = ctx => { ctx.ui.setStatus = (key, value) => { if (key === 'cross-session') statuses.push(value); }; };
  const b = await component('ar6-B', { autoResume: true, rpc: true, configure });
  try {
    await latched(b);
    assert.equal(statuses.at(-1), 'peers paused');
    await b.emit('session_start');
    await until(() => info(b)?.stopped === false, 'new incarnation reopened the latch');
    assert.equal(statuses.at(-1), undefined, 'footer no longer claims peers are paused');
  } finally { await b.close(); }
});

test('real SDK: a notification-triggered run after a handled user input does not auto-resume', { timeout: 20000 }, async () => {
  let fixture;
  const extra = pi => { fixture = pi; pi.on('input', e => e.text === 'HANDLED_BY_EXTENSION' ? { action: 'handled' } : undefined); };
  const a = await make('ar7-A'), b = await make('ar7-B', { autoResume: true, extra });
  const gate = hold(); b.setGate(gate); let prompt;
  try {
    prompt = b.session.prompt('USER_BEFORE_ABORT', { source: 'interactive' });
    await until(() => b.calls.length === 1);
    await b.session.abort(); gate.release(); await prompt;
    await assert.rejects(send(a, b, 'during the latch'), e => e.code === 'stopped');
    await b.session.prompt('HANDLED_BY_EXTENSION', { source: 'interactive' });
    assert.equal(b.calls.length, 1, 'handled input starts no run');
    fixture.sendMessage({ customType: 'fixture-notify', content: 'background job finished', display: true }, { triggerTurn: true });
    await until(() => b.calls.length === 2 && b.settled, 'notification run settled');
    assert.ok(b.calls[1].completed);
    await assert.rejects(send(a, b, 'after the notification run'), e => e.code === 'stopped', 'a notification run is not the local user');
    await b.session.prompt('USER_CLEAN_TURN', { source: 'interactive' });
    assert.equal(b.calls.length, 3);
    assert.equal((await send(a, b, 'FRESH_AFTER_USER_TURN')).details.status !== 'stopped', true);
    await until(() => b.calls.length === 4 && b.settled, 'fresh peer message delivered');
    assert.match(JSON.stringify(b.calls[3].messages), /FRESH_AFTER_USER_TURN/);
    assert.ok(!JSON.stringify(b.calls[3].messages).includes('during the latch'), 'dropped messages never replay');
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  } finally { gate.release(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});
