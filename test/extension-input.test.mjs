// Extension-submitted input (pi sendUserMessage, InputSource "extension") that starts a new
// turn while the SDK is idle is the trusted notification class: tool authority and a clean settle,
// never the user's turn. Busy-time steers, observed cancellation and unknown sources gain nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { make, send, hold, until, command } from './support/sdk.mjs';
import { component, info, wire, message } from './support/component.mjs';

const reason = 'Peer-only/cancelled turn cannot authorize task creation, resume, growth or policy changes; ask the local user';
const call = name => ({ name, arguments: {} });
// This is an inert fixture, NOT the platform Agent tool and never creates a child.
const inert = (name, count) => pi => pi.registerTool({ name, label: 'Inert fixture', description: 'No spawn, peer or platform tools', parameters: Type.Object({}), async execute() { count.executions++; return { content: [{ type: 'text', text: 'inert execution' }] }; } });
const result = (b, name) => b.session.agent.state.messages.filter(m => m.role === 'toolResult' && m.toolName === name).at(-1);
const blocked = { block: true, reason };

test('real SDK: an idle extension user message is a trusted in-process turn', { timeout: 15000 }, async () => {
  const a = await make('ext-A'), count = { executions: 0 };
  const b = await make('ext-B', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  try {
    b.session.setActiveToolsByName(['Agent']); b.setToolCall(call('Agent'));
    // sendUserMessage → prompt(..., { source: "extension" }): the production path of pi.sendUserMessage.
    await b.session.sendUserMessage('EXTENSION_CONTINUATION');
    await until(() => b.settled, 'extension turn settled');
    // --cross-session-guard is on, so the authority is the notification carve-out, not the peer one.
    assert.equal(count.executions, 1); assert.ok(result(b, 'Agent')); assert.notEqual(result(b, 'Agent').isError, true);
    assert.equal(b.calls.length, 2); assert.equal(info(b).stopped, false, 'a clean extension turn does not latch');
    // Peers are not paused and pending traffic flows as after any safe turn.
    assert.equal((await send(a, b, 'AFTER_EXTENSION_TURN')).details.status, 'submitted');
    await until(() => b.calls.length === 3 && b.settled, 'peer message submitted after the extension turn');
    assert.match(JSON.stringify(b.calls[2].messages), /AFTER_EXTENSION_TURN/);
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
    console.log(JSON.stringify({ evidence: 'real SDK sendUserMessage extension turn', executions: count.executions, calls: b.calls.length, stopped: info(b).stopped, errors: [...a.errors, ...b.errors].length }));
  } finally { await b.close(); await a.close(); }
});

test('real SDK: extension input after an observed abort stays fenced until local input', { timeout: 15000 }, async () => {
  const a = await make('ext-abort-A'), count = { executions: 0 };
  const b = await make('ext-abort-B', { rpc: true, guard: true, tools: ['Agent'], extra: inert('Agent', count) });
  const gate = hold(); let prompt;
  try {
    b.session.setActiveToolsByName(['Agent']);
    b.setGate(gate); prompt = command(b, 'user run to cancel'); await until(() => b.calls.length === 1);
    await b.session.abort(); gate.release(); await prompt;
    assert.equal(info(b).stopped, true);
    // Extension input must not launder the cancellation fence it would otherwise inherit.
    b.setToolCall(call('Agent')); await b.session.sendUserMessage('EXTENSION_AFTER_ABORT');
    await until(() => b.settled, 'fenced extension turn settled');
    assert.equal(count.executions, 0); assert.equal(result(b, 'Agent')?.isError, true);
    assert.ok(JSON.stringify(result(b, 'Agent').content).includes(reason));
    assert.equal(info(b).stopped, true, 'the fence survives the extension turn');
    await assert.rejects(send(a, b, 'peer still refused'), e => e.code === 'stopped');
    b.setToolCall(call('Agent')); await command(b, 'USER_AFTER_ABORT');
    await until(() => b.settled, 'local user turn settled');
    assert.equal(count.executions, 1, 'fresh local user input restores authority');
    assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
    console.log(JSON.stringify({ evidence: 'real SDK extension input stays fenced after abort', extensionExecutions: 0, userExecutions: 1, stopped: info(b).stopped }));
  } finally { gate.release(); await b.session.abort(); await prompt?.catch(() => {}); await b.close(); await a.close(); }
});

test('component: a local steer revokes extension authority; the turn still settles cleanly', async () => {
  const x = await component('steer-ext', { guard: true, rpc: true });
  try {
    await x.busy('extension');
    assert.equal(await x.emit('tool_call', { toolName: 'Agent', input: {} }), undefined, 'idle extension input is trusted');
    await x.emit('input', { source: 'interactive' }); // busy, so a steer rather than a new turn
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked);
    await x.settled();
    assert.equal(info(x).stopped, false, 'a steered extension turn keeps a known origin');
  } finally { await x.close(); }
});

test('component: unknown non-local input sources fail closed', async () => {
  const x = await component('future-source', { guard: true, rpc: true });
  try {
    await x.busy('future-source');
    assert.deepEqual(await x.emit('tool_call', { toolName: 'Agent', input: {} }), blocked);
    await x.settled();
    assert.equal(info(x).stopped, true, 'an unknown origin still latches');
  } finally { await x.close(); }
});

test('component: an extension turn cannot start a peer goal', async () => {
  const x = await component('goal-ext', { guard: true, rpc: true });
  try {
    await x.busy('extension');
    await assert.rejects(x.tool('peer_goal', { action: 'start', objective: 'x' }), /start requires only an objective authorized by the current local user turn/);
    // Parity with notification turns: the tool_call gate itself passes non-start peer_goal actions.
    assert.equal(await x.emit('tool_call', { toolName: 'peer_goal', input: { action: 'bind' } }), undefined);
  } finally { await x.close(); }
});

test('component: extension input during a peer turn gains nothing', async () => {
  const a = await component('peer-ext-A'), b = await component('peer-ext-B', { guard: true });
  try {
    assert.equal((await wire(a, b, message('peer'))).status, 'submitted');
    // Our own submitted peer preflight owns the turn; the input event changes nothing.
    await b.busy('extension');
    assert.deepEqual(await b.emit('tool_call', { toolName: 'Agent', input: {} }), blocked, 'the guard flag is on, and the turn was never relabelled');
  } finally { await b.close(); await a.close(); }
});
